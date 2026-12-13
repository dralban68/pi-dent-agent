/**
 * The job table of the extension task API (specs/extension-task-api.md#job): the live extension
 * jobs of one extension instance, how each joins, starts its worker, hears from it, settles,
 * cancels, and ends.
 */

import type { Worker } from "node:worker_threads";
import type { TaskRegistry } from "../registry.ts";
import { ledgerDispatched } from "../task-ledger-wiring.ts";
import type { CancelCause, ExtensionTaskRow, TaskRow } from "../task-row.ts";
import { isPlainObject } from "../util.ts";
import { type CancelFields, progressMessage, type RegisterFields } from "./checks.ts";
import { type CompletionRegistry, Completions } from "./complete.ts";
import { Job, type JobHost, type Outcome } from "./job.ts";
import { errorText, startWorker } from "./thread.ts";

/** specs/extension-task-api.md#cancellation: how long a cancelled job has to settle. */
const STOP_GRACE_MS = 1000;

/** The cause text of a registry's cancel (specs/extension-task-api.md#cancellation). */
const CAUSE_TEXT: Record<CancelCause, string> = {
  kill: "killed with Task kill",
  browser: "killed by the user from the task browser",
  end: "its task registry ended",
};

/** Where a request registers its row: the registering session's live task registry. */
export interface RowSite {
  registry: TaskRegistry;
  cohort: string;
  /** The registering tool call, when the session started a tool execution with that ID. */
  toolCallId?: string | undefined;
  /** The registering session's working directory (specs/task-ledger.md#ledger-row). */
  cwd: string;
  /** The registering session's agent directory (specs/extension-task-api.md#settlement). */
  agentDir: string;
}

/** What the job table needs of its extension instance. */
export interface JobTableHost extends JobHost {
  /** The bootstrap job workers start from (specs/extension-task-api.md#worker). */
  bootstrap: URL;
  /** The main session's model registry, read at each completion (specs/extension-task-api.md#complete). */
  modelRegistry(): CompletionRegistry | undefined;
}

function isOutcome(status: unknown, result: unknown): Outcome | undefined {
  if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
  return typeof result === "string" ? { status, result } : undefined;
}

export class JobTable {
  private readonly jobs = new Set<Job>();
  private readonly emptied: Array<() => void> = [];
  private readonly host: JobTableHost;
  private readonly completions: Completions;

  constructor(host: JobTableHost) {
    this.host = host;
    this.completions = new Completions(() => host.modelRegistry());
  }

  /**
   * A `register` that passed its checks: join a live job of the same `extension` and `key` that is
   * not stopping (specs/extension-task-api.md#joining), else create a job, queued behind a
   * stopping one (specs/extension-task-api.md#job).
   */
  register(fields: RegisterFields, site: RowSite): { taskId: string; joined: boolean } {
    const { extension, key } = fields;
    const jobs = key === undefined ? [] : this.matching(extension, key);
    const joinable = jobs.find((job) => !job.stopping);
    if (joinable !== undefined) {
      const held = joinable.runningRowIn(site.registry);
      if (held !== undefined) return { taskId: held.taskId, joined: true };
      return { taskId: this.addRow(joinable, fields.label, site).taskId, joined: true };
    }
    const job = new Job(fields, jobs[0], this.host);
    const row = this.addRow(job, fields.label, site);
    this.jobs.add(job);
    if (job.waitsFor === undefined) queueMicrotask(() => this.start(job));
    return { taskId: row.taskId, joined: false };
  }

  private matching(extension: string, key: string): Job[] {
    return [...this.jobs].filter((job) => job.matches(extension, key));
  }

  /** `find` (specs/extension-task-api.md#find). */
  find(
    extension: string,
    key: string,
    registry: TaskRegistry | undefined,
  ): { live: boolean; stopping: boolean; input?: unknown; taskId?: string } {
    const jobs = this.matching(extension, key);
    if (jobs.length === 0) return { live: false, stopping: false };
    const target = jobs.find((job) => !job.stopping);
    const stopping = target === undefined;
    const input = (target ?? jobs[0])?.input;
    const first = jobs
      .map((job) => job.runningRowIn(registry))
      .filter((row): row is TaskRow => row !== undefined)
      .toSorted((a, b) => indexIn(registry, a) - indexIn(registry, b))[0];
    return {
      live: true,
      stopping,
      ...(input === undefined ? {} : { input: structuredClone(input) }),
      ...(first === undefined ? {} : { taskId: first.taskId }),
    };
  }

  /** `cancel` (specs/extension-task-api.md#cancel): whether it names a live job. */
  cancelRequest(fields: CancelFields): boolean {
    const { extension, target, reason } = fields;
    const jobs =
      "key" in target
        ? this.matching(extension, target.key)
        : [...this.jobs].filter(
            (job) =>
              job.extension === extension &&
              job.rows.some((entry) => entry.row.taskId === target.taskId),
          );
    for (const job of jobs) this.cancel(job, reason);
    return jobs.length > 0;
  }

  /** Cancel every job, as a `cancelAll` does (specs/extension-task-api.md#session-end). */
  cancelAll(): void {
    for (const job of this.jobs) this.cancel(job, CAUSE_TEXT.end);
  }

  /** Resolves once the job table holds no job, each job's `onEnd` called. */
  whenEmpty(): Promise<void> {
    if (this.jobs.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.emptied.push(resolve));
  }

