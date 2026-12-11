/**
 * SQLite pieces of the task ledger (specs/task-ledger.md): the schema, error classification, and
 * row guards.
 */

import type { DatabaseSync } from "node:sqlite";
import type { TaskKind, TaskStatus } from "./task-row.ts";
import { isCorruptError, numberOf, stringOf } from "./sqlite-helpers.ts";
import { errorMessage, isPlainObject } from "./util.ts";
import { zeroUsageSum, type UsageSum } from "./usage.ts";

/** The schema of specs/task-ledger.md#schema, verbatim. */
export const LEDGER_SCHEMA = `
CREATE TABLE sessions (
  session_id   TEXT    PRIMARY KEY,
  session_file TEXT,
  cwd          TEXT    NOT NULL,
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  input        INTEGER NOT NULL,
  output       INTEGER NOT NULL,
  cache_read   INTEGER NOT NULL,
  cache_write  INTEGER NOT NULL,
  cost         REAL    NOT NULL,
  turns        INTEGER NOT NULL,
  tool_calls   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE tasks (
  row_id        TEXT    PRIMARY KEY,
  session_id    TEXT    NOT NULL,
  task_id       TEXT    NOT NULL,
  parent_id     TEXT,
  resumes_id    TEXT,
  fleet_query   INTEGER NOT NULL,
  kind          TEXT    NOT NULL,
  background    INTEGER NOT NULL,
  cwd           TEXT    NOT NULL,
  agent         TEXT,
  label         TEXT    NOT NULL,
  model         TEXT,
  status        TEXT    NOT NULL,
  dispatched    INTEGER NOT NULL,
  started_at    INTEGER NOT NULL,
  settled_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  owner_pid     INTEGER NOT NULL,
  owner_started INTEGER NOT NULL,
  session_path  TEXT,
  result_path   TEXT,
  input         INTEGER,
  output        INTEGER,
  cache_read    INTEGER,
  cache_write   INTEGER,
  cost          REAL,
  turns         INTEGER,
  tool_calls    INTEGER
);
CREATE INDEX tasks_session ON tasks (session_id, task_id);
CREATE INDEX tasks_parent ON tasks (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX tasks_session_path ON tasks (session_path) WHERE session_path IS NOT NULL;
CREATE INDEX tasks_running ON tasks (status) WHERE status = 'running';
`;

/** The unusable reason of a failure that is not a busy database (specs/task-ledger.md#failures). */
export function failureReason(error: unknown): string {
  const message = errorMessage(error);
  return isCorruptError(error) ? `task ledger file is corrupt: ${message}` : message;
}

/** Roll back after a failed statement; SQLite may already have rolled it back itself. */
export function rollbackQuietly(db: DatabaseSync): void {
  if (!db.isTransaction) return;
  db.exec("ROLLBACK");
}

/** The columns of a `tasks` row that the derived figures read (specs/task-ledger.md#derived-figures). */
export interface LedgerFigureRow {
  rowId: string;
  parentId: string | null;
  kind: TaskKind;
  status: TaskStatus;
  dispatched: boolean;
  startedAt: number;
  settledAt: number | null;
  /** The own usage: the six usage columns, a zero usage sum when they are null. */
  own: UsageSum;
  /** The own tool-call count; undefined for a `bash` row, whose `tool_calls` is null. */
  toolCalls: number | undefined;
}

/** The SELECT list that `figureRowOf` reads. */
export const FIGURE_COLUMNS =
  "row_id, parent_id, kind, status, dispatched, started_at, settled_at, input, output, cache_read, cache_write, cost, turns, tool_calls";

const KINDS: readonly string[] = ["agent", "script", "bash"];
const STATUSES: readonly string[] = ["running", "completed", "failed", "cancelled", "interrupted"];

function isKind(value: unknown): value is TaskKind {
  return typeof value === "string" && KINDS.includes(value);
}

function isStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && STATUSES.includes(value);
}

/** A usage sum of six usage columns; a zero usage sum when they are null (specs/task-ledger.md#derived-figures). */
export function usageOfColumns(row: Record<string, unknown>): UsageSum {
  const zero = zeroUsageSum();
  return {
    input: numberOf(row.input) ?? zero.input,
    output: numberOf(row.output) ?? zero.output,
    cacheRead: numberOf(row.cache_read) ?? zero.cacheRead,
    cacheWrite: numberOf(row.cache_write) ?? zero.cacheWrite,
    cost: numberOf(row.cost) ?? zero.cost,
    turns: numberOf(row.turns) ?? zero.turns,
  };
}

/** A `tasks` row read with `FIGURE_COLUMNS`; an error names a row that is not one. */
export function figureRowOf(row: unknown): LedgerFigureRow {
  if (!isPlainObject(row)) throw new Error("task ledger row is not an object");
  const rowId = stringOf(row.row_id);
  const startedAt = numberOf(row.started_at);
  const parentId = row.parent_id === null ? null : stringOf(row.parent_id);
  const settledAt = row.settled_at === null ? null : numberOf(row.settled_at);
  if (
    rowId === undefined ||
    startedAt === undefined ||
    parentId === undefined ||
    settledAt === undefined ||
    !isKind(row.kind) ||
    !isStatus(row.status)
  ) {
    throw new Error(`task ledger row has unexpected columns: ${JSON.stringify(row)}`);
  }
  return {
    rowId,
    parentId,
    kind: row.kind,
    status: row.status,
    dispatched: row.dispatched === 1,
    startedAt,
    settledAt,
    own: usageOfColumns(row),
    toolCalls: numberOf(row.tool_calls),
  };
}

export function addUsage(a: UsageSum, b: UsageSum): UsageSum {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
    turns: a.turns + b.turns,
  };
}
