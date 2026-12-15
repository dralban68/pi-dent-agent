/**
 * Task ledger per specs/task-ledger.md: the SQLite file that keeps every task's ledger row and each
 * main session's ledger session row.
 *
 * Every operation is issued without waiting: it joins the process's ledger order (specs/task-ledger.md#concurrent-access), one
 * queue shared on `globalThis` by every extension instance of the process, which a drain loop
 * applies in a later turn of the event loop. A transaction that cannot begin is attempted again
 * after an awaited pause; each attempt waits inside SQLite for at most the busy timeout,
 * `BUSY_TIMEOUT_MS`.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolvedPath, sameFile, type PathIdentity } from "./fs-probe.ts";
import { searchIndexPath, sessionStorePath } from "./session-index.ts";
import {
  databaseLocator,
  isBusyError,
  numberOf,
  tableCount,
  userVersion,
  withReadOnlyDatabase,
  type DatabaseLocator,
} from "./sqlite.ts";
import {
  deleteOrphanTaskTags,
  failureReason,
  FIGURE_COLUMNS,
  figureRowOf,
  hasTaskTags,
  insertLedgerTaskRow,
  LEDGER_SCHEMA,
  rollbackQuietly,
  TASK_TAGS_SCHEMA,
  usageOfColumns,
  type LedgerFigureRow,
} from "./task-ledger-sqlite.ts";
import type { TaskKind, TaskStatus, TerminalStatus } from "./task-row.ts";
import type { TaskTags } from "./task-tags.ts";
import { errorCode, errorMessage, isPlainObject } from "./util.ts";
import { addUsage, zeroUsageSum, type UsageSum } from "./usage.ts";

export { sessionRowToolCalls, sessionRowUsage } from "./task-ledger-usage.ts";
export type { LedgerSessionEntry, LedgerSessionHeader } from "./task-ledger-usage.ts";

/** The environment variable naming the ledger file (specs/task-ledger.md#location). */
export const TASKS_DB_ENV = "PI_DENT_TASKS_DB";
/** The ledger file's name under `~/.pi/pi-dent/` (specs/task-ledger.md#location). */
export const LEDGER_FILE_NAME = "tasks-v1.sqlite";
/** The format version recorded in `user_version` (specs/task-ledger.md#location). */
const LEDGER_VERSION = 1;
/** The busy timeout of specs/task-ledger.md#location: how long one attempt waits inside SQLite. */
export const BUSY_TIMEOUT_MS = 10;
/** The read deadline of specs/task-ledger.md#concurrent-access. */
export const READ_DEADLINE_MS = 2000;
/** The awaited pause between two attempts (specs/task-ledger.md#concurrent-access). */
const BUSY_RETRY_DELAY_MS = 10;
/** The start-time tolerance of an owner of this process's pid (specs/task-ledger.md#sweep). */
const OWNER_START_TOLERANCE_MS = 1000;

/** The ledger path: `PI_DENT_TASKS_DB` when set and non-empty, else `~/.pi/pi-dent/tasks-v1.sqlite` (specs/task-ledger.md#location). */
export const taskLedgerPath: DatabaseLocator = databaseLocator(TASKS_DB_ENV, LEDGER_FILE_NAME);

// specs/task-ledger.md#concurrent-access

type OrderItem = () => Promise<void>;

interface LedgerOrder {
  items: OrderItem[];
  running: boolean;
  /** The process's start time, computed once per process (specs/task-ledger.md#ledger-row, `owner_started`). */
  processStartedMs: number;
}

const ORDER_KEY = Symbol.for("pi-dent.task-ledger.order");

function isLedgerOrder(value: unknown): value is LedgerOrder {
  return (
    isPlainObject(value) &&
    Array.isArray(value.items) &&
    typeof value.running === "boolean" &&
    typeof value.processStartedMs === "number"
  );
}

// Why: every module copy loaded in the process must share one queue, so it lives on globalThis under a Symbol.for key.
function ledgerOrder(): LedgerOrder {
  const existing: unknown = Reflect.get(globalThis, ORDER_KEY);
  if (isLedgerOrder(existing)) return existing;
  const order: LedgerOrder = {
    items: [],
    running: false,
    processStartedMs: Date.now() - Math.round(process.uptime() * 1000),
  };
  Reflect.set(globalThis, ORDER_KEY, order);
  return order;
}