  private addRow(job: Job, label: string, site: RowSite): ExtensionTaskRow {
    const { registry } = site;
    const row = registry.register({
      kind: "extension",
      cohort: site.cohort,
      label,
      background: true,
      toolCallId: site.toolCallId,
      extension: job.extension,
      key: job.key,
      counts: job.counts,
    });
    row.cancel = (cause) => this.cancel(job, CAUSE_TEXT[cause ?? "kill"]);
    job.rows.push({ row, registry, cwd: site.cwd, agentDir: site.agentDir });
    if (job.latest !== undefined) registry.progress(row, job.latest);
    // A row joining a job already started passes its pre-start checks at once (specs/task-ledger.md#ledger-row).
    if (job.workerStarted) ledgerDispatched(row, site.cwd);
    return row;
  }

  /** Start the job's worker, at most once (specs/extension-task-api.md#job). */
  private start(job: Job): void {
    if (!this.jobs.has(job) || job.workerStarted) return;
    job.workerStarted = true;
    for (const { row, cwd } of job.rows) if (row.status === "running") ledgerDispatched(row, cwd);
    let worker: Worker;
    try {
      worker = startWorker(this.host.bootstrap, {
        kind: "job",
        module: job.module,
        input: job.input,
        output: job.output,
        cacheDir: job.rows[0]?.agentDir,
      });
    } catch (error) {
      job.settle({
        status: "failed",
        result: `Extension task could not start: ${errorText(error)}`,
      });
      this.leave(job);
      return;
    }
    job.worker = worker;
    worker.on("message", (message: unknown) => this.heard(job, message));
    worker.on("error", (error) => {
      this.stopped(job, {
        status: "failed",
        result: `Extension task worker failed: ${errorText(error)}`,
      });
    });
    worker.on("exit", (code) => {
      this.stopped(job, {
        status: "failed",
        result: `Extension task worker exited before it settled (code ${code})`,
      });
      this.leave(job);
    });
  }

  /** One message of the job's worker, applied in the order it sent them (specs/extension-task-api.md#worker). */
  private heard(job: Job, message: unknown): void {
    if (!isPlainObject(message)) return;
    const { type, id } = message;
    switch (type) {
      case "output":
        if (
          (message.stream === "stdout" || message.stream === "stderr") &&
          typeof message.text === "string"
        ) {
          job.applyOutput(message.stream, message.text);
        }
        return;
      case "progress":
        job.applyProgress(progressMessage(message));
        return;
      case "started":
        if (this.jobs.has(job)) job.ran = true;
        return;
      case "complete":
        if (typeof id === "number")
          this.completionRequest(job, id, message.request, message.timeout);
        return;
      case "complete-abort":
        if (typeof id === "number") this.completions.abortOne(job, id);
        return;
      case "outcome": {
        const outcome = isOutcome(message.status, message.result);
        if (outcome !== undefined) this.stopped(job, outcome);
        return;
      }
    }
  }

  private completionRequest(job: Job, id: number, request: unknown, timeout: unknown): void {
    if (!isPlainObject(request)) return;
    const { provider, id: modelId, context, options } = request;
    if (typeof provider !== "string" || typeof modelId !== "string") return;
    this.completions.request(job, {
      id,
      provider,
      modelId,
      context,
      options: isPlainObject(options) ? options : {},
      timeout: typeof timeout === "number" ? timeout : undefined,
    });
  }

  /**
   * The job's outcome, or its worker's error or exit before one: settle the rows unless they
   * already are, abort its completions, and terminate the worker (specs/extension-task-api.md#settlement).
   */
  private stopped(job: Job, outcome: Outcome): void {
    if (job.ended !== undefined) return;
    job.settle(outcome);
    this.completions.abortJob(job);
    void job.worker?.terminate();
  }

  /** Cancel the job, once (specs/extension-task-api.md#cancellation). */
  private cancel(job: Job, reason: string): void {
    if (!this.jobs.has(job) || job.reason !== undefined) return;
    job.reason = reason;
    if (!job.workerStarted) {
      job.settle(
        { status: "cancelled", result: `Extension task cancelled before it started: ${reason}` },
        true,
      );
      this.leave(job);
      return;
    }
    job.worker?.postMessage({ type: "cancel", reason });
    this.completions.abortJob(job);
    if (job.ended !== undefined) return;
    job.grace = setTimeout(() => {
      if (job.ended !== undefined) return;
      job.settle({
        status: "cancelled",
        result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: ${reason}`,
      });
      job.terminated = true;
      this.completions.abortJob(job);
      void job.worker?.terminate();
    }, STOP_GRACE_MS);
  }

  /**
   * The job leaves the table: its `onEnd`, then a job queued behind it, each in a microtask
   * (specs/extension-task-api.md#job-end).
   */
  private leave(job: Job): void {
    if (!this.jobs.delete(job)) return;
    clearTimeout(job.grace);
    if (job.onEnd !== undefined) queueMicrotask(() => this.callOnEnd(job));
    for (const queued of this.jobs) {
      if (queued.waitsFor !== job) continue;
      queued.waitsFor = undefined;
      queueMicrotask(() => this.start(queued));
    }
    if (this.jobs.size > 0) return;
    for (const resolve of this.emptied.splice(0)) resolve();
  }

  private callOnEnd(job: Job): void {
    const onEnd = job.onEnd;
    const ended = job.ended;
    if (onEnd === undefined || ended === undefined) return;
    const failed = (error: unknown): void =>
      this.host.report(
        `extension ${job.extension}: onEnd of job ${job.firstTaskId} failed: ${errorText(error)}`,
      );
    try {
      const value: unknown = onEnd({
        status: ended.status,
        result: ended.result,
        started: job.ran,
        terminated: job.terminated,
      });
      if (value instanceof Promise) void value.then(undefined, failed);
    } catch (error) {
      failed(error);
    }
  }
}

function indexIn(registry: TaskRegistry | undefined, row: TaskRow): number {
  return registry?.rows.indexOf(row) ?? 0;
}
