/**
 * specs/session-index.md#schema, specs/session-index.md#catch-up,
 * specs/session-index.md#concurrent-access, specs/session-index.md#failures,
 * specs/session-index.md#index-prune
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { sameFile, type PathIdentity } from "./fs-probe.ts";
import {
  compareParts,
  consumedBytes,
  currentLineage,
  entryItems,
  readAt,
  readSessionBytes,
  readSessionHeaderFile,
  readSessionLineAt,
  realPath,
  type SessionEntry,
  type TranscriptEntryRef,
  type TranscriptItem,
} from "./session-transcript.ts";
import {
  databaseLocator,
  isBusyError,
  isCorruptError,
  numberOf,
  singleNumber,
  stringOf,
  tableCount,
  userVersion,
  withReadOnlyDatabase,
  type DatabaseLocator,
} from "./sqlite.ts";
import { errorMessage, isPlainObject } from "./util.ts";

// specs/session-index.md#location

/** specs/session-index.md#location */
export const SEARCH_DB_ENV = "PI_DENT_SEARCH_DB";

/** specs/session-store.md#location */
const STORE_DB_ENV = "PI_DENT_FLEET_DB";

/** specs/session-index.md#location */
export const INDEX_FILE_NAME = "search-v3.sqlite";

/** specs/session-store.md#location */
const STORE_FILE_NAME = "fleet-v2.sqlite";

/** specs/session-index.md#location */
export const FORMAT_VERSION = 3;

/** specs/session-index.md#location */
const BUSY_TIMEOUT_MS = 1000;

/** specs/session-index.md#concurrent-access */
const BUSY_ATTEMPT_MS = 20;

/** specs/session-index.md#concurrent-access */
const BUSY_RETRY_DELAY_MS = 20;

/** specs/session-index.md#catch-up */
const TRANSACTION_BYTE_LIMIT = 8388608;

/** specs/session-index.md#index-prune */
const PRUNE_FILES_PER_TRANSACTION = 100;

/** specs/session-index.md#catch-up */
const READ_CHUNK_BYTES = 1048576;

/**
 * The most items of the searched files for which the trigram narrowing probes the
 * full-text index item by item instead of scanning its trigram lists once
 * (specs/search-tool.md#evaluation): probing costs about 15 µs per
 * searched item and does not grow with the index, while a list scan grows with it.
 */
const TRIGRAM_PROBE_LIMIT = 2000;

/** specs/search-tool.md#evaluation */
const PROBE_CHUNK = 20000;

/** specs/search-tool.md#step-limits */
export const PROBE_BY_ID_ROWS = 1000;

/** specs/session-index.md#schema */
const SCHEMA = `
CREATE TABLE files (
  file_id            INTEGER PRIMARY KEY,
  path               TEXT    NOT NULL UNIQUE,
  session_id         TEXT    NOT NULL,
  started            INTEGER NOT NULL,
  consumed           INTEGER NOT NULL,
  lines              INTEGER NOT NULL,
  last_time          INTEGER NOT NULL,
  mtime              INTEGER NOT NULL,
  tail_offset        INTEGER NOT NULL,
  tail_hash          TEXT    NOT NULL,
  session_name       TEXT,
  first_user_message TEXT
);
CREATE TABLE entries (
  file_id   INTEGER NOT NULL,
  line      INTEGER NOT NULL,
  offset    INTEGER NOT NULL,
  bytes     INTEGER NOT NULL,
  entry_id  TEXT    NOT NULL,
  parent_id TEXT,
  time      INTEGER NOT NULL,
  lineage   INTEGER NOT NULL,
  PRIMARY KEY (file_id, line),
  UNIQUE (file_id, entry_id)
) WITHOUT ROWID;
CREATE TABLE items (
  item_id  INTEGER PRIMARY KEY,
  file_id  INTEGER NOT NULL,
  line     INTEGER NOT NULL,
  part     TEXT    NOT NULL,
  kind     TEXT    NOT NULL,
  tool     TEXT,
  is_error INTEGER NOT NULL,
  call_id  TEXT,
  time     INTEGER NOT NULL,
  UNIQUE (file_id, line, part)
);
CREATE INDEX items_time ON items (time);
CREATE INDEX items_call ON items (file_id, call_id) WHERE call_id IS NOT NULL;
CREATE VIRTUAL TABLE item_text USING fts5 (
  text, content = '', contentless_delete = 1, detail = none, tokenize = 'trigram'
);
`;

/** specs/session-index.md#schema */
const USER_LINE_CODE_POINTS = 80;

/** specs/session-index.md#location */
export const searchIndexPath: DatabaseLocator = databaseLocator(SEARCH_DB_ENV, INDEX_FILE_NAME);

/**
 * specs/session-index.md#location, specs/session-store.md#location.
 * Why: the store's module owns this resolution; it is repeated here because
 * specs/session-index.md#location makes the index responsible for not being the store's file.
 */
export const sessionStorePath: DatabaseLocator = databaseLocator(STORE_DB_ENV, STORE_FILE_NAME);

/** specs/session-index.md#index-prune */
type OpenMode = "index" | "prune";

/** specs/session-index.md#location */
export interface SessionIndexOptions {
  /** specs/session-index.md#location */
  path?: string | undefined;
  /** specs/session-index.md#location */
  busyTimeoutMs?: number | undefined;
  /** specs/session-index.md#index-prune */
  mode?: OpenMode | undefined;
  /** specs/session-index.md#location */
  storePath?: string | undefined;
  /** specs/search-tool.md#test-seam */
  probeByIdRows?: number | undefined;
}

/** specs/session-index.md#failures */
export type SessionIndexOpen = { ok: true; index: SessionIndex } | { ok: false; reason: string };

/** specs/session-index.md#schema */
export interface IndexFileRow {
  fileId: number;
  path: string;
  sessionId: string;
  started: number;
  consumed: number;
  lines: number;
  lastTime: number;
  mtime: number;
  tailOffset: number;
  tailHash: string;
  sessionName: string | null;
  firstUserMessage: string | null;
}

/** specs/session-index.md#session-titles */
export interface SessionTitle {
  sessionName: string | null;
  firstUserMessage: string | null;
  /** specs/session-index.md#session-titles */
  complete: boolean;
}

/** specs/session-index.md#schema */
export interface IndexItemRow {
  itemId: number;
  fileId: number;
  path: string;
  line: number;
  part: string;
  /** specs/session-transcript.md#transcript-items */
  kind: string;
  /** specs/session-index.md#schema */
  tool: string | null;
  isError: boolean;
  callId: string | null;
  time: number;
  entryId: string;
  offset: number;
  bytes: number;
  lineage: boolean;
  /** specs/session-index.md#catch-up */
  consumed: number;
  /** specs/session-index.md#catch-up */
  tailHash: string;
}

/** specs/session-index.md#catch-up */
type CatchUpStatus = "complete" | "incomplete" | "failed-write" | "unusable" | "not-session";

/** specs/session-index.md#catch-up, specs/session-index.md#failures */
export interface CatchUpOutcome {
  status: CatchUpStatus;
  reason: string | undefined;
  bytesRead: number;
  transactions: number;
}

/** specs/session-index.md#catch-up, specs/session-index.md#concurrent-access */
export interface CatchUpOptions {
  deadline?: number | undefined;
  now?: (() => number) | undefined;
  aborted?: (() => boolean) | undefined;
}

/** specs/search-tool.md#candidates */
export interface ItemFilter {
  entryId?: string | undefined;
  part?: string | undefined;
  kinds?: readonly string[] | undefined;
  tool?: string | undefined;
  isError?: boolean | undefined;
  since?: number | undefined;
  until?: number | undefined;
  lineage?: boolean | undefined;
  limit?: number | undefined;
}

/** specs/session-index.md#failures */
export type ReadOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/** specs/session-index.md#failures */
export type SnapshotOutcome<T> = ReadOutcome<T>;

/** specs/session-transcript.md#transcript-items */
export type ToolPairKind = "tool_call" | "tool_result";

/** specs/session-index.md#concurrent-access */
export interface IndexView {
  files(): ReadOutcome<IndexFileRow[]>;
  fileFor(path: string): ReadOutcome<IndexFileRow | undefined>;
  /** specs/session-transcript.md#transcript-order */
  listItems(fileId: number, filter?: ItemFilter): ReadOutcome<IndexItemRow[]>;
  findItem(
    fileId: number,
    entryId: string,
    part?: string | undefined,
  ): ReadOutcome<IndexItemRow | undefined>;
  /** specs/session-transcript.md#transcript-items */
  pairedItem(
    fileId: number,
    callId: string,
    kind: ToolPairKind,
  ): ReadOutcome<IndexItemRow | undefined>;
  /** specs/search-tool.md#evaluation */
  matchingItemIds(
    trigrams: readonly string[],
    fileIds?: readonly number[] | undefined,
  ): ReadOutcome<ReadonlySet<number> | undefined>;
}

/** specs/session-index.md#catch-up */
export type ItemRead = { status: "item"; item: TranscriptItem } | { status: "stale" };

/** specs/search-tool.md#evaluation */
export interface CandidateFilter {
  newest: boolean;
  bound: number;
  exactBound?: boolean | undefined;
  /** specs/search-tool.md#abort */
  withinTime?: number | undefined;
  kinds?: readonly string[] | undefined;
  tool?: string | undefined;
  isError?: boolean | undefined;
  since?: number | undefined;
  until?: number | undefined;
  limit: number;
  trigrams?: readonly string[] | undefined;
  narrowFirst?: number | undefined;
  itemIds?: readonly number[] | undefined;
  fileIds?: readonly number[] | undefined;
  /** specs/search-tool.md#abort */
  fileIdsFilterOnly?: boolean | undefined;
  lineBelow?: number | undefined;
  lineAbove?: number | undefined;
  /** specs/search-tool.md#step-limits */
  itemBeyond?: number | undefined;
  /** specs/search-tool.md#step-limits; the items of one line are inserted in file order, so their `item_id`s ascend in it. */
  lineOrder?: "asc" | "desc" | undefined;
}

/** specs/search-tool.md#coverage, specs/session-index.md#concurrent-access */
export interface CandidatePage {
  rows: IndexItemRow[];
  files: IndexFileRow[];
  matched: ReadonlySet<number> | undefined;
  overflow: boolean;
}