/** The process's start time, as `owner_started` records it (specs/task-ledger.md#ledger-row). */
export function processStartedMs(): number {
  return ledgerOrder().processStartedMs;
}

function pushToOrder(item: OrderItem): void {
  const order = ledgerOrder();
  order.items.push(item);
  if (order.running) return;
  order.running = true;
  // Never on the caller's path: the drain starts in a later turn (specs/task-ledger.md#concurrent-access, no task waits).
  setImmediate(() => void drainOrder(order));
}

async function drainOrder(order: LedgerOrder): Promise<void> {
  try {
    for (let item = order.items.shift(); item !== undefined; item = order.items.shift()) {
      try {
        await item();
      } catch (error) {
        process.emitWarning(`pi-dent: task ledger operation failed: ${errorMessage(error)}`);
      }
    }
  } finally {
    order.running = false;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    // Unreferenced: writes still queued when the process ends are lost (specs/task-ledger.md#session-end).
    setTimeout(resolveDelay, milliseconds).unref();
  });
}

/** The host `notify` API, for the single warning notice of specs/task-ledger.md#failures. */
export type LedgerNotify = (message: string, level: "warning") => void;

export interface TaskLedgerOptions {
  /** Shows the specs/task-ledger.md#failures warning notice. */
  notify: LedgerNotify;
  path?: string | undefined;
  storePath?: string | undefined;
  indexPath?: string | undefined;
  now?: (() => number) | undefined;
  readDeadlineMs?: number | undefined;
}

export type LedgerRead<T> =
  | { status: "ok"; value: T }
  /** The ledger is unusable (specs/task-ledger.md#failures), or became so before the read was applied. */
  | { status: "unavailable"; reason: string }
  /** Abandoned at the read deadline (specs/task-ledger.md#concurrent-access). */
  | { status: "busy" };

/** The columns `register` inserts (specs/task-ledger.md#ledger-row and specs/task-ledger.md#write-rules). */
export interface LedgerTaskInsert {
  sessionId: string;
  taskId: string;
  /** The `row_id` of the parent row (specs/task-ledger.md#parent-row). */
  parentRowId?: string | undefined;
  fleetQuery: boolean;
  kind: TaskKind;
  background: boolean;
  cwd: string;
  agent?: string | undefined;
  label: string;
  model?: string | undefined;
  startedAt: number;
  sessionPath?: string | undefined;
  toolCalls?: number | undefined;
  /** The row's `tags`, one ledger tag row each (specs/task-ledger.md#tag-row). */
  tags?: TaskTags | undefined;
}

/** When a ledger row is inserted (specs/task-ledger.md#write-rules). */
export interface LedgerTaskInsertTime {
  rowId: string;
  at: number;
  ownerStarted: number;
}

/** The new values an `amend`, or a script row's tool log creation, sets (specs/task-ledger.md#write-rules). */
export interface LedgerTaskAmend {
  label: string;
  agent?: string | undefined;
  model?: string | undefined;
  sessionPath?: string | undefined;
}

/** The key specs/task-ledger.md#rebuild finds a rebuilt task row's ledger row by. */
interface LedgerTaskKey {
  sessionId: string;
  taskId: string;
  startedAt: number;
}

/** A task row's ledger row: its `row_id`, or for a rebuilt row the key that finds it (specs/task-ledger.md#ledger-row). */
export type LedgerRowRef = string | LedgerTaskKey;

/** How a `resume` dispatch names the row it continues (specs/task-ledger.md#write-rules). */
export type LedgerResume =
  | { by: "task"; row: LedgerRowRef | undefined }
  | { by: "path"; sessionPath?: string | undefined };

export interface LedgerDispatched {
  cwd: string;
  resume?: LedgerResume | undefined;
}

export interface LedgerTaskSettle {
  status: TerminalStatus;
  settledAt: number;
  resultPath?: string | undefined;
}

/** The task row a rebuild inserted (specs/task-ledger.md#rebuild). */
export interface LedgerRebuiltRow {
  sessionId: string;
  taskId: string;
  startedAt: number;
  status: TaskStatus;
}

