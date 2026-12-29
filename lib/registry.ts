import { randomInt } from "node:crypto";
import type { HostSession } from "./host.ts";
import { deleteRecord } from "./task-record.ts";
import {
  AgentTaskRow,
  BashTaskRow,
  type CancelCause,
  createTaskRow,
  ExtensionTaskRow,
  labelText,
  ScriptTaskRow,
  type SettleStatus,
  type TaskCounts,
  type TaskAmendment,
  type TaskKind,
  type TaskRow,
} from "./task-row.ts";
import { shortUuid, errorMessage } from "./util.ts";
import { hostTagsOfCall, NO_TAGS, type TaskTags } from "./task-tags.ts";

/**
 * Extension-owned task registry per specs/task-registry.md: per-session store
 * of task rows, registration-order retention, single settlement, cohort
 * completion notification, interrupted rebuild notification, per-attempt
 * nesting, and recursive change events.
 */

export {
  AgentTaskRow,
  BashTaskRow,
  ExtensionTaskRow,
  ScriptTaskRow,
  type SettleStatus,
  TaskRow,
  type TaskKind,
  type TaskStatus,
} from "./task-row.ts";

export const SPILL_THRESHOLD = 8000;

/** Every issued taskId; adopted rows keep theirs, so uniqueness is process-wide (specs/task-registry.md#task-row). */
const issuedTaskIds = new Set<string>();

export const PROGRESS_CAP = 1000;

/** Registering into a task registry that is not live must fail the invocation (specs/task-registry.md#ownership). */
class RegistryNotLiveError extends Error {
  readonly code = "registry-not-live" as const;

  constructor() {
    super("task registry is not live: the owning session has ended");
    this.name = "RegistryNotLiveError";
  }
}

/** Whether a caught failure is the registry-not-live failure (specs/task-registry.md#ownership). */
export function isRegistryNotLiveError(error: unknown): error is RegistryNotLiveError {
  return error instanceof RegistryNotLiveError;
}

/**
 * Whether the session wrote a task record for the row — only a background `agent` task has one
 * (specs/task-record.md#lifecycle) — so a rebuild restores the task and its result survives.
 */
function recorded(row: TaskRow): boolean {
  return row instanceof AgentTaskRow && row.recordPath !== undefined;
}

/** What a `register` call tells the task ledger beyond the row (specs/task-ledger.md#ledger-row and specs/task-ledger.md#parent-row). */
export interface RegisterCall {
  toolCallId?: string | undefined;
  fleetQuery?: boolean | undefined;
}

/**
 * Observes `register`, a changing `amend`, and `settle` of the registry's rows, after each is
 * applied: the task ledger's writes (specs/task-ledger.md#write-rules). A throwing observer affects
 * neither the operation nor the task.
 */
export interface TaskObserver {
  registered(row: TaskRow, call: RegisterCall): void;
  amended(row: TaskRow, fields: object): void;
  settled(row: TaskRow): void;
}

/**
 * Where a registered row's tags come from (specs/task-registry.md#tags): the task row whose ledger
 * row is its parent row ([task-ledger.md, parent row](../../specs/task-ledger.md#parent-row)),
 * whether or not the task ledger is usable; without one, the host tags of the plugin UI tool call
 * that registers it, by its tool call ID.
 */
export interface TagSource {
  parentRow(toolCallId: string | undefined): TaskRow | undefined;
}

interface RegisterInput<K extends TaskKind> extends RegisterCall {
  kind: K;
  cohort: string;
  label: string;
  background: boolean;
  task?: string | undefined;
  /** `bash` rows: the call's `command` text, unchanged (specs/task-registry.md#task-row). */
  command?: string | undefined;
  /** `script` rows: the call's script source (specs/task-registry.md#task-row). */
  code?: string | undefined;
  /** `extension` rows: the registering extension's name (specs/task-registry.md#task-row). */
  extension?: string | undefined;
  key?: string | undefined;
  counts?: TaskCounts | undefined;
}

export class TaskRegistry {
  private readonly owned: TaskRow[] = [];
  private isLive = true;

