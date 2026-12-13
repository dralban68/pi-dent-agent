/**
 * One extension job (specs/extension-task-api.md#job): its rows, its worker's state, and how its
 * progress, output, usage, and outcome reach its rows.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { SPILL_THRESHOLD, type TaskRegistry } from "../registry.ts";
import type { ExtensionTaskRow, SettleStatus, TaskCounts, TaskRow } from "../task-row.ts";
import { addMessage, type MessageUsage } from "../usage.ts";
import { safeName } from "../util.ts";
import type { JobOutput, OnEnd, ProgressUpdate, RegisterFields } from "./checks.ts";
import type { CompletionAnswer, CompletionJob } from "./complete.ts";
import { StreamLines } from "./output.ts";
import { errorText } from "./thread.ts";

/** A row of a job and where it was registered (specs/extension-task-api.md#buses). */
export interface JobRow {
  row: ExtensionTaskRow;
  /** The registry it was registered in; operations reach whichever registry holds it now. */
  registry: TaskRegistry;
  /** The registering session's working directory (specs/task-ledger.md#ledger-row). */
  cwd: string;
  /** The registering session's agent directory, where its result spill goes (specs/extension-task-api.md#settlement). */
  agentDir: string;
}

export interface Outcome {
  status: SettleStatus;
  result: string;
}

/** What a job reports to outside its rows. */
export interface JobHost {
  /** One diagnostic (specs/config-file.md#diagnostics). */
  report(message: string): void;
  /** An assistant message added to an extension row's `usage` joins the usage tally (specs/agent-tool.md#usage). */
  tally(usage: MessageUsage | undefined): void;
}

export class Job implements CompletionJob {
  readonly extension: string;
  readonly key: string | undefined;
  readonly module: string;
  readonly input: unknown;
  readonly output: JobOutput;
  readonly onEnd: OnEnd | undefined;
  /** Its rows, in the order the job's requests registered them. */
  readonly rows: JobRow[] = [];
  /** The stopping job a queued job waits for; none once it may start. */
  waitsFor: Job | undefined;
  worker: Worker | undefined;
  /** Whether pi-dent has started, or tried to start, the job's worker. */
  workerStarted = false;
  /** Whether the bootstrap reported that it called `run` (specs/extension-task-api.md#job-end). */
  ran = false;
  /** Whether the stop grace settled the rows and pi-dent terminated the worker for it. */
  terminated = false;
  counts: TaskCounts | undefined;
  /** The last progress entry an update appended (specs/extension-task-api.md#progress). */
  latest: string | undefined;
  /** The cause text of the first cancel; set once the job is cancelled. */
  reason: string | undefined;
  /** The outcome the rows settled with; set once they did. */
  ended: Outcome | undefined;
  grace: ReturnType<typeof setTimeout> | undefined;
  private readonly host: JobHost;
  private readonly lines = { stdout: new StreamLines(), stderr: new StreamLines() };

  constructor(fields: RegisterFields, waitsFor: Job | undefined, host: JobHost) {
    this.extension = fields.extension;
    this.key = fields.key;
    this.module = fields.module;
    this.input = fields.input;
    this.output = fields.output;
    this.onEnd = fields.onEnd;
    this.waitsFor = waitsFor;
    this.host = host;
  }

  /** Stopping from its first cancel or its outcome until it leaves the job table (specs/extension-task-api.md#joining). */
  get stopping(): boolean {
    return this.reason !== undefined || this.ended !== undefined;
  }

  matches(extension: string, key: string): boolean {
    return this.key === key && this.extension === extension;
  }

  /** The task ID of the job's first row. */
  get firstTaskId(): string {
    return this.rows[0]?.row.taskId ?? "";
  }

  /** The first running row of this job that `registry` holds, in registration order. */
  runningRowIn(registry: TaskRegistry | undefined): TaskRow | undefined {
    const mine = new Set<TaskRow>(this.rows.map((entry) => entry.row));
    return registry?.list().find((row) => mine.has(row) && row.status === "running");
  }

  private running(): JobRow[] {
    return this.rows.filter((entry) => entry.row.status === "running");
  }

  /** Send a completion's answer to the worker; an answer that cannot be copied fails the completion. */
  answer(id: number, answer: CompletionAnswer): void {
    const worker = this.worker;
    if (worker === undefined) return;
    try {
      worker.postMessage({ type: "answer", id, ...answer });
    } catch (error) {
      worker.postMessage({
        type: "answer",
        id,
        ok: false,
        error: `provider error: ${errorText(error)}`,
      });
    }
  }

  /** Add a completion's final message to the first row's usage while it runs (specs/extension-task-api.md#complete). */
  addUsage(usage: MessageUsage | undefined): void {
    const first = this.rows[0];
    if (first === undefined || first.row.status !== "running") return;
    first.registry.amend(first.row, { usage: addMessage(first.row.usage, usage) });
    this.host.tally(usage);
  }

  /** Apply one progress update to every running row (specs/extension-task-api.md#progress). */
  applyProgress(update: ProgressUpdate): void {
    if (this.ended !== undefined) return;
    const { lines, counts, label } = update;
    const amendment = {
      ...(label === undefined ? {} : { label }),
      ...(counts === undefined ? {} : { counts }),
    };
    for (const { row, registry } of this.running()) {
      if (label !== undefined || counts !== undefined) registry.amend(row, amendment);
      for (const line of lines ?? []) registry.progress(row, line);
    }
    if (counts !== undefined) this.counts = Object.keys(counts).length === 0 ? undefined : counts;
    if (lines !== undefined) this.latest = lines.at(-1);
  }

  /** Append the complete lines of a stream's output (specs/extension-task-api.md#worker). */
  applyOutput(stream: "stdout" | "stderr", text: string): void {
    if (this.ended !== undefined) return;
    this.appendLines(this.lines[stream].push(text));
  }

  private appendLines(lines: readonly string[]): void {
    for (const { row, registry } of this.running()) {
      for (const line of lines) registry.progress(row, line);
    }
  }

  /**
   * Settle every running row with `outcome`, once, after each stream's unfinished line
   * (specs/extension-task-api.md#settlement); `later` defers the rows' settlement to a microtask
   * (specs/extension-task-api.md#cancellation).
   */
  settle(outcome: Outcome, later = false): void {
    if (this.ended !== undefined) return;
    for (const stream of ["stdout", "stderr"] as const) {
      const line = this.lines[stream].finish();
      if (line !== undefined) this.appendLines([line]);
    }
    this.ended = outcome;
    if (later) queueMicrotask(() => this.settleRows(outcome));
    else this.settleRows(outcome);
  }

  private settleRows(outcome: Outcome): void {
    for (const entry of this.running()) {
      const resultPath = this.spill(entry, outcome.result);
      entry.registry.settle(entry.row, { ...outcome, resultPath });
    }
  }

  /** Write a long result to the row's result spill file; its path, or none (specs/extension-task-api.md#settlement). */
  private spill(entry: JobRow, result: string): string | undefined {
    if (result.length <= SPILL_THRESHOLD) return;
    const taskId = entry.row.taskId;
    const path = join(entry.agentDir, `${safeName(taskId)}.result.md`);
    try {
      writeFileSync(path, result, "utf8");
      return path;
    } catch (error) {
      this.host.report(
        `extension task ${taskId}: cannot write the result file ${path}: ${errorText(error)}`,
      );
      return;
    }
  }
}