/** The ledger session row's values (specs/task-ledger.md#session-row and specs/task-ledger.md#session-row-writes). */
export interface LedgerSessionWrite {
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  usage: UsageSum;
  toolCalls: number;
}

/** Agent figures (specs/task-ledger.md#derived-figures). */
export interface LedgerAgentFigures {
  count: number;
  usage: UsageSum;
}

/** The figures of one ledger row (specs/task-ledger.md#derived-figures). */
export interface LedgerRowFigures {
  rowId: string;
  kind: TaskKind;
  status: TaskStatus;
  own: UsageSum;
  toolCalls: number | undefined;
  total: UsageSum;
  descendants: number;
  wallMs: number;
  descendantMs: number;
  agents: LedgerAgentFigures;
}

/** The figures of a ledger session ID whose ledger session row exists (specs/task-ledger.md#derived-figures). */
export interface LedgerSessionFigures {
  own: UsageSum;
  agents: LedgerAgentFigures;
  total: UsageSum;
}

/**
 * Open the ledger for one extension instance (specs/task-ledger.md#location). Returns at once; the opening is the
 * instance's first operation in the process's ledger order.
 */
export function openTaskLedger(options: TaskLedgerOptions): TaskLedger {
  return new TaskLedger(options);
}

type Attempt<T> = { ok: true; value: T } | { ok: false };

export class TaskLedger {
  readonly path: string;
  private readonly storePath: string;
  private readonly indexPath: string;
  private readonly notify: LedgerNotify;
  private readonly now: () => number;
  private readonly readDeadlineMs: number;
  private db: DatabaseSync | undefined;
  private reason: string | undefined;
  private noticeShown = false;
  private closing = false;
  private queued = 0;
  private readonly drops = new Set<() => void>();

  constructor(options: TaskLedgerOptions) {
    this.path = options.path ?? taskLedgerPath();
    this.storePath = options.storePath ?? sessionStorePath();
    this.indexPath = options.indexPath ?? searchIndexPath();
    this.notify = options.notify;
    this.now = options.now ?? Date.now;
    this.readDeadlineMs = options.readDeadlineMs ?? READ_DEADLINE_MS;
    this.enqueue(() => this.open(), noop);
  }

  /** The unusable reason (specs/task-ledger.md#failures), or undefined while the ledger is usable. */
  unusableReason(): string | undefined {
    return this.reason;
  }

  flushed(): Promise<void> {
    return new Promise((resolveFlush) => {
      const done = (): void => resolveFlush();
      if (!this.enqueue(async () => done(), done)) done();
    });
  }

  // specs/task-ledger.md#concurrent-access
  close(): void {
    this.closing = true;
    if (this.queued === 0) this.closeConnection();
  }

  // -- Writes (specs/task-ledger.md#write-rules, specs/task-ledger.md#session-row-writes, specs/task-ledger.md#rebuild) ---------------------------------------

  insertTask(row: LedgerTaskInsert): string | undefined {
    if (this.reason !== undefined) return;
    const rowId = randomUUID();
    const at = this.now();
    const ownerStarted = processStartedMs();
    this.write((db) => insertLedgerTaskRow(db, row, { rowId, at, ownerStarted }));
    return rowId;
  }

  amendTask(rowId: string, values: LedgerTaskAmend): void {
    const at = this.now();
    this.write((db) => {
      db.prepare(
        "UPDATE tasks SET label = ?, agent = ?, model = ?, session_path = ?, updated_at = ? WHERE row_id = ?",
      ).run(
        values.label,
        values.agent ?? null,
        values.model ?? null,
        values.sessionPath ?? null,
        at,
        rowId,
      );
    });
  }

  /** The task's pre-start checks passed (specs/task-ledger.md#ledger-row). */
  markDispatched(rowId: string, values: LedgerDispatched): void {
    const at = this.now();
    const resume = values.resume;
    this.write((db) => {
      db.prepare("UPDATE tasks SET dispatched = 1, cwd = ?, updated_at = ? WHERE row_id = ?").run(
        values.cwd,
        at,
        rowId,
      );
      if (resume === undefined) return;
      if (resume.by === "task") {
        const resumed = resume.row === undefined ? undefined : resolveRef(db, resume.row);
        db.prepare("UPDATE tasks SET resumes_id = ? WHERE row_id = ?").run(resumed ?? null, rowId);
        return;
      }
      db.prepare(
        `UPDATE tasks SET resumes_id = (
           SELECT other.row_id FROM tasks AS other
           WHERE other.session_path = COALESCE(?, tasks.session_path)
             AND other.row_id <> tasks.row_id
           ORDER BY other.started_at DESC, other.row_id DESC LIMIT 1)
         WHERE row_id = ?`,
      ).run(resume.sessionPath ?? null, rowId);
    });
  }

