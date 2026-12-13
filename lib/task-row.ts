import type { TaskRegistry } from "./registry.ts";
import type { LedgerLink } from "./task-ledger-wiring.ts";
import type { UsageSum } from "./usage.ts";
import { NO_TAGS, type TaskTags } from "./task-tags.ts";
import { formatTokens } from "./usage.ts";
import { shortenSessionDir } from "./util.ts";

/**
 * Task rows per specs/task-registry.md#task-row: common fields on the
 * abstract base, kind-specific fields on one subclass per task kind; each kind
 * owns its `<detail>` segment of the task tree widget line (specs/task.md#task-tree-widget).
 */

export type TaskKind = "agent" | "script" | "bash" | "extension";
/**
 * What a `cancel` came from (specs/task-registry.md#operations): a `Task` `kill`, a browser kill, or a
 * `cancelAll`; a handler that does not need it ignores it.
 */
export type CancelCause = "kill" | "browser" | "end";
/** An extension job's counts (specs/extension-task-api.md#progress), in their key order. */
export type TaskCounts = Readonly<Record<string, number>>;
export type TaskStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type TerminalStatus = Exclude<TaskStatus, "running">;
/** What `settle` may produce: `interrupted` is set only by a rebuild, never by `settle` (specs/task-registry.md#task-row). */
export type SettleStatus = "completed" | "failed" | "cancelled";

/** Theme coloring of a rendered task line (specs/task.md#task-tree-widget, specs/task-browser.md#common-rendering). */
export interface TaskPaint {
  status(text: string, status: TaskStatus): string;
  orphan(text: string): string;
  elapsed(text: string): string;
  detail(text: string): string;
  /** `<time>`, the list page's leading segment (specs/task-browser.md#list-page): the widget line has none. */
  time?: ((text: string) => string) | undefined;
}

const identityText = (text: string): string => text;

export const identityPaint: TaskPaint = {
  status: (text) => text,
  orphan: (text) => text,
  elapsed: (text) => text,
  detail: (text) => text,
};

/** `<elapsed>` per specs/task.md#task-tree-widget: `<s>s`, then `<m>m<ss>s`, then `<h>h<mm>m`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(total / 3600)}h${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
}

// CSI, OSC (BEL or ST terminated), then other two-byte ESC sequences.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

/** Text with ANSI escape sequences and control characters removed. */
export function plainText(text: string): string {
  return text.replace(ANSI, "").replace(CONTROL, "");
}