  /** Registries that attach this one as `children`; the emit recursion follows it (specs/task-registry.md#registry-changes). */
  private readonly parents = new Set<TaskRegistry>();
  /** The registry that attached this one as `children`; the adoption chain follows it (specs/task-registry.md#registry-end). */
  private adopter: TaskRegistry | undefined;
  private readonly notifiedCohorts = new Set<string>();
  /** Cohorts whose failed completion notification was already reported (specs/task-registry.md#cohorts). */
  private readonly reportedCohorts = new Set<string>();
  /** Whether the failed interrupted notification was already reported (specs/task-registry.md#cohorts). */
  private interruptedReported = false;
  /** Accepted interrupted notifications not answered yet (specs/task-registry.md#cohorts). */
  private unanswered: Array<{ token: number; rows: TaskRow[]; entered: boolean }> = [];
  /** `stopReason` of the last assistant message of the latest agent loop (specs/task-registry.md#cohorts). */
  private lastStopReason: string | undefined;
  /** Rows whose interrupted notification is answered (specs/task-registry.md#cohorts). */
  private readonly answered = new WeakSet<TaskRow>();
  private readonly listeners = new Set<() => void>();

  private readonly hostProvider: () => HostSession | null | undefined;
  private readonly nextTaskId: () => string;
  /**
   * Reports a notification the host did not deliver (specs/task-registry.md#cohorts) and the
   * results an `end` leaves untaken (specs/task-registry.md#registry-end), through the sink the
   * engine gave this registry.
   */
  private readonly report?: ((message: string) => void) | undefined;
  private readonly observer?: TaskObserver | undefined;
  private readonly tags?: TagSource | undefined;

  /**
   * `nextTaskId` supplies the candidates a new row's `taskId` is drawn from: `shortUuid` by
   * default, a fake in a test that needs a collision (specs/task-registry.md#task-row). `report`
   * is the sink a notification failure and an undelivered result reach (specs/task-registry.md#cohorts,
   * specs/task-registry.md#registry-end): the boot window's UI for a main session's registry, the
   * dispatching session's warning channel for a child's; a registry without one reports nothing.
   * `observer` writes the task ledger. `tags` names the parent row of each registered row
   * (specs/task-registry.md#tags).
   */
  constructor(
    hostProvider: () => HostSession | null | undefined,
    nextTaskId: () => string = shortUuid,
    report?: (message: string) => void,
    observer?: TaskObserver,
    tags?: TagSource,
  ) {
    this.hostProvider = hostProvider;
    this.nextTaskId = nextTaskId;
    this.report = report;
    this.observer = observer;
    this.tags = tags;
  }

  /** Tell the observer; its failure never reaches the operation (specs/task-ledger.md#writes). */
  private observe(notice: (observer: TaskObserver) => void): void {
    if (this.observer === undefined) return;
    try {
      notice(this.observer);
    } catch (error) {
      process.emitWarning(`pi-dent: task ledger write failed: ${errorMessage(error)}`);
    }
  }

  /** Whether the owning session is still current (specs/task-registry.md#ownership and specs/task-registry.md#registry-end). */
  get live(): boolean {
    return this.isLive;
  }

  get rows(): readonly TaskRow[] {
    return this.owned;
  }

  /**
   * Appends a `running` row with a fresh `taskId` and `startedAt` (specs/task-registry.md#task-row, specs/task-registry.md#operations);
   * a late background joiner re-opens an already-notified cohort (specs/task-registry.md#cohorts).
   * Throws RegistryNotLiveError when the registry is not live (specs/task-registry.md#ownership).
   */
  register(input: RegisterInput<"agent">): AgentTaskRow;
  register(input: RegisterInput<"script">): ScriptTaskRow;
  register(input: RegisterInput<"bash">): BashTaskRow;
  register(input: RegisterInput<"extension">): ExtensionTaskRow;
  register(input: RegisterInput<TaskKind>): TaskRow {
    if (!this.isLive) throw new RegistryNotLiveError();
    if (input.background && this.notifiedCohorts.has(input.cohort)) {
      this.notifiedCohorts.delete(input.cohort);
    }
    // specs/task-registry.md#cohorts
    const row = createTaskRow(input.kind, {
      taskId: this.uniqueTaskId(),
      cohort: input.cohort,
      label: input.label,
      background: input.background,
      startedAt: Date.now(),
      tags: this.tagsFor(input.toolCallId),
    });
    if (row instanceof AgentTaskRow) {
      row.task = input.task;
      row.toolCalls = 0;
    }
    if (row instanceof BashTaskRow && input.command !== undefined) row.command = input.command;
    if (row instanceof ScriptTaskRow && input.code !== undefined) row.code = input.code;
    if (row instanceof ExtensionTaskRow) {
      row.extension = input.extension ?? "";
      row.key = input.key;
      if (input.counts !== undefined && Object.keys(input.counts).length > 0) {
        row.counts = { ...input.counts };
      }
    }
    this.owned.push(row);
    this.observe((observer) =>
      observer.registered(row, { toolCallId: input.toolCallId, fleetQuery: input.fleetQuery }),
    );
    this.emit();
    return row;
  }