  setTaskUsage(rowId: string, usage: UsageSum, toolCalls?: number): void {
    const at = this.now();
    const sum = { ...usage };
    this.write((db) => {
      db.prepare(
        `UPDATE tasks SET input = ?, output = ?, cache_read = ?, cache_write = ?, cost = ?, turns = ?,
           tool_calls = COALESCE(?, tool_calls), updated_at = ? WHERE row_id = ?`,
      ).run(
        sum.input,
        sum.output,
        sum.cacheRead,
        sum.cacheWrite,
        sum.cost,
        sum.turns,
        toolCalls ?? null,
        at,
        rowId,
      );
    });
  }

  setTaskToolCalls(rowId: string, toolCalls: number): void {
    const at = this.now();
    this.write((db) => {
      db.prepare("UPDATE tasks SET tool_calls = ?, updated_at = ? WHERE row_id = ?").run(
        toolCalls,
        at,
        rowId,
      );
    });
  }

  settleTask(rowId: string, values: LedgerTaskSettle): void {
    const at = this.now();
    this.write((db) => {
      db.prepare(
        `UPDATE tasks SET status = ?, settled_at = ?, result_path = ?, updated_at = ?
         WHERE row_id = ? AND status = 'running'`,
      ).run(values.status, values.settledAt, values.resultPath ?? null, at, rowId);
    });
  }

  /** A rebuild inserted this row (specs/task-ledger.md#rebuild): an `interrupted` one makes its ledger row `interrupted`. */
  rebuildTask(row: LedgerRebuiltRow): void {
    if (row.status !== "interrupted") return;
    const at = this.now();
    this.write((db) => {
      db.prepare(
        `UPDATE tasks SET status = 'interrupted', settled_at = COALESCE(settled_at, updated_at),
           updated_at = ?
         WHERE session_id = ? AND task_id = ? AND started_at = ? AND status IN ('running', 'cancelled')`,
      ).run(at, row.sessionId, row.taskId, row.startedAt);
    });
  }

  /** Insert or update the main session's ledger session row (specs/task-ledger.md#session-row-writes). */
  writeSession(values: LedgerSessionWrite): void {
    const at = this.now();
    const usage = { ...values.usage };
    const toolCalls = values.toolCalls;
    this.write((db) => {
      db.prepare(
        `INSERT INTO sessions (session_id, session_file, cwd, started_at, updated_at,
           input, output, cache_read, cache_write, cost, turns, tool_calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET session_file = excluded.session_file,
           cwd = excluded.cwd, updated_at = excluded.updated_at, input = excluded.input,
           output = excluded.output, cache_read = excluded.cache_read,
           cache_write = excluded.cache_write, cost = excluded.cost, turns = excluded.turns,
           tool_calls = excluded.tool_calls`,
      ).run(
        values.sessionId,
        values.sessionFile,
        values.cwd,
        at,
        at,
        usage.input,
        usage.output,
        usage.cacheRead,
        usage.cacheWrite,
        usage.cost,
        usage.turns,
        toolCalls,
      );
    });
  }

  // -- Reads (specs/task-ledger.md#derived-figures) -----------------------------------------------------

  readAgentFigures(sessionId: string): Promise<LedgerRead<LedgerAgentFigures>> {
    return this.read((db) => agentFiguresOf(sessionRows(db, sessionId)), false);
  }

  readSessionFigures(sessionId: string): Promise<LedgerRead<LedgerSessionFigures | undefined>> {
    return this.read((db): LedgerSessionFigures | undefined => {
      const session = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
      if (session === undefined) return;
      if (!isPlainObject(session)) throw new Error("task ledger session row is not an object");
      const own = usageOfColumns(session);
      const rows = sessionRows(db, sessionId);
      let total = own;
      for (const row of rows) total = addUsage(total, row.own);
      return { own, agents: agentFiguresOf(rows), total };
    }, true);
  }

