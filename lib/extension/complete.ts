// specs/extension-task-api.md#complete

import { usageOf } from "../task-ledger-wiring.ts";
import { isPlainObject } from "../util.ts";
import type { MessageUsage } from "../usage.ts";
import { errorText } from "./thread.ts";

// specs/extension-task-api.md#complete
const COMPLETION_LIMIT = 4;

/** The host model registry calls a completion makes (specs/extension-task-api.md#host-terms). */
export interface CompletionRegistry {
  find(provider: string, modelId: string): object | undefined;
  getApiKeyAndHeaders(model: object): Promise<{ ok: true } | { ok: false; error: string }>;
  streamSimple(model: object, context: unknown, options: unknown): { result(): Promise<unknown> };
}

/** The codes a rejection of `complete` carries (specs/extension-task-api.md#complete). */
export type CompletionCode =
  | "invalid-request"
  | "invalid-options"
  | "aborted"
  | "timed-out"
  | "model-not-found"
  | "credentials-failed"
  | "provider-error"
  | "unsendable-message";

/** The codes the main thread answers; the worker checks the arguments (specs/extension-task-api.md#complete). */
type AnswerCode = Exclude<CompletionCode, "invalid-request" | "invalid-options">;

export type CompletionFailure = {
  ok: false;
  code: CompletionCode;
  message: string;
  detail?: string;
};

export type CompletionAnswer = { ok: true; value: unknown } | CompletionFailure;

/** The message each code gives, from its subject (specs/extension-task-api.md#complete). */
const MESSAGE: Record<AnswerCode, (subject: string) => string> = {
  aborted: () => "aborted",
  "timed-out": (subject) => `timed out after ${subject} ms`,
  "model-not-found": (subject) => `model not found: ${subject}`,
  "credentials-failed": (subject) => `credentials failed: ${subject}`,
  "provider-error": (subject) => `provider error: ${subject}`,
  "unsendable-message": (subject) => `unsendable message: ${subject}`,
};

/** The codes whose message ends in `<error>` (specs/extension-task-api.md#complete): their failure carries it as `detail`. */
const WITH_DETAIL = new Set<AnswerCode>([
  "credentials-failed",
  "provider-error",
  "unsendable-message",
]);

/** The failure of a code, its message built here from the subject (specs/extension-task-api.md#complete). Why: the subject is the detail too, for the codes that carry one. */
export function completionFailure(code: AnswerCode, subject = ""): CompletionFailure {
  const message = MESSAGE[code](subject);
  return WITH_DETAIL.has(code)
    ? { ok: false, code, message, detail: subject }
    : { ok: false, code, message };
}

export interface CompletionJob {
  readonly extension: string;
  // specs/extension-task-api.md#complete
  readonly stopping: boolean;
  answer(id: number, answer: CompletionAnswer): void;
  /** A final assistant message ended a stream call of the job (specs/extension-task-api.md#complete). */
  addUsage(usage: MessageUsage | undefined): void;
}

export interface CompletionRequest {
  id: number;
  provider: string;
  modelId: string;
  context: unknown;
  options: Record<string, unknown>;
  timeout?: number | undefined;
}

class Completion {
  readonly abort = new AbortController();
  answered = false;
  counted = false;
  waiting = true;
  streaming = false;
  readonly job: CompletionJob;
  readonly request: CompletionRequest;

  constructor(job: CompletionJob, request: CompletionRequest) {
    this.job = job;
    this.request = request;
  }

  answer(answer: CompletionAnswer): void {
    if (this.answered) return;
    this.answered = true;
    this.job.answer(this.request.id, answer);
  }

  fail(code: AnswerCode, subject?: string): void {
    this.answer(completionFailure(code, subject));
  }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
      text += part.text;
    }
  }
  return text;
}

/** The answer a final assistant message gives (specs/extension-task-api.md#complete). */
function messageAnswer(message: Record<string, unknown>): CompletionAnswer {
  const { stopReason, errorMessage } = message;
  if (stopReason === "aborted") return completionFailure("aborted");
  if (stopReason === "error") {
    const error = typeof errorMessage === "string" && errorMessage !== "" ? errorMessage : "";
    return completionFailure("provider-error", error === "" ? "unknown error" : error);
  }
  return { ok: true, value: { text: textOf(message.content), stopReason, message } };
}

export class Completions {
  private readonly active = new Map<string, number>();
  private readonly queue: Completion[] = [];
  private readonly byJob = new Map<CompletionJob, Map<number, Completion>>();
  private readonly registry: () => CompletionRegistry | undefined;