  /**
   * The tags of a row registered by `toolCallId` (specs/task-registry.md#tags): every tag of its
   * parent row when it has one, else the host tags of the plugin UI tool call `toolCallId`.
   */
  private tagsFor(toolCallId: string | undefined): TaskTags {
    const parent = this.tags?.parentRow(toolCallId);
    return parent === undefined ? (hostTagsOfCall(toolCallId) ?? NO_TAGS) : { ...parent.tags };
  }

  /** The row with the given taskId, or none (specs/task-registry.md#operations `get`). */
  get(taskId: string): TaskRow | undefined {
    return this.owned.find((row) => row.taskId === taskId);
  }

  /** Every row in registration order (specs/task-registry.md#operations `list`). */
  list(): TaskRow[] {
    return [...this.owned];
  }

  /**
   * Settle a row once; the first committed outcome is preserved; clears `cancel`
   * and `children` (specs/task-registry.md#operations). `interrupted` is set only by a rebuild, never
   * by `settle` (specs/task-registry.md#task-row), so the status type admits only SettleStatus.
   */
  settle(
    row: TaskRow,
    outcome: {
      status: SettleStatus;
      result?: string | undefined;
      resultPath?: string | undefined;
    },
  ): void {
    const owner = this.holder(row);
    if (owner !== this) {
      owner.settle(row, outcome);
      return;
    }
    if (row.status !== "running") return;
    row.status = outcome.status;
    row.result = outcome.result;
    if (outcome.resultPath !== undefined) row.resultPath = outcome.resultPath;
    row.settledAt = Date.now();
    if (row instanceof AgentTaskRow) row.streamedChars = 0;
    this.detachChildren(row);
    row.cancel = undefined;
    this.observe((observer) => observer.settled(row));
    this.emit();
    this.notifyCohort(row.cohort);
  }

  /**
   * Send a cohort's completion notification, then consume the rows it lists, in that order
   * (specs/task-registry.md#cohorts): a notification no host accepted leaves the rows unconsumed and the cohort
   * unnotified, so its next notification lists them again, and is reported once for that cohort.
   */
  private notifyCohort(cohort: string): void {
    const notification = this.cohortNotification(cohort);
    if (notification === undefined) return;
    const delivery = this.send(notification.message);
    if (!delivery.delivered) {
      if (this.reportedCohorts.has(cohort)) return;
      this.reportedCohorts.add(cohort);
      this.reportNotDelivered(delivery.error);
      return;
    }
    this.notifiedCohorts.add(cohort);
    // specs/task-record.md#lifecycle
    for (const row of notification.rows) row.consumed = true;
    // specs/task-registry.md#registry-changes
    this.emit();
  }

  /** Send `message` into the session's conversation; the failure when no host accepted it (specs/task-registry.md#cohorts). */
  private send(
    message: string | undefined,
    token?: number,
  ): { delivered: true } | { delivered: false; error: unknown } {
    if (message === undefined) return { delivered: false, error: "no message to send" };
    const host = this.hostProvider();
    if (!host) return { delivered: false, error: "no live session for the notification" };
    try {
      host.notify(message, token);
      return { delivered: true };
    } catch (error) {
      return { delivered: false, error };
    }
  }

  /** specs/task-registry.md#cohorts: one warning through the sink, and nothing at all without one. */
  private reportNotDelivered(error: unknown): void {
    this.report?.(`task notification was not delivered: ${errorMessage(error)}`);
  }