  readRowFigures(
    refs: readonly LedgerRowRef[],
  ): Promise<LedgerRead<Map<LedgerRowRef, LedgerRowFigures>>> {
    const given = [...refs];
    return this.read((db) => {
      const at = this.now();
      const byId = db.prepare(`SELECT ${FIGURE_COLUMNS} FROM tasks WHERE row_id = ?`);
      const below = db.prepare(
        `WITH RECURSIVE below (row_id) AS (
           SELECT row_id FROM tasks WHERE parent_id = ?
           UNION SELECT tasks.row_id FROM tasks JOIN below ON tasks.parent_id = below.row_id)
         SELECT ${FIGURE_COLUMNS} FROM tasks WHERE row_id IN (SELECT row_id FROM below) AND row_id <> ?`,
      );
      const figures = new Map<LedgerRowRef, LedgerRowFigures>();
      for (const ref of given) {
        const id = resolveRef(db, ref);
        if (id === undefined) continue;
        const found = byId.get(id);
        if (found === undefined) continue;
        const row = figureRowOf(found);
        const descendants = below.all(id, id).map(figureRowOf);
        let total = row.own;
        let descendantMs = 0;
        for (const one of descendants) {
          total = addUsage(total, one.own);
          descendantMs += wallMs(one, at);
        }
        figures.set(ref, {
          rowId: id,
          kind: row.kind,
          status: row.status,
          own: row.own,
          toolCalls: row.toolCalls,
          total,
          descendants: descendants.length,
          wallMs: wallMs(row, at),
          descendantMs,
          agents: {
            count: descendants.filter(isDispatchedAgent).length,
            usage: descendants.reduce((sum, one) => addUsage(sum, one.own), zeroUsageSum()),
          },
        });
      }
      return figures;
    }, true);
  }

  // -- Opening (specs/task-ledger.md#location) and the sweep (specs/task-ledger.md#sweep) -----------------------

