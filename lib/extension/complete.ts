/**
 * Model completions of extension jobs on the main thread (specs/extension-task-api.md#complete):
 * the completion limit per extension, the lookup, credentials, and stream call through the main
 * session's model registry, the time limit, and the answer sent back to the job's worker.
 */

import { usageOf } from "../task-ledger-wiring.ts";
import { isPlainObject } from "../util.ts";
import type { MessageUsage } from "../usage.ts";
import { errorText } from "./thread.ts";

/** specs/extension-task-api.md#complete: completions of one extension past their wait at a time. */
const COMPLETION_LIMIT = 4;

/** The host model registry calls a completion makes (specs/extension-task-api.md#host-terms). */
export interface CompletionRegistry {
  find(provider: string, modelId: string): object | undefined;
  getApiKeyAndHeaders(model: object): Promise<{ ok: true } | { ok: false; error: string }>;
  streamSimple(model: object, context: unknown, options: unknown): { result(): Promise<unknown> };
}

/** The answer a completion sends to its worker. */
export type CompletionAnswer = { ok: true; value: unknown } | { ok: false; error: string };

/** What a completion needs of its job. */
export interface CompletionJob {
  readonly extension: string;
  /** Whether the job has had its first cancel or its outcome. */
  readonly stopping: boolean;
  answer(id: number, answer: CompletionAnswer): void;
  /** A final assistant message ended a stream call of the job (specs/extension-task-api.md#complete). */
  addUsage(usage: MessageUsage | undefined): void;
}

/** One completion request of a job's worker. */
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
  /** Whether its stream call has started. */
  streaming = false;
  readonly job: CompletionJob;
  readonly request: CompletionRequest;

  constructor(job: CompletionJob, request: CompletionRequest) {
    this.job = job;
    this.request = request;
  }

  /** The first answer wins. */
  answer(answer: CompletionAnswer): void {
    if (this.answered) return;
    this.answered = true;
    this.job.answer(this.request.id, answer);
  }

  fail(error: string): void {
    this.answer({ ok: false, error });
  }
}

/** The `text` parts of a message's content, concatenated in order. */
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
  if (stopReason === "aborted") return { ok: false, error: "aborted" };
  if (stopReason === "error") {
    const error = typeof errorMessage === "string" && errorMessage !== "" ? errorMessage : "";
    return { ok: false, error: `provider error: ${error === "" ? "unknown error" : error}` };
  }
  return { ok: true, value: { text: textOf(message.content), stopReason, message } };
}

/** The completions of one job table, limited per extension. */
export class Completions {
  private readonly active = new Map<string, number>();
  private readonly queue: Completion[] = [];
  private readonly byJob = new Map<CompletionJob, Map<number, Completion>>();
  private readonly registry: () => CompletionRegistry | undefined;

  /** `registry` is the main session's model registry, read at each call. */
  constructor(registry: () => CompletionRegistry | undefined) {
    this.registry = registry;
  }

  /** A completion request reached the main thread. */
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

  /** The worker aborted one completion through its `options.signal`. */
  abortOne(job: CompletionJob, id: number): void {
    const completion = this.byJob.get(job)?.get(id);
    if (completion !== undefined) this.stop(completion);
  }

  /** A cancel of the job, or its outcome: abort every completion of it. */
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
      // Failed before its stream call: it stops counting now, not when its lookup or
      // credentials return (specs/extension-task-api.md#complete).
      this.release(completion);
    }
  }

  private forget(completion: Completion): void {
    const mine = this.byJob.get(completion.job);
    mine?.delete(completion.request.id);
    if (mine?.size === 0) this.byJob.delete(completion.job);
  }

  /** Start every waiting completion whose extension is below the limit, in arrival order. */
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

  /** The completion stops counting toward its extension's limit. */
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
            completion.fail(`timed out after ${timeout} ms`);
            completion.abort.abort();
            if (!completion.streaming) this.release(completion);
          }, timeout);
    try {
      const prepared = await this.prepare(completion);
      // An abort while prepare settled already answered and freed the slot: start no stream call.
      if (prepared === undefined || completion.abort.signal.aborted) return;
      completion.streaming = true;
      await this.stream(completion, prepared);
    } catch (error) {
      // What the registry read or the usage tally throws still answers the worker.
      completion.fail(`provider error: ${errorText(error)}`);
    } finally {
      clearTimeout(timer);
      this.release(completion);
      this.forget(completion);
    }
  }

  /** Look the model up and resolve its credentials; none when the completion fails or is aborted. */
  private async prepare(
    completion: Completion,
  ): Promise<{ registry: CompletionRegistry; model: object } | undefined> {
    const { provider, modelId } = completion.request;
    const registry = this.registry();
    let model: object | undefined;
    try {
      model = registry?.find(provider, modelId);
    } catch (error) {
      completion.fail(`provider error: ${errorText(error)}`);
      return;
    }
    if (registry === undefined || model === undefined) {
      completion.fail(`model not found: ${provider}/${modelId}`);
      return;
    }
    let auth: { ok: true } | { ok: false; error: string };
    try {
      auth = await registry.getApiKeyAndHeaders(model);
    } catch (error) {
      completion.fail(`credentials failed: ${errorText(error)}`);
      return;
    }
    if (completion.abort.signal.aborted) return;
    if (!auth.ok) {
      completion.fail(`credentials failed: ${auth.error}`);
      return;
    }
    return { registry, model };
  }

  /** The stream call; its final assistant message counts as usage whatever the answer. */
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
      completion.fail(`provider error: ${errorText(error)}`);
      return;
    }
    // The stream call has ended: the completion stops counting before its answer is sent.
    this.release(completion);
    if (!isPlainObject(message)) {
      completion.fail("provider error: unknown error");
      return;
    }
    completion.job.addUsage(usageOf(message.usage));
    if (completion.abort.signal.aborted) completion.fail("aborted");
    else completion.answer(messageAnswer(message));
  }
}