// Control characters other than the tab and the line breaks (\t, \n, \r).
// eslint-disable-next-line no-control-regex
const CONTROL_KEEPING_BREAKS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * Text with ANSI escape sequences and control characters removed, except line breaks and
 * tabs (specs/task.md#task-detail-feed).
 */
export function feedText(text: string): string {
  return text.replace(ANSI, "").replace(CONTROL_KEEPING_BREAKS, "");
}

// Control characters other than the tab (\t) and the line feed: the tool card keeps a tab, which
// indents source and output, and drops the rest, a carriage return included.
// eslint-disable-next-line no-control-regex
const CONTROL_KEEPING_TABS_AND_BREAKS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Text with ANSI escape sequences and control characters removed, except tabs and line feeds
 * (specs/tool-card.md#shell).
 */
export function cardText(value: string): string {
  return value.replace(ANSI, "").replace(CONTROL_KEEPING_TABS_AND_BREAKS, "");
}

/** `<label>` per specs/task.md#task-tree-widget: first line, ANSI escapes and control characters removed. */
export function labelText(label: string): string {
  return plainText(label.split(/\r?\n/, 1)[0] ?? "");
}

/** The display label for the terminal: the agent directory as `$PI_DENT_SESSION_DIR` (specs/agent-tool.md#child-session). */
export function shownLabel(label: string): string {
  return shortenSessionDir(labelText(label));
}

export interface TaskRowInit {
  taskId: string;
  cohort: string;
  label: string;
  background: boolean;
  startedAt: number;
  /** Tags set at `register`; `{}` when the row has none (specs/task-registry.md#tags). */
  tags?: TaskTags | undefined;
}

export abstract class TaskRow {
  abstract readonly kind: TaskKind;
  readonly taskId: string;
  readonly background: boolean;
  readonly cohort: string;
  label: string;
  status: TaskStatus = "running";
  /** Registration time, milliseconds since the Unix epoch. */
  readonly startedAt: number;
  /** Settlement time, milliseconds since the Unix epoch; present once settled. */
  settledAt?: number | undefined;
  /** Result file, set by the owning contract at settlement. */
  resultPath?: string | undefined;
  /** Progress projection entries, in append order; `at` is the append time (epoch ms). */
  progress: Array<{ at: number; line: string }> = [];
  /** Settled result text; present once settled. */
  result?: string | undefined;
  /** Completion notification consumed: born consumed for foreground rows (specs/task-registry.md#cohorts). */
  consumed: boolean;
  /** False at registration; true once adopted (specs/task-registry.md#registry-end). */
  orphan = false;
  /** False at registration; true once a cancel is a browser kill (specs/task-registry.md#task-row). */
  browserKill = false;
  /** Tags of the row, set at `register`; never changed afterwards (specs/task-registry.md#tags). */
  readonly tags: TaskTags;
  /** Cancellation handler, set by the owning contract; present while running. */
  cancel?: ((cause?: CancelCause) => void) | undefined;
  /** The row's ledger row (specs/task-ledger.md#ledger-row); absent when it has none. */
  ledger?: LedgerLink | undefined;

  constructor(init: TaskRowInit) {
    this.taskId = init.taskId;
    this.cohort = init.cohort;
    this.label = init.label;
    this.background = init.background;
    this.startedAt = init.startedAt;
    this.tags = init.tags ?? NO_TAGS;
    this.consumed = !init.background;
  }

  /** Apply an `amend` (specs/task-registry.md#operations); returns whether a field changed. */
  apply(fields: { label?: string }): boolean {
    if (fields.label === undefined || fields.label === this.label) return false;
    this.label = fields.label;
    return true;
  }

  /** Kind-owned `<detail>` segment (specs/task.md#task-tree-widget); empty when none. */
  protected abstract detail(): string;

  /** `<delivery>` (specs/task.md#task-tree-widget). */
  get delivery(): "bg" | "fg" {
    return this.background ? "bg" : "fg";
  }

  /** `<detail>` with ANSI escape sequences and control characters removed. */
  displayDetail(): string {
    return plainText(this.detail());
  }

  /** Milliseconds `<elapsed>` counts: to `settledAt` once the row has one, else to `now`. */
  elapsedMs(now: number): number {
    return (this.settledAt ?? now) - this.startedAt;
  }

  /** `<elapsed>` (specs/task.md#task-tree-widget). */
  elapsedText(now: number): string {
    return formatElapsed(this.elapsedMs(now));
  }

  /**
   * The one task line (specs/task.md#task-tree-widget, specs/task-browser.md#list-page). The caller supplies
   * `<prefix>`. Without `time` it is the widget line: `<status>` only for an interrupted task, then
   * `<elapsed>`, then the running agent row's live figures; with the list page's `<time>` it is the
   * list row, which puts `<time> · <elapsed>` first, names every `<status>` and shows no live
   * figures. The paint carries the remaining differences: each surface's `<status>` colors,
   * and `<detail>`, which the list page leaves uncolored.
   */
  renderLine(now: number, paint: TaskPaint = identityPaint, time?: string): string {
    const elapsed = paint.elapsed(this.elapsedText(now));
    const orphan = this.orphan ? ` · ${paint.orphan("orphan")}` : "";
    const detail = this.displayDetail();
    const status = paint.status(this.status, this.status);
    const fields = `${this.taskId} · ${this.kind} · ${this.delivery}${orphan} · ${status}`;
    const tail = `${detail === "" ? "" : `${paint.detail(detail)} · `}${shownLabel(this.label)}`;
    // The widget line names only `interrupted`; the list page names every status (specs/task.md#task-tree-widget).
    if (time === undefined) {
      const named = this.status === "interrupted" ? `${status} · ` : "";
      return `${this.taskId} · ${this.kind} · ${this.delivery}${orphan} · ${named}${elapsed} · ${this.liveFigures()}${tail}`;
    }
    return `${(paint.time ?? identityText)(time)} · ${elapsed} · ${fields} · ${tail}`;
  }

  /** Live figures between `<elapsed> · ` and `<detail>`: none outside a running widget `agent` row. */
  protected liveFigures(): string {
    return "";
  }
}

/** The `<context>` figures of a running agent row (specs/task.md#task-tree-widget). */
export interface ContextOccupancy {
  /** The latest ended child assistant message's token total; 0 while unknown. */
  used: number;
  /** The child model's context window; 0 while unknown. */
  capacity: number;
}

export class AgentTaskRow extends TaskRow {
  readonly kind = "agent";
  /** Canonical serialization of the dispatch plan's model, set by the owning contract. */
  model?: string | undefined;
  agent?: string | undefined;
  task?: string | undefined;
  /** Session file of the current attempt's child session. */
  sessionPath?: string | undefined;
  /** Absolute path of the task record file; deleted when the row is consumed (specs/task-record.md#lifecycle). */
  recordPath?: string | undefined;
  /** Usage sum of the dispatch (specs/agent-tool.md#usage); absent until its first assistant message ends. */
  usage?: UsageSum | undefined;
  /** Tool calls of the messages added to `usage` (specs/task-registry.md#task-row): `0` at `register`, absent on a rebuilt row. */
  toolCalls?: number | undefined;
  /** Context occupancy of the widget line (specs/task.md#task-tree-widget): `used` is the latest ended child assistant message's token total, 0 while unknown; `capacity` is the child model's context window, 0 while unknown. */
  context?: ContextOccupancy | undefined;
  /** Attached task registry (specs/task-registry.md#nesting). */
  children?: TaskRegistry | undefined;

  override apply(fields: {
    label?: string;
    model?: string;
    agent?: string;
    sessionPath?: string;
    usage?: UsageSum;
    toolCalls?: number;
    context?: ContextOccupancy;
  }): boolean {
    let changed = super.apply(fields);
    if (fields.usage !== undefined) {
      this.usage = fields.usage;
      changed = true;
    }
    if (fields.context !== undefined) {
      this.context = { ...fields.context };
      changed = true;
    }
    if (fields.toolCalls !== undefined && fields.toolCalls !== this.toolCalls) {
      this.toolCalls = fields.toolCalls;
      changed = true;
    }
    for (const key of ["model", "agent", "sessionPath"] as const) {
      const value = fields[key];
      if (value !== undefined && value !== this[key]) {
        this[key] = value;
        changed = true;
      }
    }
    return changed;
  }

  protected detail(): string {
    return this.model ?? "";
  }

  /** `<turns> · ` then `<context> · ` when known (specs/task.md#task-tree-widget); absent while not running. */
  override liveFigures(): string {
    if (this.status !== "running") return "";
    const turns = this.usage?.turns ?? 0;
    const context = this.context;
    const used = context?.used ?? 0;
    if (used <= 0) return `${turns} ${turns === 1 ? "turn" : "turns"} · `;
    const capacity = context?.capacity ?? 0;
    const shown =
      capacity > 0 ? `${formatTokens(used)}/${formatTokens(capacity)}` : formatTokens(used);
    return `${turns} ${turns === 1 ? "turn" : "turns"} · ${shown} ctx · `;
  }
}

export class ScriptTaskRow extends TaskRow {
  readonly kind = "script";
  /** The script source of the call (specs/task-registry.md#task-row); set by `register` and by the owning contract at source resolution. */
  code = "";
  /** The number of nested calls the run has started (specs/task-registry.md#task-row). */
  toolCalls = 0;

  override apply(fields: { label?: string; toolCalls?: number }): boolean {
    let changed = super.apply(fields);
    if (fields.toolCalls !== undefined && fields.toolCalls !== this.toolCalls) {
      this.toolCalls = fields.toolCalls;
      changed = true;
    }
    return changed;
  }

  protected detail(): string {
    return "";
  }
}

export class BashTaskRow extends TaskRow {
  readonly kind = "bash";
  /** The call's `command` text, unchanged (specs/task-registry.md#task-row); set by `register`. */
  command = "";

  protected detail(): string {
    return "";
  }
}

/** An extension job's row (specs/task-registry.md#task-row, specs/extension-task-api.md#register). */
export class ExtensionTaskRow extends TaskRow {
  readonly kind = "extension";
  /** The registering extension's name; set by `register`. */
  extension = "";
  /** The job key, when the request gave one; set by `register`. */
  key?: string | undefined;
  /** The job's counts; absent while the job has none (specs/extension-task-api.md#progress). */
  counts?: TaskCounts | undefined;
  /** The usage sum of the job's completions, on its first row only (specs/extension-task-api.md#complete). */
  usage?: UsageSum | undefined;

  /** An empty `counts` clears them (specs/extension-task-api.md#progress). */
  override apply(fields: { label?: string; counts?: TaskCounts; usage?: UsageSum }): boolean {
    let changed = super.apply(fields);
    if (fields.usage !== undefined) {
      this.usage = fields.usage;
      changed = true;
    }
    if (fields.counts !== undefined && !sameCounts(fields.counts, this.counts)) {
      this.counts = Object.keys(fields.counts).length === 0 ? undefined : { ...fields.counts };
      changed = true;
    }
    return changed;
  }

  protected detail(): string {
    return this.extension;
  }
}

/** Whether two counts hold the same names, values, and order; no counts equals empty ones. */
function sameCounts(a: TaskCounts, b: TaskCounts | undefined): boolean {
  const left = Object.entries(a);
  const right = Object.entries(b ?? {});
  return (
    left.length === right.length &&
    left.every(([name, value], i) => right[i]?.[0] === name && Object.is(right[i]?.[1], value))
  );
}

/** A row's `toolCalls` (specs/task-registry.md#task-row): none for a `bash` row or a rebuilt row. */
export function toolCallsOf(row: TaskRow): number | undefined {
  if (row instanceof AgentTaskRow || row instanceof ScriptTaskRow) return row.toolCalls;
  return;
}

/** Fields `amend` may replace on a row of type `R` (specs/task-registry.md#operations). */
export type TaskAmendment<R extends TaskRow> = Parameters<R["apply"]>[0];

export function createTaskRow(kind: TaskKind, init: TaskRowInit): TaskRow {
  switch (kind) {
    case "agent":
      return new AgentTaskRow(init);
    case "script":
      return new ScriptTaskRow(init);
    case "bash":
      return new BashTaskRow(init);
    case "extension":
      return new ExtensionTaskRow(init);
  }
}