  private async open(): Promise<void> {
    if (sameFile(this.path, this.storePath, LEDGER_PATH_IDENTITY)) {
      this.fail("the task ledger file is the local session store file");
      return;
    }
    if (sameFile(this.path, this.indexPath, LEDGER_PATH_IDENTITY)) {
      this.fail("the task ledger file is the session index file");
      return;
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true });
    } catch (error) {
      this.fail(errorMessage(error));
      return;
    }
    if (existsSync(this.path) && !(await this.probe())) return;
    if (this.connection() === undefined) return;
    const version = await this.transact("write", (db) => {
      const found = userVersion(db);
      if (found !== 0 || tableCount(db) !== 0) return found;
      db.exec(LEDGER_SCHEMA);
      db.exec(`PRAGMA user_version = ${LEDGER_VERSION};`);
      return LEDGER_VERSION;
    });
    if (!version.ok) return;
    if (version.value !== LEDGER_VERSION) {
      this.fail(`unsupported task ledger version ${version.value}`);
      return;
    }
    // specs/task-ledger.md#location
    if (!(await this.createTaskTags())) return;
    if (!(await this.retryBusy((db) => db.exec("PRAGMA journal_mode = WAL;")))) return;
    await this.sweep();
  }

  /** Create the `task_tags` table and its index when the database has none (specs/task-ledger.md#location). */
  private async createTaskTags(): Promise<boolean> {
    const created = await this.transact("write", (db) => {
      if (hasTaskTags(db)) return;
      db.exec(TASK_TAGS_SCHEMA);
    });
    return created.ok;
  }

  /**
   * Read the version of an existing file on a read-only connection, so a file of another version
   * or a corrupt one is left unchanged (specs/task-ledger.md#failures). False when the ledger became unusable.
   */
  private async probe(): Promise<boolean> {
    for (;;) {
      const outcome = withReadOnlyDatabase(this.path, BUSY_TIMEOUT_MS, (db) => {
        // Why: another process's schema creation can commit between two bare reads; one snapshot avoids that.
        db.exec("BEGIN");
        const version = userVersion(db);
        return version !== LEDGER_VERSION && (version !== 0 || tableCount(db) !== 0)
          ? version
          : null;
      });
      if (outcome.kind === "read") {
        if (outcome.value === null) return true;
        this.fail(`unsupported task ledger version ${outcome.value}`);
        return false;
      }
      if (outcome.kind === "corrupt") {
        this.fail(failureReason(outcome.error));
        return false;
      }
      // Why: a file the probe cannot read is reported by the read-write opening that follows.
      if (outcome.kind === "unreadable") return true;
      await delay(BUSY_RETRY_DELAY_MS);
    }
  }

  private async sweep(): Promise<void> {
    const self = { pid: process.pid, started: processStartedMs() };
    await this.transact("write", (db) => {
      const at = this.now();
      // A ledger tag row goes only with its ledger row (specs/task-ledger.md#tag-row, specs/task-ledger.md#sweep).
      deleteOrphanTaskTags(db);
      const owners = db
        .prepare("SELECT DISTINCT owner_pid, owner_started FROM tasks WHERE status = 'running'")
        .all();
      const settle = db.prepare(
        `UPDATE tasks SET status = 'interrupted', settled_at = updated_at, updated_at = ?
         WHERE status = 'running' AND owner_pid = ? AND owner_started = ?`,
      );
      for (const owner of owners) {
        if (!isPlainObject(owner)) continue;
        const pid = numberOf(owner.owner_pid);
        const started = numberOf(owner.owner_started);
        if (pid === undefined || started === undefined) continue;
        if (ownerIsGone(pid, started, self)) settle.run(at, pid, started);
      }
    });
  }

  private enqueue(step: () => Promise<void>, drop: () => void): boolean {
    if (this.reason !== undefined) return false;
    this.queued += 1;
    this.drops.add(drop);
    pushToOrder(async () => {
      try {
        if (this.reason === undefined) await step();
      } catch (error) {
        this.fail(failureReason(error));
      } finally {
        this.drops.delete(drop);
        this.queued -= 1;
        if (this.closing && this.queued === 0) this.closeConnection();
      }
    });
    return true;
  }

  private write(body: (db: DatabaseSync) => void): void {
    this.enqueue(async () => {
      await this.transact("write", body);
    }, noop);
  }

  private read<T>(body: (db: DatabaseSync) => T, deadline: boolean): Promise<LedgerRead<T>> {
    const unavailable = (): LedgerRead<T> => ({
      status: "unavailable",
      reason: this.reason ?? "the task ledger is unusable",
    });
    if (this.reason !== undefined) return Promise.resolve(unavailable());
    return new Promise((resolveRead) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (outcome: LedgerRead<T>): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        resolveRead(outcome);
      };
      const drop = (): void => finish(unavailable());
      if (deadline) timer = setTimeout(() => finish({ status: "busy" }), this.readDeadlineMs);
      const queued = this.enqueue(async () => {
        if (done) return;
        const outcome = await this.transact("read", body, () => done);
        if (outcome.ok) finish({ status: "ok", value: outcome.value });
        else drop();
      }, drop);
      if (!queued) drop();
    });
  }

  /**
   * One transaction, attempted again while the file is busy (specs/task-ledger.md#concurrent-access). Any other failure makes
   * the ledger unusable after the transaction is rolled back (specs/task-ledger.md#failures).
   */
  private async transact<T>(
    mode: "write" | "read",
    body: (db: DatabaseSync) => T,
    abandoned: () => boolean = () => false,
  ): Promise<Attempt<T>> {
    for (;;) {
      if (this.reason !== undefined || abandoned()) return { ok: false };
      const db = this.connection();
      if (db === undefined) return { ok: false };
      try {
        db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
        const value = body(db);
        db.exec("COMMIT");
        return { ok: true, value };
      } catch (error) {
        try {
          rollbackQuietly(db);
        } catch (rollbackError) {
          this.fail(failureReason(rollbackError));
          return { ok: false };
        }
        if (!isBusyError(error)) {
          this.fail(failureReason(error));
          return { ok: false };
        }
      }
      await delay(BUSY_RETRY_DELAY_MS);
    }
  }

  private async retryBusy(statement: (db: DatabaseSync) => void): Promise<boolean> {
    for (;;) {
      const db = this.connection();
      if (db === undefined) return false;
      try {
        statement(db);
        return true;
      } catch (error) {
        if (!isBusyError(error)) {
          this.fail(failureReason(error));
          return false;
        }
      }
      await delay(BUSY_RETRY_DELAY_MS);
    }
  }

  private connection(): DatabaseSync | undefined {
    if (this.reason !== undefined) return;
    if (this.db !== undefined) return this.db;
    try {
      this.db = new DatabaseSync(this.path, { timeout: BUSY_TIMEOUT_MS });
      return this.db;
    } catch (error) {
      this.fail(failureReason(error));
      return;
    }
  }

  private closeConnection(): void {
    const db = this.db;
    this.db = undefined;
    if (db !== undefined && db.isOpen) db.close();
  }

  /** Make the ledger unusable for this instance (specs/task-ledger.md#failures). */
  private fail(reason: string): void {
    if (this.reason !== undefined) return;
    this.reason = reason;
    try {
      this.closeConnection();
    } catch (error) {
      process.emitWarning(`pi-dent: task ledger close failed: ${errorMessage(error)}`);
    }
    const drops = [...this.drops];
    this.drops.clear();
    for (const drop of drops) drop();
    if (this.noticeShown) return;
    this.noticeShown = true;
    try {
      this.notify(`pi-dent: task ledger unavailable: ${reason}`, "warning");
    } catch (error) {
      process.emitWarning(`pi-dent: task ledger notice failed: ${errorMessage(error)}`);
    }
  }
}