  /**
   * specs/task-registry.md#registry-end: the rows no live task registry takes over lose their
   * result, so `end` names them once, through the same sink as a refused notification. A main
   * session's own row with a task record is left out: the next start of the session rebuilds it
   * from that record; a child session's record, adopted or not, is never read
   * (specs/task-record.md#rebuild). A registry with no adopter is a main session's, or a Fleet
   * query's, which holds no recorded row: a child session's registry always is adopted, at its
   * creation.
   */
  private reportUndeliveredResults(): void {
    const rebuilt = (row: TaskRow): boolean =>
      this.adopter === undefined && !row.orphan && recorded(row);
    const dropped = this.owned.filter(
      (row) => (row.status === "running" || !row.consumed) && !rebuilt(row),
    );
    if (dropped.length === 0) return;
    const taskIds = dropped.map((row) => row.taskId).join(", ");
    this.report?.(`task results were not delivered: no live session to take over ${taskIds}`);
  }

  /** Replace `label` and kind-specific fields of a running row; a no-op on a settled row (specs/task-registry.md#operations). */
  amend<R extends TaskRow>(row: R, fields: TaskAmendment<R>): void {
    const owner = this.holder(row);
    if (owner !== this) {
      owner.amend(row, fields);
      return;
    }
    if (row.status !== "running") return;
    const changed = row.apply(fields);
    if (!changed) return;
    this.observe((observer) => observer.amended(row, fields));
    this.emit();
  }

  /** Append one progress line, keeping the latest 1000; a no-op on a settled row (specs/task-registry.md#operations). */
  progress(row: TaskRow, line: string): void {
    const owner = this.holder(row);
    if (owner !== this) {
      owner.progress(row, line);
      return;
    }
    if (row.status !== "running") return;
    row.progress.push({ at: Date.now(), line });
    if (row.progress.length > PROGRESS_CAP)
      row.progress.splice(0, row.progress.length - PROGRESS_CAP);
    this.emit();
  }

  /**
   * Mark the completion notification as consumed (specs/task-registry.md#cohorts). A consumed
   * `agent` row's task record is deleted, and a delete failure must never
   * throw out of consume (specs/task-record.md#lifecycle). A running row keeps its
   * record: the task is still live and settles later.
   */
  consume(row: TaskRow): void {
    const changed = !row.consumed;
    row.consumed = true;
    if (row instanceof AgentTaskRow && row.recordPath !== undefined && row.status !== "running") {
      try {
        deleteRecord(row.recordPath);
        // ast-grep-ignore: no-empty-catch -- specs/task-record.md#lifecycle
      } catch {
        // The record may be undeletable; consumption stands (specs/task-record.md#lifecycle).
      }
    }
    // Consumption can remove a row from a widget's content (specs/task.md#task-tree-widget).
    if (changed) this.emit();
  }

  /**
   * Set `browserKill` when the cancel is a browser kill, then invoke the row's cancellation
   * handler while running; a no-op on a settled row (specs/task-registry.md#operations).
   */
  cancel(row: TaskRow, browserKill = false): void {
    this.cancelFor(row, browserKill ? "browser" : "kill");
  }

  /** `cancel`, telling the handler what the cancel came from (specs/extension-task-api.md#cancellation). */
  private cancelFor(row: TaskRow, cause: CancelCause): void {
    if (row.status !== "running") return;
    if (cause === "browser") row.browserKill = true;
    row.cancel?.(cause);
  }

  /** Invoke `cancel` on every running row, not as a browser kill (specs/task-registry.md#operations). */
  cancelAll(): void {
    for (const row of this.owned) this.cancelFor(row, "end");
  }

  /** Set or replace `children` of a running `agent` row (specs/task-registry.md#operations and specs/task-registry.md#nesting). */
  attach(row: AgentTaskRow, children: TaskRegistry): void {
    const owner = this.holder(row);
    if (owner !== this) {
      owner.attach(row, children);
      return;
    }
    if (row.status !== "running") return;
    if (row.children === children) return;
    this.detachChildren(row);
    row.children = children;
    children.parents.add(this);
    children.adopter = this;
    this.emit();
  }

  /** Whether the registry currently holding `row` is live (specs/agent-tool.md#recovery). */
  holderLive(row: TaskRow): boolean {
    return this.holder(row).isLive;
  }