/** specs/session-index.md#catch-up */
export type ResetOutcome =
  | { status: "reset" }
  | { status: "unchanged" }
  | { status: "stopped" }
  | { status: "failed-write"; reason: string }
  | { status: "unusable"; reason: string };

/** specs/search-tool.md#coverage */
interface ContinuationOutcome {
  status: "complete" | "stopped" | "failed-write" | "unusable";
  reason: string | undefined;
}

/** specs/search-tool.md#coverage */
export interface CatchUpContinuation {
  readonly done: Promise<ContinuationOutcome>;
  stop(): void;
}

/** specs/session-index.md#index-prune */
export interface PruneOutcome {
  files: number;
  transactions: number;
}

// specs/session-index.md#location, specs/session-index.md#failures

/** specs/session-index.md#location, specs/session-index.md#failures */
export function openSessionIndex(options: SessionIndexOptions = {}): SessionIndexOpen {
  const index = new SessionIndex(options);
  const reason = index.start();
  return reason === undefined ? { ok: true, index } : { ok: false, reason };
}

/** specs/session-index.md#catch-up */
interface FileStamp {
  size: number;
  mtime: number;
}

type TryOpen =
  | { kind: "open"; db: DatabaseSync }
  | { kind: "corrupt"; message: string }
  | { kind: "unusable"; reason: string };

/** specs/session-index.md#concurrent-access, specs/session-index.md#failures */
type TransactionOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "stopped" }
  | { kind: "failed-write"; reason: string }
  | { kind: "unusable"; reason: string };

/** specs/session-index.md#catch-up */
type StepOutcome =
  | { kind: "complete"; bytesRead: number }
  | { kind: "progress"; bytesRead: number; advanced: number }
  | { kind: "not-session"; bytesRead: number }
  | { kind: "stopped" }
  | { kind: "failed-write"; reason: string }
  | { kind: "unusable"; reason: string };

interface NewFileRow {
  path: string;
  sessionId: string;
  started: number;
  consumed: number;
  lines: number;
  lastTime: number;
  mtime: number;
  tailOffset: number;
  tailHash: string;
}

/** specs/session-index.md#catch-up */
interface RegionRead {
  bytes: Buffer;
  consumed: number;
  cutAtLineFeed: boolean;
}

/** specs/session-index.md#catch-up */
interface LineageRow {
  parentId: string | null;
  lineage: boolean;
}

/** specs/session-index.md#failures */
export class SessionIndex implements IndexView {
  /** specs/session-index.md#location */
  readonly path: string;
  /** specs/session-index.md#location */
  readonly busyTimeoutMs: number;
  private readonly mode: OpenMode;
  private readonly storePath: string;
  private readonly probeByIdRows: number;
  private db: DatabaseSync | undefined;
  private device = -1;
  private inode = -1;
  private recovered = false;
  private unusable: string | undefined;
  private failedWrite: string | undefined;
  private readDepth = 0;
  private openings = 0;

  constructor(options: SessionIndexOptions = {}) {
    this.path = options.path ?? searchIndexPath();
    this.busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
    this.mode = options.mode ?? "index";
    this.storePath = options.storePath ?? sessionStorePath();
    this.probeByIdRows = options.probeByIdRows ?? PROBE_BY_ID_ROWS;
  }

  /** specs/session-index.md#location; a caller compares `generation` only after this, so a replaced file is seen first. */
  refreshNow(): boolean {
    return this.refresh() === undefined;
  }

  /** specs/session-index.md#failures */
  get generation(): number {
    return this.openings;
  }

  /** specs/session-index.md#failures */
  unusableReason(): string | undefined {
    return this.unusable;
  }

  /** specs/session-index.md#concurrent-access, specs/session-index.md#failures */
  failedWriteReason(): string | undefined {
    return this.failedWrite;
  }

  /** specs/session-index.md#concurrent-access */
  close(): void {
    this.closeDatabase();
  }

  // specs/session-index.md#location

  start(): string | undefined {
    return this.openDatabase();
  }

  private openDatabase(): string | undefined {
    // specs/session-index.md#failures
    if (sameFile(this.path, this.storePath, INDEX_PATH_IDENTITY)) {
      return this.markUnusable("the index file is the session store file");
    }
    if (this.mode === "index") {
      try {
        mkdirSync(dirname(this.path), { recursive: true });
      } catch (error) {
        return this.markUnusable(errorMessage(error));
      }
    }
    for (;;) {
      const attempt = this.tryOpen();
      if (attempt.kind === "open") {
        this.attach(attempt.db);
        return;
      }
      if (attempt.kind === "unusable") return this.markUnusable(attempt.reason);
      if (this.mode === "prune" || this.recovered) {
        return this.markUnusable(`index file is corrupt: ${attempt.message}`);
      }
      this.recovered = true;
      this.deleteIndexFiles();
    }
  }

  /** specs/session-index.md#failures, specs/session-index.md#schema, specs/session-index.md#location */
  private tryOpen(): TryOpen {
    const exists = statFile(this.path) !== undefined;
    if (!exists) {
      // specs/session-index.md#index-prune
      if (this.mode === "prune") return { kind: "unusable", reason: "the index file is absent" };
      return this.createIndex();
    }
    const probe = this.probe();
    if (probe.kind !== "version") {
      // Why: a read-only connection cannot read it, so let the read-write open report its own failure.
      return probe.kind === "corrupt" ? probe : this.openExisting();
    }
    if (probe.version === FORMAT_VERSION) return this.openExisting();
    if (probe.version === 0 && probe.tables === 0) {
      if (this.mode === "prune") return { kind: "unusable", reason: "the index has no schema" };
      return this.createIndex();
    }
    return { kind: "unusable", reason: `unsupported index version ${probe.version}` };
  }

  /** specs/session-index.md#failures */
  private probe():
    | { kind: "version"; version: number; tables: number }
    | { kind: "corrupt"; message: string }
    | { kind: "unreadable" } {
    const outcome = withReadOnlyDatabase(this.path, undefined, (db) => {
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      return { version: userVersion(db), tables: tableCount(db) };
    });
    if (outcome.kind === "read") return { kind: "version", ...outcome.value };
    if (outcome.kind === "corrupt")
      return { kind: "corrupt", message: errorMessage(outcome.error) };
    // Why: a busy file and one this probe cannot read are both for the read-write opening that follows.
    return { kind: "unreadable" };
  }

  /** specs/session-index.md#location */
  private openExisting(): TryOpen {
    return this.openHandle((db) => {
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      const version = userVersion(db);
      if (version !== FORMAT_VERSION) {
        db.close();
        return { kind: "unusable", reason: `unsupported index version ${version}` };
      }
      if (this.mode === "index") db.exec("PRAGMA journal_mode = WAL;");
      return { kind: "open", db };
    });
  }