function noop(): void {}

/** The owner of a ledger row is gone (specs/task-ledger.md#sweep). */
function ownerIsGone(
  pid: number,
  started: number,
  self: { pid: number; started: number },
): boolean {
  if (pid === self.pid) return Math.abs(started - self.started) > OWNER_START_TOLERANCE_MS;
  return !processExists(pid);
}

/** A permission-denied probe counts as existing (specs/task-ledger.md#sweep). */
function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/**
 * How the ledger compares the two paths of specs/task-ledger.md#location, step 1: a stat that fails is the open's
 * to report, and a path that does not exist resolves as far as symbolic links let it.
 */
export const LEDGER_PATH_IDENTITY: PathIdentity = {
  stat: (path) => statSync(path, { throwIfNoEntry: false }),
  resolveMissing: resolvedPath,
};

/** The `row_id` a ref names; for a key, the first match in `row_id` order (specs/task-ledger.md#rebuild). */
function resolveRef(db: DatabaseSync, ref: LedgerRowRef): string | undefined {
  if (typeof ref === "string") return ref;
  const found = db
    .prepare(
      `SELECT row_id FROM tasks WHERE session_id = ? AND task_id = ? AND started_at = ?
       ORDER BY row_id LIMIT 1`,
    )
    .get(ref.sessionId, ref.taskId, ref.startedAt);
  return isPlainObject(found) && typeof found.row_id === "string" ? found.row_id : undefined;
}

function sessionRows(db: DatabaseSync, sessionId: string): LedgerFigureRow[] {
  return db
    .prepare(`SELECT ${FIGURE_COLUMNS} FROM tasks WHERE session_id = ?`)
    .all(sessionId)
    .map(figureRowOf);
}

/**
 * Count of dispatched `agent` rows and the usage sum of the `agent` and `extension` rows given
 * (specs/task-ledger.md#derived-figures).
 */
function agentFiguresOf(rows: readonly LedgerFigureRow[]): LedgerAgentFigures {
  let usage = zeroUsageSum();
  let count = 0;
  for (const row of rows) {
    if (row.kind !== "agent" && row.kind !== "extension") continue;
    usage = addUsage(usage, row.own);
    if (row.kind === "agent" && row.dispatched) count += 1;
  }
  return { count, usage };
}

function isDispatchedAgent(row: LedgerFigureRow): boolean {
  return row.kind === "agent" && row.dispatched;
}

/** The wall time (specs/task-ledger.md#derived-figures). */
function wallMs(row: LedgerFigureRow, at: number): number {
  const end = row.settledAt ?? (row.status === "running" ? at : row.startedAt);
  return Math.max(0, end - row.startedAt);
}
