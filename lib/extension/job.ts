/** specs/extension-task-api.md#job */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { SPILL_THRESHOLD, type TaskRegistry } from "../registry.ts";
import type { ExtensionTaskRow, SettleStatus, TaskCounts, TaskRow } from "../task-row.ts";
import { addMessage, type MessageUsage } from "../usage.ts";
import { safeName } from "../util.ts";
import type { JobOutput, OnEnd, OutcomeCode, ProgressUpdate, RegisterFields } from "./checks.ts";
import { type CompletionAnswer, completionFailure, type CompletionJob } from "./complete.ts";
import { StreamLines } from "./output.ts";
import { errorText } from "./thread.ts";

/** specs/extension-task-api.md#buses */
export interface JobRow {
  row: ExtensionTaskRow;
  /** specs/extension-task-api.md#settlement: the registry the row was registered in; its operations reach whichever registry holds the row now. */
  registry: TaskRegistry;
  /** specs/task-ledger.md#ledger-row */
  cwd: string;
  /** specs/extension-task-api.md#settlement */
  agentDir: string;
}

export interface Outcome {
  status: SettleStatus;
  result: string;
  /** specs/extension-task-api.md#job-end */
  code?: OutcomeCode | undefined;
}

export interface JobHost {
  /** specs/config-file.md#diagnostics */
  report(message: string): void;
  /** specs/agent-tool.md#usage */
  tally(usage: MessageUsage | undefined): void;
}

export class Job implements CompletionJob {
  readonly extension: string;
  readonly key: string | undefined;
  readonly module: string;
  readonly input: unknown;
  readonly output: JobOutput;
  readonly onEnd: OnEnd | undefined;
  /** specs/extension-task-api.md#settlement */
  readonly rows: JobRow[] = [];
  waitsFor: Job | undefined;
  worker: Worker | undefined;
  workerStarted = false;
  /** specs/extension-task-api.md#job-end */
  ran = false;
  /** specs/extension-task-api.md#job-end */
  terminated = false;
  counts: TaskCounts | undefined;
  /** specs/extension-task-api.md#progress */
  latest: string | undefined;
  /** specs/extension-task-api.md#cancellation */
  reason: string | undefined;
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

  /** specs/extension-task-api.md#joining */
  get stopping(): boolean {
    return this.reason !== undefined || this.ended !== undefined;
  }

  matches(extension: string, key: string): boolean {
    return this.key === key && this.extension === extension;
  }

  get firstTaskId(): string {
    return this.rows[0]?.row.taskId ?? "";
  }

  runningRowIn(registry: TaskRegistry | undefined): TaskRow | undefined {
    const mine = new Set<TaskRow>(this.rows.map((entry) => entry.row));
    return registry?.list().find((row) => mine.has(row) && row.status === "running");
  }

  private running(): JobRow[] {
    return this.rows.filter((entry) => entry.row.status === "running");
  }

  /** specs/extension-task-api.md#complete */
  answer(id: number, answer: CompletionAnswer): void {
    const worker = this.worker;
    if (worker === undefined) return;
    try {
      worker.postMessage({ type: "answer", id, ...answer });
    } catch (error) {
      worker.postMessage({
        type: "answer",
        id,
        ...completionFailure("unsendable-message", errorText(error)),
      });
    }
  }

  /** specs/extension-task-api.md#complete */
  addUsage(usage: MessageUsage | undefined): void {
    const first = this.rows[0];
    if (first === undefined || first.row.status !== "running") return;
    first.registry.amend(first.row, { usage: addMessage(first.row.usage, usage) });
    this.host.tally(usage);
  }

  /** specs/extension-task-api.md#progress */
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

  /** specs/extension-task-api.md#worker */
  applyOutput(stream: "stdout" | "stderr", text: string): void {
    if (this.ended !== undefined) return;
    this.appendLines(this.lines[stream].push(text));
  }

  private appendLines(lines: readonly string[]): void {
    for (const { row, registry } of this.running()) {
      for (const line of lines) registry.progress(row, line);
    }
  }

  /** specs/extension-task-api.md#settlement, specs/extension-task-api.md#cancellation */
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
      entry.registry.settle(entry.row, {
        status: outcome.status,
        result: outcome.result,
        resultPath,
      });
    }
  }

  /** specs/extension-task-api.md#settlement */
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