  private openHandle(use: (db: DatabaseSync) => TryOpen): TryOpen {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(this.path);
    } catch (error) {
      return openFailure(error);
    }
    try {
      return use(db);
    } catch (error) {
      return abandonOpen(db, error);
    }
  }

  /** specs/session-index.md#schema, specs/session-index.md#location */
  private createIndex(): TryOpen {
    return this.openHandle((db) => {
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      db.exec("BEGIN IMMEDIATE");
      const version = userVersion(db);
      const tables = tableCount(db);
      if (version !== 0 || tables !== 0) {
        db.exec(version === FORMAT_VERSION ? "COMMIT" : "ROLLBACK");
        if (version === FORMAT_VERSION) {
          if (this.mode === "index") db.exec("PRAGMA journal_mode = WAL;");
          return { kind: "open", db };
        }
        db.close();
        return { kind: "unusable", reason: `unsupported index version ${version}` };
      }
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${FORMAT_VERSION};`);
      db.exec("COMMIT");
      db.exec("PRAGMA journal_mode = WAL;");
      return { kind: "open", db };
    });
  }

  private attach(db: DatabaseSync): void {
    this.db = db;
    this.openings += 1;
    const stat = statFile(this.path);
    this.device = stat === undefined ? -1 : stat.dev;
    this.inode = stat === undefined ? -1 : stat.ino;
  }

  private closeDatabase(): void {
    const db = this.db;
    this.db = undefined;
    if (db === undefined) return;
    try {
      db.close();
      // ast-grep-ignore: no-empty-catch -- handle already unusable
    } catch {
      // Why: a handle that cannot be closed is already unusable.
    }
  }

  private markUnusable(reason: string): string {
    if (this.unusable === undefined) this.unusable = reason;
    this.closeDatabase();
    return this.unusable;
  }

  private failWrite(reason: string): string {
    if (this.failedWrite === undefined) this.failedWrite = reason;
    return reason;
  }

  /** specs/session-index.md#failures */
  private deleteIndexFiles(): void {
    this.closeDatabase();
    for (const path of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
      try {
        unlinkSync(path);
        // ast-grep-ignore: no-empty-catch -- specs/session-index.md#failures: a file left is found corrupt again
      } catch {
        // Why: absent companions are the usual case; a file that cannot be deleted is left.
      }
    }
  }

  /** specs/session-index.md#location */
  private refresh(): string | undefined {
    if (this.unusable !== undefined) return this.unusable;
    const stat = statFile(this.path);
    if (stat !== undefined && stat.dev === this.device && stat.ino === this.inode) return;
    this.closeDatabase();
    return this.openDatabase();
  }

  // specs/session-index.md#catch-up

  /** specs/session-index.md#catch-up */
  async catchUp(sessionPath: string, options: CatchUpOptions = {}): Promise<CatchUpOutcome> {
    const failure = this.refresh();
    if (failure !== undefined) return catchUpOutcome("unusable", 0, 0, failure);
    const failed = this.failedWrite;
    if (failed !== undefined) return catchUpOutcome("failed-write", 0, 0, failed);
    const path = sessionFilePath(sessionPath);
    const stamp = stampOf(path);
    if (stamp === undefined) {
      // specs/session-index.md#catch-up
      const dropped = await this.dropRows(path, options);
      if (dropped.kind === "ok") return catchUpOutcome("not-session", 0, 0);
      if (dropped.kind === "stopped") return catchUpOutcome("not-session", 0, 0);
      return catchUpOutcome(dropped.kind, 0, 0, dropped.reason);
    }
    const found = this.fileByPath(path);
    if (!found.ok) return catchUpOutcome("unusable", 0, 0, found.reason);
    const row = found.value;
    // specs/session-index.md#catch-up
    if (row !== undefined && row.consumed === stamp.size && row.mtime === stamp.mtime) {
      return catchUpOutcome("complete", 0, 0);
    }
    let bytesRead = 0;
    let transactions = 0;
    for (;;) {
      if (stopped(options)) return catchUpOutcome("incomplete", bytesRead, transactions);
      // specs/session-index.md#concurrent-access
      await yieldToEventLoop();
      if (stopped(options)) return catchUpOutcome("incomplete", bytesRead, transactions);
      const step = await this.transaction(path, stamp.size, stamp.mtime, options);
      if (step.kind === "complete") {
        return catchUpOutcome("complete", bytesRead + step.bytesRead, transactions + 1);
      }
      if (step.kind === "progress") {
        bytesRead += step.bytesRead;
        transactions += 1;
        if (step.advanced === 0) return catchUpOutcome("incomplete", bytesRead, transactions);
        continue;
      }
      if (step.kind === "not-session") {
        return catchUpOutcome("not-session", bytesRead + step.bytesRead, transactions);
      }
      if (step.kind === "stopped") return catchUpOutcome("incomplete", bytesRead, transactions);
      return catchUpOutcome(step.kind, bytesRead, transactions, step.reason);
    }
  }

  /** specs/session-index.md#catch-up */
  private async dropRows(
    path: string,
    options: CatchUpOptions,
  ): Promise<TransactionOutcome<boolean>> {
    return this.writeTransaction((db) => {
      const row = selectFileRowByPath(db, path);
      if (row === undefined) return { commit: false, value: false };
      deleteFileRows(db, row.fileId);
      return { commit: true, value: true };
    }, options);
  }

  /** specs/search-tool.md#coverage */
  continueCatchUp(
    sessionPaths: readonly string[],
    options: CatchUpOptions = {},
  ): CatchUpContinuation {
    let stopRequested = false;
    const stopOptions: CatchUpOptions = {
      deadline: options.deadline,
      now: options.now,
      aborted: () => stopRequested || (options.aborted !== undefined && options.aborted()),
    };
    const done = (async (): Promise<ContinuationOutcome> => {
      for (const sessionPath of sessionPaths) {
        if (stopRequested || stopped(stopOptions)) return continuationOutcome("stopped");
        await yieldToEventLoop();
        if (stopRequested) return continuationOutcome("stopped");
        const outcome = await this.catchUp(sessionPath, stopOptions);
        if (outcome.status === "failed-write") {
          return continuationOutcome("failed-write", outcome.reason);
        }
        if (outcome.status === "unusable") return continuationOutcome("unusable", outcome.reason);
        if (outcome.status === "incomplete") return continuationOutcome("stopped");
      }
      return continuationOutcome("complete");
    })();
    return {
      done,
      stop: () => {
        stopRequested = true;
      },
    };
  }

  /** specs/session-index.md#failures */
  private gate(): { kind: "unusable" | "failed-write"; reason: string } | undefined {
    const failure = this.refresh();
    if (failure !== undefined) return { kind: "unusable", reason: failure };
    const failed = this.failedWrite;
    if (failed !== undefined) return { kind: "failed-write", reason: failed };
    return undefined;
  }

  /** specs/session-index.md#catch-up, specs/session-index.md#concurrent-access */
  private async transaction(
    path: string,
    size: number,
    mtime: number,
    options: CatchUpOptions,
  ): Promise<StepOutcome> {
    const gate = this.gate();
    if (gate !== undefined) return gate;
    const outcome = await this.writeTransaction(
      (db) => this.stepBody(db, path, size, mtime),
      options,
    );
    if (outcome.kind === "ok") return outcome.value;
    if (outcome.kind === "stopped") return { kind: "stopped" };
    return { kind: outcome.kind, reason: outcome.reason };
  }

  /** specs/session-index.md#catch-up */
  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: catch-up transaction body
  private stepBody(
    db: DatabaseSync,
    path: string,
    size: number,
    mtime: number,
  ): { commit: boolean; value: StepOutcome } {
    let bytesRead = 0;
    const row = selectFileRowByPath(db, path);
    let fileId: number | undefined;
    let sessionId = "";
    let consumed = 0;
    let lines = 0;
    let lastTime = 0;
    let tailOffset = 0;
    let tailHash = "";
    let sessionName: string | null = null;
    let firstUserMessage: string | null = null;
    let reset = false;
    if (row !== undefined) {
      fileId = row.fileId;
      sessionName = row.sessionName;
      firstUserMessage = row.firstUserMessage;
      sessionId = row.sessionId;
      consumed = row.consumed;
      lines = row.lines;
      lastTime = row.lastTime;
      tailOffset = row.tailOffset;
      tailHash = row.tailHash;
      if (row.consumed > size) {
        reset = true;
      } else if (row.consumed === size && row.mtime === mtime) {
        return { commit: false, value: { kind: "complete", bytesRead: 0 } };
      } else {
        const tailLength = row.consumed - row.tailOffset;
        const tail = readBytesAt(path, row.tailOffset, tailLength);
        bytesRead += tail === undefined ? 0 : tail.length;
        if (tail === undefined || tail.length !== tailLength || sha256(tail) !== row.tailHash) {
          reset = true;
        } else if (row.consumed === size) {
          // specs/session-index.md#catch-up
          updateProgress(db, fileId, consumed, lines, lastTime, mtime, tailOffset, tailHash);
          return { commit: true, value: { kind: "complete", bytesRead } };
        }
      }
    }
    let previousLeaf: string | undefined;
    if (reset && fileId !== undefined) {
      previousLeaf = selectLeafId(db, fileId);
      deleteFileRows(db, fileId);
      fileId = undefined;
      sessionName = null;
      firstUserMessage = null;
    }
    if (fileId === undefined) {
      const header = readSessionHeaderFile(path);
      // specs/session-index.md#catch-up
      if (header === undefined || header.bytes + 1 > size) {
        return { commit: reset, value: { kind: "not-session", bytesRead } };
      }
      const first = readBytesAt(path, 0, header.bytes + 1);
      bytesRead += header.bytes + 1;
      if (first === undefined || first.length !== header.bytes + 1) {
        return { commit: reset, value: { kind: "not-session", bytesRead } };
      }
      consumed = header.bytes + 1;
      lines = 1;
      lastTime = header.time;
      tailOffset = 0;
      tailHash = sha256(first);
      sessionId = header.sessionId;
      fileId = insertFileRow(db, {
        path,
        sessionId,
        started: header.time,
        consumed,
        lines,
        lastTime,
        mtime,
        tailOffset,
        tailHash,
      });
    } else {
      previousLeaf = selectLeafId(db, fileId);
    }
    const remaining = size - consumed;
    if (remaining <= 0) return { commit: true, value: { kind: "complete", bytesRead } };
    // specs/session-index.md#catch-up, specs/session-index.md#schema
    const region = readRegion(path, consumed, size, TRANSACTION_BYTE_LIMIT);
    if (region === undefined) {
      // specs/session-index.md#catch-up; the file vanished under the transaction.
      deleteFileRows(db, fileId);
      return { commit: true, value: { kind: "not-session", bytesRead } };
    }
    bytesRead += region.bytes.length;
    const read = readSessionBytes(region.bytes.subarray(0, region.consumed), {
      from: consumed,
      line: lines + 1,
      previousTime: lastTime,
      seenIds: [sessionId],
      // specs/session-index.md#schema
      onEntry: (value) => {
        if (value.type === "session_info") sessionName = sessionNameOf(value);
        else if (firstUserMessage === null) firstUserMessage = userLineOf(value) ?? null;
      },
    });
    const nextConsumed = read.consumed;
    // specs/session-index.md#schema; the UNIQUE (file_id, entry_id) index answers per ID.
    const check = entryIdCheck(db);
    const accepted = read.entries.filter(
      (entry) => entry.entryId !== sessionId && !entryIdExists(check, fileId, entry.entryId),
    );
    insertEntries(db, fileId, accepted);
    const nextLines = lines + read.lines;
    const nextLastTime = read.lastTime ?? lastTime;
    const nextTailOffset = read.lines === 0 ? tailOffset : read.tailOffset;
    const nextTailHash =
      read.lines === 0
        ? tailHash
        : sha256(region.bytes.subarray(nextTailOffset - consumed, nextConsumed - consumed));
    // specs/session-index.md#catch-up
    updateProgress(
      db,
      fileId,
      nextConsumed,
      nextLines,
      nextLastTime,
      mtime,
      nextTailOffset,
      nextTailHash,
    );
    updateTitles(db, fileId, sessionName, firstUserMessage);
    updateLineage(
      db,
      fileId,
      previousLeaf,
      accepted.map((entry) => entry.entryId),
    );
    // Why: the region covers every byte up to the size only when no line feed cut it, and a line feed that
    // cut it is the end of the region only when the read reached the size.
    const complete =
      !region.cutAtLineFeed ||
      (region.consumed === region.bytes.length && region.bytes.length === remaining);
    const kind = complete ? "complete" : "progress";
    return { commit: true, value: { kind, bytesRead, advanced: nextConsumed - consumed } };
  }

  // specs/session-index.md#concurrent-access

  /** specs/session-index.md#concurrent-access */
  private async writeTransaction<T>(
    body: (db: DatabaseSync) => { commit: boolean; value: T },
    options: CatchUpOptions,
    retryBusy = true,
  ): Promise<TransactionOutcome<T>> {
    for (;;) {
      const db = this.db;
      if (db === undefined)
        return { kind: "unusable", reason: this.unusable ?? "the index is not open" };
      let begun = false;
      try {
        begun = await this.beginImmediate(db, options, retryBusy);
        if (!begun) return { kind: "stopped" };
        const { commit, value } = body(db);
        db.exec(commit ? "COMMIT" : "ROLLBACK");
        return { kind: "ok", value };
      } catch (error) {
        if (begun) rollbackQuietly(db);
        if (!isSqliteError(error)) throw error;
        const recovered = this.recoverFrom(error);
        if (recovered === "retry") continue;
        if (recovered !== undefined) return { kind: "unusable", reason: recovered };
        if (isBusyError(error)) {
          if (!retryBusy || stopped(options)) return { kind: "stopped" };
          await delay(BUSY_RETRY_DELAY_MS);
          continue;
        }
        return { kind: "failed-write", reason: this.failWrite(errorMessage(error)) };
      }
    }
  }

  /** specs/session-index.md#concurrent-access, specs/session-index.md#index-prune */
  private async beginImmediate(
    db: DatabaseSync,
    options: CatchUpOptions,
    retryBusy: boolean,
  ): Promise<boolean> {
    const startedAt = Date.now();
    for (;;) {
      try {
        setBusyTimeout(db, BUSY_ATTEMPT_MS);
        db.exec("BEGIN IMMEDIATE");
        setBusyTimeout(db, this.busyTimeoutMs);
        return true;
      } catch (error) {
        setBusyTimeout(db, this.busyTimeoutMs);
        if (!isBusyError(error)) throw error;
        if (stopped(options)) return false;
        if (!retryBusy && Date.now() - startedAt >= this.busyTimeoutMs) return false;
        await delay(BUSY_RETRY_DELAY_MS);
        if (stopped(options)) return false;
      }
    }
  }

  /** specs/session-index.md#failures; returns "retry" when the caller may try again, the unusable reason when it may not, and undefined when the error is not a corruption report. */
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- the "retry" literal names the sentinel callers compare against; string absorbs it
  private recoverFrom(error: unknown): "retry" | string | undefined {
    if (!isCorruptError(error)) return;
    if (this.mode === "prune" || this.recovered) {
      return this.markUnusable(`index file is corrupt: ${errorMessage(error)}`);
    }
    this.recovered = true;
    this.deleteIndexFiles();
    const reason = this.openDatabase();
    return reason === undefined
      ? "retry"
      : this.markUnusable(`index file is corrupt: ${errorMessage(error)}`);
  }

  /** specs/session-index.md#concurrent-access; only an SQLite error is a failure of the index, while an error of the caller's own code ends the transaction and propagates unchanged. */
  private readTransaction<T>(body: (db: DatabaseSync) => T): ReadOutcome<T> {
    for (;;) {
      const db = this.db;
      if (db === undefined) return { ok: false, reason: this.unusable ?? "the index is not open" };
      let begun = false;
      this.readDepth += 1;
      try {
        db.exec("BEGIN");
        begun = true;
        const value = body(db);
        db.exec("COMMIT");
        return { ok: true, value };
      } catch (error) {
        if (begun) rollbackQuietly(db);
        if (!isSqliteError(error)) throw error;
        const recovered = this.recoverFrom(error);
        if (recovered === "retry") continue;
        return { ok: false, reason: recovered ?? this.markUnusable(errorMessage(error)) };
      } finally {
        this.readDepth -= 1;
      }
    }
  }

  /** specs/session-index.md#concurrent-access */
  private query<T>(body: (db: DatabaseSync) => T): ReadOutcome<T> {
    const db = this.db;
    if (this.readDepth > 0) {
      // Why: inside a snapshot the enclosing transaction reports failures; a caller's error propagates.
      if (db === undefined) {
        return { ok: false, reason: this.unusable ?? "the index is not open" };
      }
      return { ok: true, value: body(db) };
    }
    const failure = this.refresh();
    if (failure !== undefined) return { ok: false, reason: failure };
    return this.readTransaction(body);
  }

  /** specs/session-index.md#concurrent-access */
  snapshot<T>(body: (view: IndexView) => T): SnapshotOutcome<T> {
    if (this.readDepth > 0) return { ok: true, value: body(this) };
    const failure = this.refresh();
    if (failure !== undefined) return { ok: false, reason: failure };
    return this.readTransaction(() => body(this));
  }

  // specs/search-tool.md#evaluation, specs/search-tool.md#get

  /** specs/session-index.md#schema */
  files(): ReadOutcome<IndexFileRow[]> {
    return this.query((db) => selectFiles(db));
  }

  /** specs/session-index.md#schema */
  fileFor(path: string): ReadOutcome<IndexFileRow | undefined> {
    return this.fileByPath(sessionFilePath(path));
  }

  /** specs/session-index.md#schema */
  private fileByPath(path: string): ReadOutcome<IndexFileRow | undefined> {
    return this.query((db) => selectFileRowByPath(db, path));
  }

  /** specs/search-tool.md#candidates, specs/session-transcript.md#transcript-order */
  listItems(fileId: number, filter: ItemFilter = {}): ReadOutcome<IndexItemRow[]> {
    return this.query((db) => filterItems(selectItemRows(db, fileId), filter));
  }

  /** specs/search-tool.md#get */
  findItem(
    fileId: number,
    entryId: string,
    part?: string | undefined,
  ): ReadOutcome<IndexItemRow | undefined> {
    return this.query((db) => selectItemRow(db, fileId, entryId, part ?? ""));
  }

  /** specs/session-index.md#schema */
  pairedItem(
    fileId: number,
    callId: string,
    kind: ToolPairKind,
  ): ReadOutcome<IndexItemRow | undefined> {
    return this.query((db) => selectPairedItem(db, fileId, callId, kind));
  }

  /** specs/search-tool.md#evaluation */
  matchingItemIds(
    trigrams: readonly string[],
    fileIds?: readonly number[] | undefined,
  ): ReadOutcome<ReadonlySet<number> | undefined> {
    const query = trigramQuery(trigrams);
    if (query === undefined) return { ok: true, value: undefined };
    return this.query((db) => selectTrigramIds(db, query, fileIds));
  }

  /** specs/session-index.md#session-titles */
  titles(paths: readonly string[]): ReadOutcome<Map<string, SessionTitle>> {
    const resolved = new Map<string, string>();
    for (const path of paths) {
      if (resolved.has(path)) continue;
      const real = resolvedTitlePath(path);
      if (real !== undefined) resolved.set(path, real);
    }
    const rows = this.query((db) => selectTitleRows(db, [...new Set(resolved.values())]));
    if (!rows.ok) return rows;
    const titles = new Map<string, SessionTitle>();
    for (const [given, real] of resolved) {
      const row = rows.value.get(real);
      if (row === undefined) continue;
      const stamp = stampOf(real);
      titles.set(given, {
        sessionName: row.sessionName,
        firstUserMessage: row.firstUserMessage,
        complete: stamp !== undefined && stamp.size === row.consumed && stamp.mtime === row.mtime,
      });
    }
    return { ok: true, value: titles };
  }

  /** specs/session-index.md#catch-up, specs/search-tool.md#coverage */
  filesForPaths(paths: readonly string[]): ReadOutcome<IndexFileRow[]> {
    if (paths.length === 0) return { ok: true, value: [] };
    const resolved = paths.map((path) => sessionFilePath(path));
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) return [];
      return filesIn(db, "path", resolved);
    });
  }

  /** specs/session-index.md#catch-up, specs/search-tool.md#coverage */
  filesForResolvedPaths(
    paths: readonly string[],
  ): ReadOutcome<{ rows: IndexFileRow[]; dataVersion: number }> {
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) return { rows: [], dataVersion: -1 };
      const rows: IndexFileRow[] = [];
      const dataVersion = dataVersionOf(db);
      if (paths.length === 0) return { rows, dataVersion };
      const countRow = db.prepare("SELECT count(*) AS n FROM files").get();
      const total = isPlainObject(countRow) ? (numberOf(countRow.n) ?? 0) : 0;
      if (paths.length * 4 > total) {
        // Why: most of the index, so one pass over the table costs less than a lookup per path.
        const wanted = new Set(paths);
        for (const row of db.prepare("SELECT * FROM files").all()) {
          if (!isPlainObject(row) || !wanted.has(stringOf(row.path) ?? "")) continue;
          const file = fileRowOf(row);
          if (file !== undefined) rows.push(file);
        }
        return { rows, dataVersion };
      }
      return { rows: filesIn(db, "path", paths), dataVersion };
    });
  }

  /** specs/session-index.md#concurrent-access, specs/search-tool.md#evaluation */
  probeRows(
    rows: readonly IndexItemRow[],
    trigrams: readonly string[],
    fileId: number,
  ): ReadOutcome<{ matched: Set<number>; intact: boolean; files: IndexFileRow[] }> {
    const query = trigramQuery(trigrams);
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) return { matched: new Set<number>(), intact: false, files: [] };
      const ids = rows.map((row) => row.itemId);
      const identity = new Map<number, string>();
      const statement = db.prepare(
        "SELECT item_id, file_id, line, part FROM items WHERE item_id IN (SELECT value FROM json_each(?))",
      );
      for (const row of statement.all(JSON.stringify(ids))) {
        if (!isPlainObject(row)) continue;
        const id = numberOf(row.item_id);
        if (id === undefined) continue;
        identity.set(id, `${numberOf(row.file_id)}:${numberOf(row.line)}:${stringOf(row.part)}`);
      }
      const intact = rows.every(
        (row) => identity.get(row.itemId) === `${row.fileId}:${row.line}:${row.part}`,
      );
      const matched =
        query === undefined
          ? new Set<number>(ids)
          : selectMatchedIds(db, query, ids, this.probeByIdRows);
      return { matched, intact, files: selectFilesByIds(db, [fileId]) };
    });
  }

  // Why: the connection's `data_version` changes when another connection has committed since this one last read, and not for this connection's own commits. specs/session-index.md#concurrent-access
  dataVersion(): ReadOutcome<number> {
    return this.query((db) => dataVersionOf(db));
  }

  /** specs/search-tool.md#evaluation */
  maxItemId(): ReadOutcome<number> {
    return this.query((db) => singleNumber(db, "SELECT max(item_id) AS n FROM items", "n"));
  }

  /** specs/search-tool.md#abort, specs/search-tool.md#evaluation */
  candidateIds(filter: CandidateFilter, after: number, upTo: number): ReadOutcome<number[]> {
    return this.query((db) => selectCandidateIds(db, filter, after, upTo));
  }

  /** specs/session-index.md#concurrent-access, specs/search-tool.md#coverage */
  rowsOfIds(filter: CandidateFilter, itemIds: readonly number[]): ReadOutcome<CandidatePage> {
    const query = trigramQuery(filter.trigrams ?? []);
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) return { rows: [], files: [], matched: undefined, overflow: false };
      let ids = itemIds;
      let matched: Set<number> | undefined;
      if (query !== undefined) {
        matched = new Set<number>();
        for (let start = 0; start < itemIds.length; start += PROBE_CHUNK) {
          const chunk = itemIds.slice(start, start + PROBE_CHUNK);
          for (const id of selectMatchedIds(db, query, chunk, this.probeByIdRows)) {
            matched.add(id);
          }
        }
        // specs/search-tool.md#evaluation
        ids = [...matched];
      }
      const rows = selectCandidates(db, { ...filter, itemIds: ids, limit: -1 });
      return {
        rows,
        files: selectFilesByIds(db, distinctFileIds(rows)),
        matched,
        overflow: false,
      };
    });
  }

  /** specs/search-tool.md#abort */
  fileCount(): ReadOutcome<number> {
    return this.query((db) => singleNumber(db, "SELECT count(*) AS n FROM files", "n"));
  }

  /** specs/search-tool.md#evaluation */
  itemTimeBounds(fileId: number): ReadOutcome<{ max: number; min: number } | undefined> {
    return this.query((db) => {
      const row = db
        .prepare("SELECT max(time) AS hi, min(time) AS lo FROM items WHERE file_id = ?")
        .get(fileId);
      if (!isPlainObject(row)) return;
      const max = numberOf(row.hi);
      const min = numberOf(row.lo);
      if (max === undefined || min === undefined) return;
      return { max, min };
    });
  }

  /** specs/session-index.md#concurrent-access, specs/search-tool.md#coverage */
  filesFor(fileIds: readonly number[]): ReadOutcome<IndexFileRow[]> {
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) return [];
      return selectFilesByIds(db, fileIds);
    });
  }

  /** specs/search-tool.md#abort, specs/search-tool.md#evaluation */
  windowBoundary(newest: boolean, bound: number, rows: number): ReadOutcome<number | undefined> {
    return this.query((db) => {
      const compare = newest ? "<=" : ">=";
      const order = newest ? "DESC" : "ASC";
      const row = db
        .prepare(
          `SELECT time FROM items WHERE time ${compare} ? ORDER BY time ${order} LIMIT 1 OFFSET ?`,
        )
        .get(bound, rows - 1);
      if (!isPlainObject(row)) return;
      return numberOf(row.time);
    });
  }

  /** specs/session-index.md#concurrent-access, specs/search-tool.md#coverage */
  candidatePage(filter: CandidateFilter): ReadOutcome<CandidatePage> {
    const query = trigramQuery(filter.trigrams ?? []);
    return this.snapshot(() => {
      const db = this.db;
      if (db === undefined) {
        return { rows: [], files: [], matched: undefined, overflow: false };
      }
      const narrowFirst = filter.narrowFirst;
      if (query !== undefined && narrowFirst !== undefined) {
        const ids = selectMatchIds(db, query, narrowFirst + 1);
        if (ids.length > narrowFirst) {
          return { rows: [], files: [], matched: undefined, overflow: true };
        }
        const rows = selectCandidates(db, { ...filter, itemIds: ids, limit: ids.length });
        return {
          rows,
          files: selectFilesByIds(db, distinctFileIds(rows)),
          matched: new Set<number>(ids),
          overflow: false,
        };
      }
      const rows = selectCandidates(db, filter);
      return {
        rows,
        files: selectFilesByIds(db, distinctFileIds(rows)),
        matched:
          query === undefined
            ? undefined
            : selectMatchedIds(
                db,
                query,
                rows.map((row) => row.itemId),
                this.probeByIdRows,
              ),
        overflow: false,
      };
    });
  }

  // specs/session-index.md#catch-up

  /** specs/session-index.md#catch-up */
  readItem(row: IndexItemRow): ItemRead {
    const value = readSessionLineAt(row.path, row.offset, row.bytes);
    if (value === undefined || value.id !== row.entryId) return { status: "stale" };
    const entry: TranscriptEntryRef = {
      line: row.line,
      entryId: row.entryId,
      time: row.time,
      value,
    };
    const wanted = row.part === "" ? undefined : row.part;
    for (const item of entryItems(entry)) {
      if (item.part !== wanted) continue;
      // specs/session-index.md#catch-up
      return item.kind === row.kind ? { status: "item", item } : { status: "stale" };
    }
    return { status: "stale" };
  }

  /** specs/session-index.md#catch-up */
  async resetStale(row: IndexItemRow, options: CatchUpOptions = {}): Promise<ResetOutcome> {
    const gate = this.gate();
    if (gate !== undefined) return { status: gate.kind, reason: gate.reason };
    // specs/session-index.md#catch-up
    if (stopped(options)) return { status: "stopped" };
    // specs/session-index.md#concurrent-access
    await yieldToEventLoop();
    if (stopped(options)) return { status: "stopped" };
    const outcome = await this.writeTransaction<ResetOutcome>((db) => {
      const current = selectFileRowById(db, row.fileId);
      if (
        current === undefined ||
        current.consumed !== row.consumed ||
        current.tailHash !== row.tailHash
      ) {
        return { commit: false, value: { status: "unchanged" } };
      }
      deleteFileRows(db, row.fileId);
      return { commit: true, value: { status: "reset" } };
    }, options);
    if (outcome.kind === "ok") return outcome.value;
    if (outcome.kind === "stopped") return { status: "stopped" };
    if (outcome.kind === "failed-write") return { status: "failed-write", reason: outcome.reason };
    return { status: "unusable", reason: outcome.reason };
  }

  /** specs/session-transcript.md#current-lineage, specs/search-tool.md#coverage */
  lineageWithin(fileId: number, size: number): ReadOutcome<string[]> {
    return this.query((db) => {
      const entries: { line: number; entryId: string; parentId: string | null }[] = [];
      const statement = db.prepare(
        "SELECT line, entry_id, parent_id, offset, bytes FROM entries WHERE file_id = ? ORDER BY line",
      );
      for (const row of statement.all(fileId)) {
        if (!isPlainObject(row)) continue;
        const line = numberOf(row.line);
        const entryId = stringOf(row.entry_id);
        const offset = numberOf(row.offset);
        const bytes = numberOf(row.bytes);
        if (line === undefined || entryId === undefined) continue;
        if (offset === undefined || bytes === undefined) continue;
        if (offset + bytes + 1 > size) continue;
        entries.push({ line, entryId, parentId: stringOf(row.parent_id) ?? null });
      }
      return currentLineage(entries).map((entry) => entry.entryId);
    });
  }

  // specs/session-index.md#index-prune

  /** specs/session-index.md#index-prune */
  async pruneBatch(
    after: number,
  ): Promise<{ deleted: number; last: number; more: boolean } | undefined> {
    const outcome = await this.writeTransaction(
      (db) => {
        const rows = selectFileRowsAfter(db, after, PRUNE_FILES_PER_TRANSACTION);
        let deleted = 0;
        for (const row of rows) {
          const stat = statFile(row.path);
          if (stat !== undefined && stat.isFile()) continue;
          deleteFileRows(db, row.fileId);
          deleted += 1;
        }
        const last = rows[rows.length - 1];
        return {
          commit: deleted > 0,
          value: {
            deleted,
            last: last === undefined ? after : last.fileId,
            more: rows.length === PRUNE_FILES_PER_TRANSACTION,
          },
        };
      },
      {},
      // specs/session-index.md#index-prune
      false,
    );
    if (outcome.kind !== "ok") return;
    return outcome.value;
  }
}

/** specs/session-index.md#index-prune */
export async function pruneSessionIndex(options: SessionIndexOptions = {}): Promise<PruneOutcome> {
  const path = options.path ?? searchIndexPath();
  const stat = statFile(path);
  if (stat === undefined) return { files: 0, transactions: 0 };
  const index = new SessionIndex({ ...options, path, mode: "prune" });
  // specs/session-index.md#index-prune
  if (index.start() !== undefined) return { files: 0, transactions: 0 };
  let after = 0;
  let files = 0;
  let transactions = 0;
  for (;;) {
    const batch = await index.pruneBatch(after);
    if (batch === undefined) break;
    transactions += 1;
    files += batch.deleted;
    after = batch.last;
    if (!batch.more) break;
  }
  index.close();
  return { files, transactions };
}

// specs/search-tool.md#evaluation

function trigramQuery(trigrams: readonly string[]): string | undefined {
  if (trigrams.length === 0) return;
  return trigrams.map((trigram) => `"${trigram.split('"').join('""')}"`).join(" AND ");
}

/** specs/search-tool.md#evaluation */
export function printableTrigrams(query: string): string[] {
  const trigrams: string[] = [];
  for (let index = 0; index + 3 <= query.length; index += 1) {
    const run = query.slice(index, index + 3);
    if (/^[\u0020-\u007e]{3}$/.test(run)) trigrams.push(run);
  }
  return trigrams;
}

// specs/session-index.md#schema

/** specs/session-index.md#concurrent-access */
function dataVersionOf(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA data_version").get();
  return isPlainObject(row) ? (numberOf(row.data_version) ?? -1) : -1;
}

function selectFiles(db: DatabaseSync): IndexFileRow[] {
  const rows: IndexFileRow[] = [];
  for (const row of db.prepare("SELECT * FROM files ORDER BY path").all()) {
    const file = fileRowOf(row);
    if (file !== undefined) rows.push(file);
  }
  return rows;
}

function selectFileRowByPath(db: DatabaseSync, path: string): IndexFileRow | undefined {
  return fileRowOf(db.prepare("SELECT * FROM files WHERE path = ?").get(path));
}

function selectFileRowById(db: DatabaseSync, fileId: number): IndexFileRow | undefined {
  return fileRowOf(db.prepare("SELECT * FROM files WHERE file_id = ?").get(fileId));
}

function selectFileRowsAfter(db: DatabaseSync, after: number, limit: number): IndexFileRow[] {
  const rows: IndexFileRow[] = [];
  const statement = db.prepare("SELECT * FROM files WHERE file_id > ? ORDER BY file_id LIMIT ?");
  for (const row of statement.all(after, limit)) {
    const file = fileRowOf(row);
    if (file !== undefined) rows.push(file);
  }
  return rows;
}

function fileRowOf(row: unknown): IndexFileRow | undefined {
  if (!isPlainObject(row)) return;
  const fileId = numberOf(row.file_id);
  const path = stringOf(row.path);
  const sessionId = stringOf(row.session_id);
  const started = numberOf(row.started);
  const consumed = numberOf(row.consumed);
  const lines = numberOf(row.lines);
  const lastTime = numberOf(row.last_time);
  const mtime = numberOf(row.mtime);
  const tailOffset = numberOf(row.tail_offset);
  const tailHash = stringOf(row.tail_hash);
  if (
    fileId === undefined ||
    path === undefined ||
    sessionId === undefined ||
    started === undefined ||
    consumed === undefined ||
    lines === undefined ||
    lastTime === undefined ||
    mtime === undefined ||
    tailOffset === undefined ||
    tailHash === undefined
  ) {
    return;
  }
  return {
    fileId,
    path,
    sessionId,
    started,
    consumed,
    lines,
    lastTime,
    mtime,
    tailOffset,
    tailHash,
    sessionName: stringOf(row.session_name) ?? null,
    firstUserMessage: stringOf(row.first_user_message) ?? null,
  };
}

function insertFileRow(db: DatabaseSync, row: NewFileRow): number {
  const statement = writable(
    db,
    "INSERT INTO files (path, session_id, started, consumed, lines, last_time, mtime, tail_offset, tail_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  return rowIdOf(
    statement.run(
      row.path,
      row.sessionId,
      row.started,
      row.consumed,
      row.lines,
      row.lastTime,
      row.mtime,
      row.tailOffset,
      row.tailHash,
    ),
  );
}

function updateProgress(
  db: DatabaseSync,
  fileId: number,
  consumed: number,
  lines: number,
  lastTime: number,
  mtime: number,
  tailOffset: number,
  tailHash: string,
): void {
  writable(
    db,
    "UPDATE files SET consumed = ?, lines = ?, last_time = ?, mtime = ?, tail_offset = ?, tail_hash = ? WHERE file_id = ?",
  ).run(consumed, lines, lastTime, mtime, tailOffset, tailHash, fileId);
}

function updateTitles(
  db: DatabaseSync,
  fileId: number,
  sessionName: string | null,
  firstUserMessage: string | null,
): void {
  writable(db, "UPDATE files SET session_name = ?, first_user_message = ? WHERE file_id = ?").run(
    sessionName,
    firstUserMessage,
    fileId,
  );
}

/** specs/session-index.md#schema */
function sessionNameOf(value: Record<string, unknown>): string | null {
  const name = typeof value.name === "string" ? value.name.trim() : "";
  return name.length > 0 ? name : null;
}

/** specs/session-index.md#schema */
function userLineOf(value: Record<string, unknown>): string | undefined {
  if (value.type !== "message") return;
  const message = value.message;
  if (!isPlainObject(message) || message.role !== "user") return;
  const content = message.content;
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const element of content) {
      if (isPlainObject(element) && element.type === "text" && typeof element.text === "string") {
        parts.push(element.text);
      }
    }
  }
  for (const line of parts.join("\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return Array.from(trimmed).slice(0, USER_LINE_CODE_POINTS).join("");
  }
  return;
}

/** specs/session-index.md#session-titles */
function selectTitleRows(db: DatabaseSync, paths: readonly string[]): Map<string, IndexFileRow> {
  const rows = new Map<string, IndexFileRow>();
  if (paths.length === 0) return rows;
  const statement = db.prepare(
    "SELECT * FROM files WHERE path IN (SELECT value FROM json_each(?))",
  );
  for (const row of statement.all(JSON.stringify(paths))) {
    const file = fileRowOf(row);
    if (file !== undefined) rows.set(file.path, file);
  }
  return rows;
}

/** specs/session-index.md#session-titles */
function resolvedTitlePath(path: string): string | undefined {
  try {
    return realpathSync(resolve(path));
    // ast-grep-ignore: no-catch-return-silently -- specs/session-index.md#session-titles: a path that cannot be resolved has no key in the map, and that is not a failure
  } catch {
    // specs/session-index.md#session-titles
    return;
  }
}

/** specs/session-index.md#catch-up, specs/session-index.md#index-prune */
function deleteFileRows(db: DatabaseSync, fileId: number): void {
  writable(
    db,
    "DELETE FROM item_text WHERE rowid IN (SELECT item_id FROM items WHERE file_id = ?)",
  ).run(fileId);
  writable(db, "DELETE FROM items WHERE file_id = ?").run(fileId);
  writable(db, "DELETE FROM entries WHERE file_id = ?").run(fileId);
  writable(db, "DELETE FROM files WHERE file_id = ?").run(fileId);
}

/** specs/session-index.md#schema */
function entryIdExists(statement: StatementSync, fileId: number, entryId: string): boolean {
  return statement.get(fileId, entryId) !== undefined;
}

/** specs/session-index.md#schema */
function entryIdCheck(db: DatabaseSync): StatementSync {
  return db.prepare("SELECT 1 AS found FROM entries WHERE file_id = ? AND entry_id = ?");
}

/** specs/session-index.md#catch-up */
function selectLeafId(db: DatabaseSync, fileId: number): string | undefined {
  const row = db
    .prepare("SELECT entry_id FROM entries WHERE file_id = ? ORDER BY line DESC LIMIT 1")
    .get(fileId);
  if (!isPlainObject(row)) return;
  return stringOf(row.entry_id);
}

function selectLineageRow(
  statement: StatementSync,
  fileId: number,
  entryId: string,
): LineageRow | undefined {
  const row = statement.get(fileId, entryId);
  if (!isPlainObject(row)) return;
  const lineage = numberOf(row.lineage);
  if (lineage === undefined) return;
  return { parentId: stringOf(row.parent_id) ?? null, lineage: lineage === 1 };
}

/** specs/session-index.md#schema */
function insertEntries(db: DatabaseSync, fileId: number, entries: readonly SessionEntry[]): void {
  const insertEntry = writable(
    db,
    "INSERT INTO entries (file_id, line, offset, bytes, entry_id, parent_id, time, lineage) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
  );
  const insertItem = writable(
    db,
    "INSERT INTO items (file_id, line, part, kind, tool, is_error, call_id, time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertText = writable(db, "INSERT INTO item_text(rowid, text) VALUES (?, ?)");
  for (const entry of entries) {
    insertEntry.run(
      fileId,
      entry.line,
      entry.offset,
      entry.bytes,
      entry.entryId,
      entry.parentId,
      entry.time,
    );
    for (const item of entryItems(entry)) {
      const itemId = rowIdOf(
        insertItem.run(
          fileId,
          entry.line,
          item.part ?? "",
          item.kind,
          toolNameOf(item),
          item.isError ? 1 : 0,
          item.toolCallId ?? null,
          item.time,
        ),
      );
      if (itemId === 0) continue;
      insertText.run(itemId, item.matchText);
    }
  }
}

/** specs/session-index.md#schema */
function toolNameOf(item: TranscriptItem): string | null {
  if (item.kind !== "tool_call" && item.kind !== "tool_result") return null;
  const label = item.label;
  return label === undefined ? null : asciiLower(label);
}

/** specs/session-index.md#catch-up, specs/session-transcript.md#current-lineage */
// Why: the walk relies on the entries above its stop being unchanged; a lineage with no last entry, or one that ended at an ID an appended entry now carries, is rebuilt from the leaf instead.
function updateLineage(
  db: DatabaseSync,
  fileId: number,
  previousLeaf: string | undefined,
  inserted: readonly string[],
): void {
  const newLeaf = inserted[inserted.length - 1];
  if (newLeaf === undefined) return;
  if (lineageNeedsRebuild(db, fileId, inserted)) {
    rebuildLineage(db, fileId);
    return;
  }
  const selectRow = db.prepare(
    "SELECT parent_id, lineage FROM entries WHERE file_id = ? AND entry_id = ?",
  );
  const setRow = writable(db, "UPDATE entries SET lineage = ? WHERE file_id = ? AND entry_id = ?");
  const onPath = new Set<string>();
  let current: string | undefined = newLeaf;
  while (current !== undefined && !onPath.has(current)) {
    const row = selectLineageRow(selectRow, fileId, current);
    if (row === undefined) break;
    onPath.add(current);
    if (row.lineage) break;
    setLineage(setRow, fileId, current, true);
    current = row.parentId ?? undefined;
  }
  let cursor = previousLeaf;
  const cleared = new Set<string>();
  while (cursor !== undefined && !onPath.has(cursor) && !cleared.has(cursor)) {
    const row = selectLineageRow(selectRow, fileId, cursor);
    if (row === undefined || !row.lineage) break;
    setLineage(setRow, fileId, cursor, false);
    cleared.add(cursor);
    cursor = row.parentId ?? undefined;
  }
}

/** specs/session-index.md#catch-up */
// Why: no index serves `lineage` alone, so the statement scans the file's `entries` rows; its inner lookups use the primary key.
function lineageNeedsRebuild(
  db: DatabaseSync,
  fileId: number,
  inserted: readonly string[],
): boolean {
  const row = db
    .prepare(
      `SELECT count(*) AS marked,
              sum(CASE WHEN w.entry_id IS NOT NULL THEN 1 ELSE 0 END) AS anchored,
              sum(CASE WHEN e.parent_id IN (SELECT value FROM json_each(?2)) THEN 1 ELSE 0 END) AS resolved
         FROM entries e
         LEFT JOIN entries w
           ON w.file_id = e.file_id AND w.entry_id = e.parent_id AND w.lineage = 1
        WHERE e.file_id = ?1 AND e.lineage = 1`,
    )
    .get(fileId, JSON.stringify(inserted));
  if (!isPlainObject(row)) return false;
  const marked = numberOf(row.marked) ?? 0;
  const anchored = numberOf(row.anchored) ?? 0;
  const resolved = numberOf(row.resolved) ?? 0;
  return (marked > 0 && marked === anchored) || resolved > 0;
}

/** specs/session-index.md#schema */
const LINEAGE_CHAIN_SQL = `WITH RECURSIVE chain(entry_id) AS (
  SELECT entry_id FROM (SELECT entry_id FROM entries WHERE file_id = ?1 ORDER BY line DESC LIMIT 1)
  UNION
  SELECT parent.parent_id FROM chain JOIN entries parent
    ON parent.file_id = ?1 AND parent.entry_id = chain.entry_id
   WHERE parent.parent_id IS NOT NULL
)`;

/** specs/session-index.md#schema */
function rebuildLineage(db: DatabaseSync, fileId: number): void {
  writable(
    db,
    `${LINEAGE_CHAIN_SQL}
     UPDATE entries SET lineage = 0
      WHERE file_id = ?1 AND lineage = 1 AND entry_id NOT IN (SELECT entry_id FROM chain)`,
  ).run(fileId);
  writable(
    db,
    `${LINEAGE_CHAIN_SQL}
     UPDATE entries SET lineage = 1
      WHERE file_id = ?1 AND lineage = 0 AND entry_id IN (SELECT entry_id FROM chain)`,
  ).run(fileId);
}

function setLineage(
  statement: StatementSync,
  fileId: number,
  entryId: string,
  lineage: boolean,
): void {
  statement.run(lineage ? 1 : 0, fileId, entryId);
}

const ITEM_COLUMNS = `i.item_id, i.file_id, i.line, i.part, i.kind, i.tool, i.is_error, i.call_id, i.time,
            e.entry_id, e.offset, e.bytes, e.lineage, f.path, f.consumed, f.tail_hash`;

const ITEM_JOINS = `FROM items i
       JOIN entries e ON e.file_id = i.file_id AND e.line = i.line
       JOIN files f ON f.file_id = i.file_id`;

function selectItemRows(db: DatabaseSync, fileId: number): IndexItemRow[] {
  const rows: IndexItemRow[] = [];
  const statement = db.prepare(`SELECT ${ITEM_COLUMNS} ${ITEM_JOINS} WHERE i.file_id = ?`);
  for (const row of statement.all(fileId)) {
    const item = itemRowOf(row);
    if (item !== undefined) rows.push(item);
  }
  return rows.toSorted(compareFileOrder);
}

/** specs/search-tool.md#abort; Why: with `plainTime` the time column is written `+i.time` so the planner cannot serve it from `items_time`, and a collection scans in `item_id` order. */
function candidateWhere(
  filter: CandidateFilter,
  plainTime = false,
): { conditions: string[]; params: (string | number)[] } | undefined {
  const time = plainTime ? "+i.time" : "i.time";
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (filter.exactBound === true) {
    conditions.push(`${time} = ?`);
    params.push(filter.bound);
  } else if (filter.withinTime !== undefined) {
    conditions.push(`${time} <= ? AND ${time} >= ?`);
    params.push(
      Math.max(filter.bound, filter.withinTime),
      Math.min(filter.bound, filter.withinTime),
    );
  } else if (filter.newest) {
    conditions.push(`${time} <= ?`);
    params.push(filter.bound);
  } else {
    conditions.push(`${time} >= ?`);
    params.push(filter.bound);
  }
  const lineBounds: { line: number | undefined; sign: "<" | ">" }[] = [
    { line: filter.lineBelow, sign: "<" },
    { line: filter.lineAbove, sign: ">" },
  ];
  for (const { line, sign } of lineBounds) {
    if (line === undefined) continue;
    if (filter.itemBeyond === undefined) {
      conditions.push(`i.line ${sign}= ?`);
      params.push(line);
    } else {
      conditions.push(`(i.line ${sign} ? OR (i.line = ? AND i.item_id ${sign} ?))`);
      params.push(line, line, filter.itemBeyond);
    }
  }
  const kinds = filter.kinds;
  if (kinds !== undefined) {
    if (kinds.length === 0) return;
    conditions.push(`i.kind IN (${kinds.map(() => "?").join(", ")})`);
    for (const kind of kinds) params.push(kind);
  }
  if (filter.tool !== undefined) {
    conditions.push("i.tool = ?");
    params.push(filter.tool);
  }
  if (filter.isError !== undefined) {
    conditions.push("i.kind = 'tool_result' AND i.is_error = ?");
    params.push(filter.isError ? 1 : 0);
  }
  if (filter.since !== undefined) {
    conditions.push(`${time} >= ?`);
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    conditions.push(`${time} < ?`);
    params.push(filter.until);
  }
  const itemIds = filter.itemIds;
  if (itemIds !== undefined) {
    if (itemIds.length === 0) return;
    conditions.push("i.item_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(itemIds));
  }
  const fileIds = filter.fileIds;
  if (fileIds !== undefined) {
    if (fileIds.length === 0) return;
    const column = filter.fileIdsFilterOnly === true ? "+i.file_id" : "i.file_id";
    conditions.push(`${column} IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(fileIds));
  }
  return { conditions, params };
}

/** specs/search-tool.md#evaluation */
function selectCandidates(db: DatabaseSync, filter: CandidateFilter): IndexItemRow[] {
  const where = candidateWhere(filter);
  if (where === undefined) return [];
  const { conditions, params } = where;
  const order = filter.newest ? "DESC" : "ASC";
  const byLine =
    filter.lineOrder === undefined
      ? ""
      : `, i.line ${filter.lineOrder}, i.item_id ${filter.lineOrder}`;
  const sql = `SELECT ${ITEM_COLUMNS} ${ITEM_JOINS} WHERE ${conditions.join(" AND ")} ORDER BY i.time ${order}${byLine} LIMIT ?`;
  params.push(filter.limit);
  const rows: IndexItemRow[] = [];
  for (const row of db.prepare(sql).all(...params)) {
    const item = itemRowOf(row);
    if (item !== undefined) rows.push(item);
  }
  return rows;
}

/** specs/search-tool.md#evaluation */
function selectCandidateIds(
  db: DatabaseSync,
  filter: CandidateFilter,
  after: number,
  upTo: number,
): number[] {
  const where = candidateWhere(filter, true);
  if (where === undefined) return [];
  const { conditions, params } = where;
  const ids: number[] = [];
  let sql: string;
  if (filter.fileIds === undefined || filter.fileIdsFilterOnly === true) {
    conditions.push("i.item_id > ? AND i.item_id <= ?");
    params.push(after, upTo);
    sql = `SELECT i.item_id FROM items AS i NOT INDEXED WHERE ${conditions.join(" AND ")} LIMIT ?`;
  } else {
    sql = `SELECT i.item_id FROM items AS i WHERE ${conditions.join(" AND ")} LIMIT ?`;
  }
  params.push(filter.limit);
  for (const row of db.prepare(sql).all(...params)) addItemId(ids, row);
  return ids;
}

function distinctFileIds(rows: readonly IndexItemRow[]): number[] {
  const ids = new Set<number>();
  for (const row of rows) ids.add(row.fileId);
  return [...ids].toSorted((one, other) => one - other);
}

/** specs/search-tool.md#coverage */
function selectFilesByIds(db: DatabaseSync, fileIds: readonly number[]): IndexFileRow[] {
  if (fileIds.length === 0) return [];
  return filesIn(db, "file_id", fileIds);
}

function filesIn(
  db: DatabaseSync,
  column: "path" | "file_id",
  values: readonly (string | number)[],
): IndexFileRow[] {
  const files: IndexFileRow[] = [];
  const statement = db.prepare(
    `SELECT * FROM files WHERE ${column} IN (SELECT value FROM json_each(?))`,
  );
  for (const row of statement.all(JSON.stringify(values))) {
    const file = fileRowOf(row);
    if (file !== undefined) files.push(file);
  }
  return files;
}

/** specs/session-index.md#schema */
function selectMatchIds(db: DatabaseSync, query: string, limit: number): number[] {
  const ids: number[] = [];
  const statement = db.prepare(
    "SELECT rowid AS item_id FROM item_text WHERE item_text MATCH ? LIMIT ?",
  );
  for (const row of statement.all(query, limit)) addItemId(ids, row);
  return ids;
}

/** specs/session-index.md#schema */
function selectMatchedIds(
  db: DatabaseSync,
  query: string,
  itemIds: readonly number[],
  probeByIdRows: number,
): Set<number> {
  const matched = new Set<number>();
  if (itemIds.length === 0) return matched;
  if (itemIds.length <= probeByIdRows) {
    // Why: up to a page of IDs, each is looked up in the trigram lists, at a cost per ID
    // that does not depend on how many items the index holds.
    const statement = db.prepare(
      "SELECT rowid AS item_id FROM item_text WHERE rowid IN (SELECT value FROM json_each(?)) AND item_text MATCH ?",
    );
    for (const row of statement.all(JSON.stringify(itemIds), query)) addItemId(matched, row);
    return matched;
  }
  // Why: many IDs are intersected by SQLite with the matches between the least and the
  // greatest in one statement, at a cost of the trigram lists rather than per ID.
  let least = Number.POSITIVE_INFINITY;
  let greatest = Number.NEGATIVE_INFINITY;
  for (const id of itemIds) {
    if (id < least) least = id;
    if (id > greatest) greatest = id;
  }
  const statement = db.prepare(
    "SELECT value AS item_id FROM json_each(?) WHERE value IN (SELECT rowid FROM item_text WHERE item_text MATCH ? AND rowid >= ? AND rowid <= ?)",
  );
  for (const row of statement.all(JSON.stringify(itemIds), query, least, greatest)) {
    addItemId(matched, row);
  }
  return matched;
}

function selectItemRow(
  db: DatabaseSync,
  fileId: number,
  entryId: string,
  part: string,
): IndexItemRow | undefined {
  const row = db
    .prepare(
      `SELECT ${ITEM_COLUMNS} ${ITEM_JOINS} WHERE i.file_id = ? AND e.entry_id = ? AND i.part = ?`,
    )
    .get(fileId, entryId, part);
  return itemRowOf(row);
}

/** specs/session-index.md#schema */
function selectPairedItem(
  db: DatabaseSync,
  fileId: number,
  callId: string,
  kind: ToolPairKind,
): IndexItemRow | undefined {
  const rows: IndexItemRow[] = [];
  const statement = db.prepare(
    `SELECT ${ITEM_COLUMNS} ${ITEM_JOINS} WHERE i.file_id = ? AND i.call_id = ? AND i.kind = ?`,
  );
  for (const row of statement.all(fileId, callId, kind)) {
    const item = itemRowOf(row);
    if (item !== undefined) rows.push(item);
  }
  return rows.toSorted(compareFileOrder)[0];
}

function itemRowOf(row: unknown): IndexItemRow | undefined {
  if (!isPlainObject(row)) return;
  const itemId = numberOf(row.item_id);
  const fileId = numberOf(row.file_id);
  const path = stringOf(row.path);
  const line = numberOf(row.line);
  const part = stringOf(row.part);
  const kind = stringOf(row.kind);
  const time = numberOf(row.time);
  const entryId = stringOf(row.entry_id);
  const offset = numberOf(row.offset);
  const bytes = numberOf(row.bytes);
  const lineage = numberOf(row.lineage);
  const consumed = numberOf(row.consumed);
  const tailHash = stringOf(row.tail_hash);
  if (
    itemId === undefined ||
    fileId === undefined ||
    path === undefined ||
    line === undefined ||
    part === undefined ||
    kind === undefined ||
    time === undefined ||
    entryId === undefined ||
    offset === undefined ||
    bytes === undefined ||
    lineage === undefined ||
    consumed === undefined ||
    tailHash === undefined
  ) {
    return;
  }
  return {
    itemId,
    fileId,
    path,
    line,
    part,
    kind,
    tool: stringOf(row.tool) ?? null,
    isError: numberOf(row.is_error) === 1,
    callId: stringOf(row.call_id) ?? null,
    time,
    entryId,
    offset,
    bytes,
    lineage: lineage === 1,
    consumed,
    tailHash,
  };
}

/** specs/session-transcript.md#transcript-order */
function compareFileOrder(a: IndexItemRow, b: IndexItemRow): number {
  if (a.line !== b.line) return a.line - b.line;
  return compareParts(partOf(a.part), partOf(b.part));
}

function partOf(part: string): string | undefined {
  return part === "" ? undefined : part;
}

function filterItems(rows: readonly IndexItemRow[], filter: ItemFilter): IndexItemRow[] {
  const kinds = filter.kinds;
  const tool = filter.tool === undefined ? undefined : asciiLower(filter.tool);
  const kept = rows.filter((row) => {
    if (filter.entryId !== undefined && row.entryId !== filter.entryId) return false;
    if (filter.part !== undefined && row.part !== filter.part) return false;
    if (kinds !== undefined && !kinds.includes(row.kind)) return false;
    if (tool !== undefined && row.tool !== tool) return false;
    if (
      filter.isError !== undefined &&
      (row.kind !== "tool_result" || row.isError !== filter.isError)
    ) {
      return false;
    }
    if (filter.since !== undefined && row.time < filter.since) return false;
    if (filter.until !== undefined && row.time >= filter.until) return false;
    if (filter.lineage === true && !row.lineage) return false;
    return true;
  });
  const limit = filter.limit;
  return limit === undefined ? kept : kept.slice(0, limit);
}

/** specs/search-tool.md#evaluation */
function selectTrigramIds(
  db: DatabaseSync,
  query: string,
  fileIds: readonly number[] | undefined,
): Set<number> {
  const ids = new Set<number>();
  if (fileIds === undefined) {
    for (const row of db
      .prepare("SELECT rowid AS item_id FROM item_text WHERE item_text MATCH ?")
      .all(query)) {
      addItemId(ids, row);
    }
    return ids;
  }
  if (fileIds.length === 0) return ids;
  const placeholders = fileIds.map(() => "?").join(", ");
  const searched = countItemsOfFiles(db, fileIds, placeholders);
  const sql =
    searched <= TRIGRAM_PROBE_LIMIT
      ? `SELECT rowid AS item_id FROM item_text WHERE item_text MATCH ? AND rowid IN (SELECT item_id FROM items WHERE file_id IN (${placeholders}))`
      : `SELECT t.rowid AS item_id FROM item_text t JOIN items i ON i.item_id = t.rowid WHERE t.item_text MATCH ? AND i.file_id IN (${placeholders})`;
  for (const row of db.prepare(sql).all(query, ...fileIds)) addItemId(ids, row);
  return ids;
}

function countItemsOfFiles(
  db: DatabaseSync,
  fileIds: readonly number[],
  placeholders: string,
): number {
  const row = db
    .prepare(`SELECT count(*) AS count FROM items WHERE file_id IN (${placeholders})`)
    .get(...fileIds);
  return isPlainObject(row) ? (numberOf(row.count) ?? 0) : 0;
}

function addItemId(ids: Set<number> | number[], row: unknown): void {
  if (!isPlainObject(row)) return;
  const itemId = numberOf(row.item_id);
  if (itemId === undefined) return;
  if (Array.isArray(ids)) ids.push(itemId);
  else ids.add(itemId);
}

/** specs/session-index.md#concurrent-access */
function setBusyTimeout(db: DatabaseSync, milliseconds: number): void {
  try {
    db.exec(`PRAGMA busy_timeout = ${milliseconds};`);
    // ast-grep-ignore: no-empty-catch -- the next statement reports a connection that refused it
  } catch {
    // Why: a connection that cannot take the setting is reported by the statement that follows.
  }
}

/** specs/session-index.md#catch-up, specs/session-index.md#schema */
function readRegion(path: string, from: number, to: number, limit: number): RegionRead | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
    // ast-grep-ignore: no-catch-return-silently -- specs/session-index.md#catch-up: a file that cannot be read has no catch-up, and no failure is reported for the read
  } catch {
    return;
  }
  const parts: Buffer[] = [];
  let scanned = 0;
  let cutAtLineFeed = false;
  try {
    let position = from;
    for (;;) {
      const want = Math.min(READ_CHUNK_BYTES, to - position);
      if (want <= 0) break;
      const chunk = Buffer.alloc(want);
      const read = readSync(fd, chunk, 0, want, position);
      if (read <= 0) break;
      const slice = chunk.subarray(0, read);
      const base = scanned;
      parts.push(slice);
      position += read;
      scanned += read;
      const lineFeed = slice.indexOf(0x0a);
      if (lineFeed >= 0 && base + lineFeed >= limit) {
        cutAtLineFeed = true;
        break;
      }
    }
    // ast-grep-ignore: no-catch-return-silently -- specs/session-index.md#catch-up: a file that cannot be read has no catch-up, and no failure is reported for the read
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
  const bytes = Buffer.concat(parts);
  return { bytes, consumed: consumedBytes(bytes, limit), cutAtLineFeed };
}

/** specs/session-index.md#catch-up */
function stampOf(path: string): FileStamp | undefined {
  const stat = statFile(path);
  if (stat === undefined || !stat.isFile()) return;
  return { size: stat.size, mtime: Math.floor(stat.mtimeMs) };
}

function statFile(path: string): Stats | undefined {
  try {
    return statSync(path);
    // ast-grep-ignore: no-catch-return-silently -- undefined reads as absent for every caller: specs/session-index.md#catch-up for catch-up, and tryOpen and the index prune treat the file as gone
  } catch {
    return;
  }
}

// specs/session-index.md#schema
// Why: a file that exists resolves whole, and a file that is gone resolves through its directory, so its rows are still found.
function sessionFilePath(path: string): string {
  const absolute = resolve(path);
  if (statFile(absolute) !== undefined) return realPath(absolute);
  return join(realPath(dirname(absolute)), basename(absolute));
}

/** specs/session-index.md#location; a path it cannot examine counts as absent, and a path that does not exist resolves as far as symbolic links let it. */
export const INDEX_PATH_IDENTITY: PathIdentity = {
  stat: statFile,
  resolveMissing: (path) => resolve(realPath(path)),
};

function readBytesAt(path: string, start: number, length: number): Buffer | undefined {
  if (length <= 0) return Buffer.alloc(0);
  let fd: number;
  try {
    fd = openSync(path, "r");
    // ast-grep-ignore: no-catch-return-silently -- probe: undefined means unreadable
  } catch {
    return;
  }
  try {
    return readAt(fd, start, length);
    // ast-grep-ignore: no-catch-return-silently -- probe: a range the file cannot hold (a corrupt index row) is unreadable
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
}

/** specs/session-index.md#schema */
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** specs/session-index.md#schema */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function stopped(options: CatchUpOptions): boolean {
  const aborted = options.aborted;
  if (aborted !== undefined && aborted()) return true;
  const deadline = options.deadline;
  if (deadline === undefined) return false;
  const now = options.now ?? Date.now;
  return now() >= deadline;
}

function catchUpOutcome(
  status: CatchUpStatus,
  bytesRead: number,
  transactions: number,
  reason?: string,
): CatchUpOutcome {
  return { status, reason, bytesRead, transactions };
}

function continuationOutcome(
  status: ContinuationOutcome["status"],
  reason?: string,
): ContinuationOutcome {
  return { status, reason };
}

/** specs/session-index.md#concurrent-access */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveTurn) => {
    setImmediate(resolveTurn);
  });
}

/** specs/session-index.md#concurrent-access */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

/** specs/session-index.md#failures */
function openFailure(error: unknown): TryOpen {
  if (isCorruptError(error)) return { kind: "corrupt", message: errorMessage(error) };
  return { kind: "unusable", reason: errorMessage(error) };
}

/** specs/session-index.md#failures */
function abandonOpen(db: DatabaseSync, error: unknown): TryOpen {
  rollbackQuietly(db);
  try {
    db.close();
    // ast-grep-ignore: no-empty-catch -- handle already unusable
  } catch {
    // Why: a handle that cannot be closed is already unusable.
  }
  return openFailure(error);
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
    // ast-grep-ignore: no-empty-catch -- no transaction open: SQLite rolled it back
  } catch {
    // Why: no transaction is open any more; SQLite rolled it back itself.
  }
}

// Why: SQLite's `last_insert_rowid()` is left over from an earlier insert, and the rowid an FTS5 insert leaves can exceed the range of a number, which a plain `run()` reports as an error.
function writable(db: DatabaseSync, sql: string): StatementSync {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function rowIdOf(result: { lastInsertRowid: number | bigint }): number {
  const id = result.lastInsertRowid;
  return typeof id === "bigint" ? Number(id) : id;
}

/** specs/session-index.md#failures */
function isSqliteError(error: unknown): boolean {
  if (!isPlainObject(error)) return false;
  if (typeof error.errcode === "number") return true;
  return error.code === "ERR_SQLITE_ERROR";
}
