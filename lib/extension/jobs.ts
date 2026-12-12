/**
 * The job table of the extension task API (specs/extension-task-api.md#job): the live extension
 * jobs of one extension instance, the rows registered for each, and how a job starts, reports
 * progress, settles, and cancels.
 */

import type { TaskRegistry } from "../registry.ts";
import { ledgerDispatched } from "../task-ledger-wiring.ts";
import type {
  CancelCause,
  ExtensionTaskRow,
  SettleStatus,
  TaskCounts,
  TaskRow,
} from "../task-row.ts";
import { progressUpdate, type RegisterFields, type RunJob } from "./checks.ts";

/** specs/extension-task-api.md#cancellation: how long a cancelled job has to settle. */
const STOP_GRACE_MS = 1000;

/** The abort reason's `message` per cause of the first cancel (specs/extension-task-api.md#cancellation). */
const CAUSE_TEXT: Record<CancelCause, string> = {
  kill: "killed with Task kill",
  browser: "killed by the user from the task browser",
  end: "its task registry ended",
};

const INVALID_VALUE = "Extension task settled with an invalid value: expected { status, result }.";
const UNREADABLE_ERROR = "an error that cannot be read or converted to a string";

/** Where a request registers its row: the registering session's live task registry. */
export interface RowSite {
  registry: TaskRegistry;
  cohort: string;
  /** The registering tool call, when the session started a tool execution with that ID. */
  toolCallId?: string | undefined;
  /** The registering session's working directory (specs/task-ledger.md#ledger-row). */
  cwd: string;
}

interface JobRow {
  row: ExtensionTaskRow;
  registry: TaskRegistry;
  cwd: string;
}

interface Outcome {
  status: SettleStatus;
  result: string;
}

/** One extension job (specs/extension-task-api.md#job). */
class Job {
  readonly extension: string;
  readonly key: string | undefined;
  readonly run: RunJob;
  /** Its rows, in the order the job's requests registered them. */
  readonly rows: JobRow[] = [];
  readonly abort = new AbortController();
  /** The stopping job a queued job waits for; none once it may start. */
  waitsFor: Job | undefined;
  started = false;
  counts: TaskCounts | undefined;
  /** The last progress entry a call appended (specs/extension-task-api.md#progress). */
  latest: string | undefined;
  /** The cause text of the first cancel; set once the job is cancelled. */
  reason: string | undefined;
  grace: ReturnType<typeof setTimeout> | undefined;

  constructor(fields: RegisterFields, waitsFor: Job | undefined) {
    this.extension = fields.extension;
    this.key = fields.key;
    this.run = fields.run;
    this.waitsFor = waitsFor;
  }

  matches(extension: string, key: string): boolean {
    return this.key === key && this.extension === extension;
  }

  /** Whether the first row the registry holds of this job is running, and which it is. */
  runningRowIn(registry: TaskRegistry): TaskRow | undefined {
    const mine = new Set<TaskRow>(this.rows.map((entry) => entry.row));
    return registry.list().find((row) => mine.has(row) && row.status === "running");
  }
}

/** `<error>` of a failed run: its string `message`, else the error as a string (specs/extension-task-api.md#settlement). */
function failureText(error: unknown): string {
  return readableText(error) ?? UNREADABLE_ERROR;
}

/** The error's string `message`, else the error as a string; none when neither can be read. */
function readableText(error: unknown): string | undefined {
  const message = errorMessage(error);
  if (message !== undefined) return message;
  try {
    return String(error);
    // ast-grep-ignore: no-catch-return-silently -- failureText reports it as UNREADABLE_ERROR
  } catch {
    return undefined;
  }
}

/** The error's string `message`; none when it has none or reading it throws. */
function errorMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    const message: unknown = Reflect.get(error, "message");
    return typeof message === "string" ? message : undefined;
    // ast-grep-ignore: no-catch-return-silently -- readableText falls back to String(error)
  } catch {
    return undefined;
  }
}

/** The outcome a settled `run` value gives (specs/extension-task-api.md#settlement); a value that throws when read is invalid. */
function outcomeOf(value: unknown): Outcome {
  if (typeof value !== "object" || value === null)
    return { status: "failed", result: INVALID_VALUE };
  let status: unknown;
  let result: unknown;
  try {
    status = Reflect.get(value, "status");
    result = Reflect.get(value, "result");
  } catch {
    return { status: "failed", result: INVALID_VALUE };
  }
  if (
    (status === "completed" || status === "failed" || status === "cancelled") &&
    typeof result === "string"
  ) {
    return { status, result };
  }
  return { status: "failed", result: INVALID_VALUE };
}

export class JobTable {
  private readonly jobs = new Set<Job>();
  private readonly emptied: Array<() => void> = [];
  /** The main session's model registry, read when `run` is called (specs/extension-task-api.md#controller). */
  private readonly modelRegistry: () => unknown;

  constructor(modelRegistry: () => unknown) {
    this.modelRegistry = modelRegistry;
  }

  /**
   * A `register` that passed its checks: join a live job of the same `extension` and `key` that is
   * not stopping (specs/extension-task-api.md#joining), else create a job, queued behind a
   * stopping one (specs/extension-task-api.md#job).
   */
  register(fields: RegisterFields, site: RowSite): { taskId: string; joined: boolean } {
    const { extension, key } = fields;
    const jobs =
      key === undefined ? [] : [...this.jobs].filter((job) => job.matches(extension, key));
    const joinable = jobs.find((job) => job.reason === undefined);
    if (joinable !== undefined) {
      const held = joinable.runningRowIn(site.registry);
      if (held !== undefined) return { taskId: held.taskId, joined: true };
      return { taskId: this.addRow(joinable, fields.label, site).taskId, joined: true };
    }
    const job = new Job(fields, jobs[0]);
    const row = this.addRow(job, fields.label, site);
    this.jobs.add(job);
    if (job.waitsFor === undefined) queueMicrotask(() => this.start(job));
    return { taskId: row.taskId, joined: false };
  }