  /**
   * Stop being live; adopt every running and every unconsumed row into the nearest live
   * registry in the attach chain, else report the results no one takes over and `cancelAll`
   * (specs/task-registry.md#registry-end). A registry that is not live is left alone.
   */
  end(): void {
    if (!this.isLive) return;
    this.isLive = false;
    const target = this.liveAdopter();
    if (!target) {
      this.reportUndeliveredResults();
      this.cancelAll();
      return;
    }
    const adopted = this.owned.filter((row) => row.status === "running" || !row.consumed);
    if (adopted.length === 0) return;
    let kept = 0;
    for (const row of this.owned) {
      if (row.status === "running" || !row.consumed) continue;
      this.owned[kept++] = row;
    }
    this.owned.length = kept;
    for (const row of adopted) {
      row.orphan = true;
      target.owned.push(row);
      // The adopter becomes the attacher of the row's children (specs/task-registry.md#registry-end).
      const children = row instanceof AgentTaskRow ? row.children : undefined;
      if (children) {
        children.parents.delete(this);
        children.parents.add(target);
        children.adopter = target;
      }
    }
    target.emit();
    // Adoption may leave an adopted cohort with no running row (specs/task-registry.md#cohorts).
    for (const cohort of new Set(adopted.map((row) => row.cohort))) target.notifyCohort(cohort);
  }

  /**
   * Insert pre-built rows restored from task records (specs/task-record.md#rebuild):
   * skip a row whose taskId a row of this registry already carries, reserve the
   * taskIds of the rest, append them in order with one change event each, then
   * send one interrupted notification for the inserted interrupted rows, which
   * is never consumed (specs/task-registry.md#cohorts). Rows an earlier rebuild inserted are neither
   * inserted nor listed again. Returns the inserted rows. A no-op on a registry
   * that is not live.
   */
  rebuild(rows: AgentTaskRow[]): AgentTaskRow[] {
    if (!this.isLive) return [];
    const inserted: AgentTaskRow[] = [];
    for (const row of rows) {
      if (this.owned.some((existing) => existing.taskId === row.taskId)) continue;
      issuedTaskIds.add(row.taskId);
      this.owned.push(row);
      inserted.push(row);
      this.emit();
    }
    const interrupted = inserted.filter((row) => row.status === "interrupted");
    if (interrupted.length === 0) return inserted;
    const message = [
      "Interrupted tasks (resume with Agent resume=<taskId>):",
      ...interrupted.map((row) => this.listLine(row)),
    ].join("\n");
    // Why: the host can deliver a notification queued before a reload, so no registry may reuse a token.
    const token = randomInt(2 ** 48 - 1);
    const delivery = this.send(message, token);
    if (delivery.delivered) {
      this.unanswered.push({ token, rows: interrupted, entered: false });
    } else if (!this.interruptedReported) {
      this.interruptedReported = true;
      this.reportNotDelivered(delivery.error);
    }
    return inserted;
  }

  /** The notification sent with `token` entered the session's conversation (specs/task-registry.md#cohorts). */
  notificationEntered(token: number): void {
    for (const notice of this.unanswered) if (notice.token === token) notice.entered = true;
  }

  /** An agent loop ended; the host can still retry it (specs/task-registry.md#cohorts). */
  loopEnded(stopReason: string | undefined): void {
    this.lastStopReason = stopReason;
  }

  /** The agent run settled, retries included; answers the notifications that entered (specs/task-registry.md#cohorts). */
  runSettled(aborted: boolean): void {
    const stopReason = this.lastStopReason;
    this.lastStopReason = undefined;
    if (aborted || stopReason === undefined) return;
    if (stopReason === "error" || stopReason === "aborted" || stopReason === "length") return;
    const entered = this.unanswered.filter((notice) => notice.entered);
    if (entered.length === 0) return;
    this.unanswered = this.unanswered.filter((notice) => !notice.entered);
    for (const notice of entered) for (const row of notice.rows) this.answered.add(row);
    this.emit();
  }

  /** Whether the row's interrupted notification is answered (specs/task-registry.md#cohorts). */
  isAnswered(row: TaskRow): boolean {
    return this.answered.has(row);
  }

  /** Register a listener for registry changes (specs/task-registry.md#registry-changes); returns the unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The summary line of specs/task-registry.md#cohorts, with the display label (specs/task-registry.md#task-row). */
  listLine(row: TaskRow): string {
    return `${row.taskId} · ${row.status} · ${labelText(row.label)}`;
  }

  /**
   * The holding rows (specs/agent-tool.md#child-session): running rows of a kind other than
   * `extension`, and running extension rows whose cohort holds an unconsumed row of another kind,
   * whose completion notification waits for them.
   */
  get holdingCount(): number {
    const holdsOther = (cohort: string): boolean =>
      this.owned.some((row) => row.cohort === cohort && row.kind !== "extension" && !row.consumed);
    return this.owned.filter(
      (row) => row.status === "running" && (row.kind !== "extension" || holdsOther(row.cohort)),
    ).length;
  }