  constructor(registry: () => CompletionRegistry | undefined) {
    this.registry = registry;
  }

  request(job: CompletionJob, request: CompletionRequest): void {
    const completion = new Completion(job, request);
    if (job.stopping) {
      completion.fail("aborted");
      return;
    }
    const mine = this.byJob.get(job) ?? new Map<number, Completion>();
    mine.set(request.id, completion);
    this.byJob.set(job, mine);
    this.queue.push(completion);
    this.pump();
  }

  // specs/extension-task-api.md#complete
  abortOne(job: CompletionJob, id: number): void {
    const completion = this.byJob.get(job)?.get(id);
    if (completion !== undefined) this.stop(completion);
  }

  // specs/extension-task-api.md#complete
  abortJob(job: CompletionJob): void {
    for (const completion of this.byJob.get(job)?.values() ?? []) this.stop(completion);
  }

  private stop(completion: Completion): void {
    completion.abort.abort();
    completion.fail("aborted");
    if (completion.waiting) {
      const at = this.queue.indexOf(completion);
      if (at >= 0) this.queue.splice(at, 1);
      this.forget(completion);
    } else if (!completion.streaming) {
      // specs/extension-task-api.md#complete: it stops counting now, not when its lookup or
      // credentials return.
      this.release(completion);
    }
  }

  private forget(completion: Completion): void {
    const mine = this.byJob.get(completion.job);
    mine?.delete(completion.request.id);
    if (mine?.size === 0) this.byJob.delete(completion.job);
  }

  private pump(): void {
    for (let i = 0; i < this.queue.length;) {
      const completion = this.queue[i];
      if (completion === undefined) break;
      const extension = completion.job.extension;
      const active = this.active.get(extension) ?? 0;
      if (active >= COMPLETION_LIMIT) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.active.set(extension, active + 1);
      completion.waiting = false;
      completion.counted = true;
      void this.run(completion);
    }
  }

  private release(completion: Completion): void {
    if (!completion.counted) return;
    completion.counted = false;
    const extension = completion.job.extension;
    const active = (this.active.get(extension) ?? 1) - 1;
    if (active <= 0) this.active.delete(extension);
    else this.active.set(extension, active);
    this.pump();
  }

  private async run(completion: Completion): Promise<void> {
    const { timeout } = completion.request;
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            completion.fail("timed-out", String(timeout));
            completion.abort.abort();
            if (!completion.streaming) this.release(completion);
          }, timeout);
    try {
      const prepared = await this.prepare(completion);
      // Why: an abort landing after prepare settled is already answered and slot-freed; start no stream call.
      if (prepared === undefined || completion.abort.signal.aborted) return;
      completion.streaming = true;
      await this.stream(completion, prepared);
    } catch (error) {
      completion.fail("provider-error", errorText(error));
    } finally {
      clearTimeout(timer);
      this.release(completion);
      this.forget(completion);
    }
  }

  private async prepare(
    completion: Completion,
  ): Promise<{ registry: CompletionRegistry; model: object } | undefined> {
    const { provider, modelId } = completion.request;
    const registry = this.registry();
    let model: object | undefined;
    try {
      model = registry?.find(provider, modelId);
    } catch (error) {
      completion.fail("provider-error", errorText(error));
      return;
    }
    if (registry === undefined || model === undefined) {
      completion.fail("model-not-found", `${provider}/${modelId}`);
      return;
    }
    let auth: { ok: true } | { ok: false; error: string };
    try {
      auth = await registry.getApiKeyAndHeaders(model);
    } catch (error) {
      completion.fail("credentials-failed", errorText(error));
      return;
    }
    if (completion.abort.signal.aborted) return;
    if (!auth.ok) {
      completion.fail("credentials-failed", auth.error);
      return;
    }
    return { registry, model };
  }

  // specs/extension-task-api.md#complete
  private async stream(
    completion: Completion,
    { registry, model }: { registry: CompletionRegistry; model: object },
  ): Promise<void> {
    const { context, options } = completion.request;
    let message: unknown;
    try {
      const stream = registry.streamSimple(model, context, {
        ...options,
        signal: completion.abort.signal,
      });
      message = await stream.result();
    } catch (error) {
      completion.fail("provider-error", errorText(error));
      return;
    }
    // specs/extension-task-api.md#complete
    this.release(completion);
    if (!isPlainObject(message)) {
      completion.fail("provider-error", "unknown error");
      return;
    }
    completion.job.addUsage(usageOf(message.usage));
    if (completion.abort.signal.aborted) completion.fail("aborted");
    else completion.answer(messageAnswer(message));
  }
}