  /** `find` (specs/extension-task-api.md#find): whether a job of that name and key is live, and its first running row in `registry`. */
  find(
    extension: string,
    key: string,
    registry: TaskRegistry | undefined,
  ): { live: boolean; taskId?: string } {
    const jobs = [...this.jobs].filter((job) => job.matches(extension, key));
    if (jobs.length === 0) return { live: false };
    const rows = new Set<TaskRow>(jobs.flatMap((job) => job.rows.map((entry) => entry.row)));
    const first = registry?.list().find((row) => rows.has(row) && row.status === "running");
    return first === undefined ? { live: true } : { live: true, taskId: first.taskId };
  }

  /** Cancel every job, as a `cancelAll` does (specs/extension-task-api.md#session-end). */
  cancelAll(): void {
    for (const job of this.jobs) this.cancel(job, "end");
  }

  /** Resolves once the job table holds no job. */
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
    row.cancel = (cause) => this.cancel(job, cause ?? "kill");
    job.rows.push({ row, registry, cwd: site.cwd });
    if (job.latest !== undefined) registry.progress(row, job.latest);
    // A row joining a job already run passes its pre-start checks at once (specs/task-ledger.md#ledger-row).
    if (job.started) ledgerDispatched(row, site.cwd);
    return row;
  }

  /** Call `run` once with the controller (specs/extension-task-api.md#job) and await its value. */
  private start(job: Job): void {
    if (!this.jobs.has(job) || job.started) return;
    job.started = true;
    for (const { row, cwd } of job.rows) if (row.status === "running") ledgerDispatched(row, cwd);
    let value: unknown;
    try {
      value = job.run({
        taskId: job.rows[0]?.row.taskId,
        signal: job.abort.signal,
        progress: (update: unknown) => this.progress(job, update),
        modelRegistry: this.modelRegistry(),
      });
    } catch (error) {
      this.settle(job, {
        status: "failed",
        result: `Extension task failed: ${failureText(error)}`,
      });
      return;
    }
    // Awaited as `await` does; inside an async function, a value that throws while awaited rejects.
    const awaited = async (): Promise<unknown> => await value;
    void awaited().then(
      (settled) => this.settle(job, outcomeOf(settled)),
      (error: unknown) =>
        this.settle(job, {
          status: "failed",
          result: `Extension task failed: ${failureText(error)}`,
        }),
    );
  }

  /** `progress(update)` (specs/extension-task-api.md#progress). */
  private progress(job: Job, update: unknown): void {
    if (!this.jobs.has(job)) return;
    const { lines, counts, label } = progressUpdate(update);
    const amendment = {
      ...(label === undefined ? {} : { label }),
      ...(counts === undefined ? {} : { counts }),
    };
    for (const { row, registry } of job.rows) {
      if (row.status !== "running") continue;
      if (label !== undefined || counts !== undefined) registry.amend(row, amendment);
      for (const line of lines ?? []) registry.progress(row, line);
    }
    if (counts !== undefined) job.counts = Object.keys(counts).length === 0 ? undefined : counts;
    if (lines !== undefined) job.latest = lines.at(-1);
  }

  /** The job's value arrived: settle its running rows and leave the table, unless it already left (specs/extension-task-api.md#settlement). */
  private settle(job: Job, outcome: Outcome): void {
    if (!this.jobs.has(job)) return;
    this.settleRows(job, outcome);
    this.leave(job);
  }

  private settleRows(job: Job, outcome: Outcome): void {
    for (const { row, registry } of job.rows) registry.settle(row, outcome);
  }

  /** A cancel of any running row of the job, or of the job table (specs/extension-task-api.md#cancellation). */
  private cancel(job: Job, cause: CancelCause): void {
    if (!this.jobs.has(job) || job.reason !== undefined) return;
    const reason = CAUSE_TEXT[cause];
    job.reason = reason;
    if (!job.started) {
      this.leave(job);
      // Settlement stays asynchronous (specs/task-registry.md#operations), so a `Task` `kill`
      // consumes the row before it settles.
      queueMicrotask(() =>
        this.settleRows(job, {
          status: "cancelled",
          result: `Extension task cancelled before it started: ${reason}`,
        }),
      );
      return;
    }
    const error = new Error(reason);
    error.name = "AbortError";
    job.abort.abort(error);
    job.grace = setTimeout(() => {
      if (!this.jobs.has(job)) return;
      this.settleRows(job, {
        status: "cancelled",
        result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: ${reason}`,
      });
      this.leave(job);
    }, STOP_GRACE_MS);
  }

  /** The job leaves the table; a job queued behind it starts (specs/extension-task-api.md#job). */
  private leave(job: Job): void {
    this.jobs.delete(job);
    clearTimeout(job.grace);
    for (const queued of this.jobs) {
      if (queued.waitsFor !== job) continue;
      queued.waitsFor = undefined;
      queueMicrotask(() => this.start(queued));
    }
    if (this.jobs.size > 0) return;
    for (const resolve of this.emptied.splice(0)) resolve();
  }
}