  /**
   * Exactly one completion notification per background cohort, after every task joined;
   * none from a registry that is not live (specs/task-registry.md#cohorts). Returns the message to send and the
   * rows it lists, which the sender consumes once the host accepted the message.
   */
  private cohortNotification(cohort: string): { message: string; rows: TaskRow[] } | undefined {
    if (!this.isLive) return undefined;
    const cohortRows = this.owned.filter((row) => row.cohort === cohort);
    if (cohortRows.length === 0 || cohortRows.some((row) => row.status === "running")) return;
    if (this.notifiedCohorts.has(cohort)) return;
    // specs/task-registry.md#cohorts
    const unconsumed = cohortRows.filter(
      (row) =>
        row.background &&
        !row.consumed &&
        (row.status === "completed" || row.status === "failed" || row.status === "cancelled"),
    );
    if (unconsumed.length === 0) return;
    return {
      message: [
        "Background tasks settled:",
        ...unconsumed.map(
          (row) =>
            this.listLine(row) +
            (row.orphan ? " · adopted from a child session" : "") +
            (row.browserKill && row.status === "cancelled"
              ? " · killed by the user from the task browser"
              : ""),
        ),
      ].join("\n"),
      rows: unconsumed,
    };
  }

  /** A taskId no row of any registry of this process carries yet (specs/task-registry.md#task-row). */
  private uniqueTaskId(): string {
    let taskId = this.nextTaskId();
    while (issuedTaskIds.has(taskId)) taskId = this.nextTaskId();
    issuedTaskIds.add(taskId);
    return taskId;
  }

  private detachChildren(row: TaskRow): void {
    if (!(row instanceof AgentTaskRow)) return;
    const children = row.children;
    if (!children) return;
    children.parents.delete(this);
    row.children = undefined;
  }

  /** The nearest live registry in the attach chain, or none (specs/task-registry.md#registry-end). */
  private liveAdopter(): TaskRegistry | undefined {
    for (let r: TaskRegistry | undefined = this.adopter; r; r = r.adopter) {
      if (r.isLive) return r;
    }
    return undefined;
  }

  /** The registry in the attach chain currently holding `row`; itself when local (specs/task-registry.md#registry-end). */
  private holder(row: TaskRow): TaskRegistry {
    if (this.owned.includes(row)) return this;
    for (let r = this.adopter; r; r = r.adopter) {
      if (r.owned.includes(row)) return r;
    }
    return this;
  }

  /**
   * Call every listener of this registry and of every attaching ancestor once
   * per change, after the change is applied; a throwing listener must not
   * affect the operation or other listeners (specs/task-registry.md#registry-changes).
   */
  private emit(): void {
    if (!this.isLive) {
      const target = this.liveAdopter();
      if (target) {
        target.emit();
        return;
      }
    }
    const seen = new Set<TaskRegistry>();
    const walk = (registry: TaskRegistry): void => {
      if (seen.has(registry)) return;
      seen.add(registry);
      for (const listener of registry.listeners) {
        try {
          listener();
        } catch (error) {
          // Isolated: the operation and other listeners are unaffected (specs/task-registry.md#registry-changes).
          const text = `task registry listener failed: ${errorMessage(error)}`;
          try {
            registry.report?.(text);
          } catch {
            process.stderr.write(`pi-dent: ${text}\n`);
          }
        }
      }
      for (const parent of registry.parents) walk(parent);
    };
    walk(this);
  }
}

/**
 * The cancellation path of `Task` `kill` (specs/task-tool.md#kill): invoke the
 * row's cancellation handler and consume the row, so the model's own kill is not
 * delivered to it. Settlement stays the owning contract's and asynchronous.
 */
export function killTask(registry: TaskRegistry, row: TaskRow): void {
  registry.cancel(row);
  registry.consume(row);
}

/**
 * The task browser's kill key (specs/task-browser.md#kill-key): the same cancel, in
 * the registry that holds the row, marked as a browser kill and not consumed, so
 * the settlement is delivered as any other settled task of its delivery mode is.
 */
export function killFromBrowser(registry: TaskRegistry, row: TaskRow): void {
  registry.cancel(row, true);
}
