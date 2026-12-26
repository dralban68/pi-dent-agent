import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { BootSnapshot } from "./engine.ts";
import { renderPluginCommand } from "./plugins.ts";
import { EndpointIdleReads, notifyEndpoint } from "./fleet-endpoint.ts";
import { isPluginAddress } from "./fleet-plugin.ts";
import { formatEnvelope, PluginInboxStore } from "./fleet-inbox.ts";
import { sessionStorePath } from "./session-index.ts";
import {
  errorCode,
  errorMessage,
  firstLine,
  isPlainObject,
  isPromiseLike,
  shortUuid,
} from "./util.ts";

// specs/fleet-tool.md, specs/session-store.md

export type FleetScope = "repo" | "machine" | "children";
export type FleetListFormat = "compact" | "full" | "json";
export type FleetDeliverMode = "steer" | "followUp";
export type FleetSessionState = "running" | "idle";
export type FleetTargetState = "running" | "idle";
export type FleetMessageStatus = "pending" | "delivered" | "rejected" | "unknown";

// specs/session-store.md#membership-lifecycle, specs/fleet-tool.md#parameter-schema
export type FleetCallerIdentity = "endpoint" | "child" | "foreign";

// specs/session-store.md#membership-lifecycle, specs/agent-tool.md#child-session
export type ChildRegistration = "registered" | "refused" | "own" | "closed";

// specs/session-store.md#membership-lifecycle, without the `pi-dent: ` prefix its channel adds
export function ownedElsewhereWarning(sessionId: string): string {
  return `session ${sessionId} is already owned by another live boot window; Fleet delivery to this session is disabled`;
}

// specs/agent-tool.md#child-session, without the `pi-dent: ` prefix its channel adds
export function ownSessionWarning(sessionId: string): string {
  return `session ${sessionId} is this boot window's own session; Fleet delivery to this session is disabled`;
}

export interface FleetTurnRecord {
  command: string;
  goal: string;
  files: string[];
  startedAt: number;
}

export interface FleetSessionRecord {
  sessionId: string;
  cwd: string;
  repoRoot?: string | undefined;
  state: FleetSessionState;
  updatedAt: number;
  turns: FleetTurnRecord[];
  ownerPid: number;
  ownerBoot?: string | undefined;
  ownerStarted: number;
  agentsDir?: string | undefined;
  // specs/session-store.md#membership-lifecycle
  hidden: boolean;
  // specs/session-store.md#membership-lifecycle
  parentSessionId?: string | undefined;
}

export interface FleetEndpoint {
  sessionId: string;
  // specs/agent-tool.md#child-session
  agentsDir?: string | undefined;
  cwd(): string;
  isIdle(): boolean;
  abortTurn(): void;
  // specs/session-store.md#delivery
  deliverTurn(text: string, mode: FleetDeliverMode): void | Promise<void>;
  runBuiltinCommand?: ((name: string, args: string) => boolean) | undefined;
  // specs/fleet-tool.md#query
  notify?: ((message: string) => void) | undefined;
  runQuery?:
    | ((query: {
        correlationId: string;
        senderSessionId: string;
        subject?: string | undefined;
        body: string;
      }) => Promise<{ text: string; isError: boolean }>)
    | undefined;
}

// specs/session-store.md#location
const STORE_FORMAT_VERSION = 2;
// specs/session-store.md#session-records, specs/session-store.md#messages
const STORE_SCHEMA = `
	CREATE TABLE fleet_sessions (
		session_id TEXT PRIMARY KEY,
		cwd TEXT NOT NULL,
		repo_root TEXT,
		state TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		turns_json TEXT NOT NULL,
		owner_pid INTEGER NOT NULL,
		owner_boot TEXT,
		owner_started INTEGER NOT NULL,
		agents_dir TEXT,
		-- 1 for a hidden record: an address for a waited-query reply (specs/session-store.md#membership-lifecycle).
		hidden INTEGER NOT NULL,
		-- The dispatching session of a child session record; NULL for a fleet session.
		parent_session_id TEXT
	);
	CREATE TABLE fleet_messages (
		message_id INTEGER PRIMARY KEY AUTOINCREMENT,
		sender_session_id TEXT NOT NULL,
		target_session_id TEXT NOT NULL,
		boot_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		subject TEXT,
		body TEXT NOT NULL,
		deliver TEXT NOT NULL,
		abort INTEGER NOT NULL,
		correlation_id TEXT,
		status TEXT NOT NULL,
		rejection_reason TEXT,
		created_at INTEGER NOT NULL,
		delivered_at INTEGER,
		deliver_text TEXT
	);
`;

function integerColumn(row: Record<string, SQLOutputValue>, column: string): number {
  const value = row[column];
  if (typeof value === "number") return value;
  throw new Error(`session store column ${column} holds no integer`);
}

const BUILTIN_COMMANDS = new Set(["compact", "abort"]);
const MAX_TURNS = 5;
// specs/session-store.md#membership-lifecycle
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 2000;
const POLL_INTERVAL_MS = 250;
// specs/fleet-tool.md#query
const QUERY_REPLY_PREFIX = /^\[Fleet query reply correlationId=([^\]]+)\]\n/;

// Why: a recycled pid must not pass as this process's owner, so owners are compared by start time.
const PROCESS_STARTED_MS = Date.now() - Math.round(process.uptime() * 1000);

// specs/session-store.md#delivery
function deliveryFailedReason(error: unknown): string {
  return `delivery failed: ${errorMessage(error)}`;
}

// specs/session-store.md#membership-lifecycle
const liveBootWindows = new Map<string, number>();
const closedBootWindows = new Set<string>();

function trackBootWindow(bootId: string): void {
  liveBootWindows.set(bootId, (liveBootWindows.get(bootId) ?? 0) + 1);
  closedBootWindows.delete(bootId);
}

function untrackBootWindow(bootId: string): void {
  const live = (liveBootWindows.get(bootId) ?? 0) - 1;
  if (live <= 0) {
    liveBootWindows.delete(bootId);
    closedBootWindows.add(bootId);
    return;
  }
  liveBootWindows.set(bootId, live);
}

// specs/session-store.md#membership-lifecycle
function bootLockName(bootId: string): string {
  return `pi-dent-fleet-boot:${bootId}`;
}

// Why: the lock manager grants an uncontended request before `request` returns, so the lock is held before any record is written.
function holdBootLock(bootId: string, onFailure: (error: unknown) => void): () => void {
  let release = (): void => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  try {
    navigator.locks.request(bootLockName(bootId), { mode: "shared" }, () => held).catch(onFailure);
  } catch (error) {
    onFailure(error);
  }
  return release;
}

function bootLockIsFree(bootId: string): Promise<boolean> {
  return navigator.locks.request(
    bootLockName(bootId),
    { ifAvailable: true },
    (lock) => lock !== null,
  );
}

// specs/session-store.md#membership-lifecycle
function bootLockHeldWarning(bootId: string, error: unknown): string {
  return `pi-dent: Fleet boot lock ${bootLockName(bootId)} could not be held: ${errorMessage(error)}; this session may vanish from the fleet`;
}

// specs/session-store.md#membership-lifecycle
function bootLockCheckWarning(bootId: string, error: unknown): string {
  return `pi-dent: Fleet boot lock ${bootLockName(bootId)} could not be checked: ${errorMessage(error)}; records of other threads' boot windows are kept until a check succeeds`;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Why: EPERM means the process exists but is not ours; any other error means it is gone.
    return errorCode(error) === "EPERM";
  }
}

// specs/session-store.md#session-records. Not cached: a `git init` after an earlier write is picked up.
export function resolveRepoRoot(cwd: string): string | undefined {
  let current = resolve(cwd);
  while (true) {
    const dotGit = join(current, ".git");
    try {
      const stat = statSync(dotGit);
      if (stat.isDirectory()) {
        return realpathSync(current);
      }
      if (stat.isFile()) {
        const raw = readFileSync(dotGit, "utf8").trim();
        const match = /^gitdir:\s*(.+)$/i.exec(raw);
        if (match?.[1]) {
          const gitDir = resolve(current, match[1].trim());
          const commonFile = join(gitDir, "commondir");
          if (existsSync(commonFile)) {
            const commonRel = readFileSync(commonFile, "utf8").trim();
            const commonGitDir = resolve(gitDir, commonRel);
            return realpathSync(dirname(commonGitDir));
          }
        }
        // specs/fleet-tool.md#list
        return realpathSync(current);
      }
      // ast-grep-ignore: no-empty-catch -- probe: an unreadable ancestor is not the root
    } catch {}
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

interface StoredMessageRow {
  message_id: number;
  sender_session_id: string;
  target_session_id: string;
  boot_id: string;
  kind: "send" | "query";
  subject: string | null;
  body: string;
  deliver: FleetDeliverMode;
  abort: number;
  correlation_id: string | null;
  status: "pending" | "delivered" | "rejected";
  rejection_reason: string | null;
  created_at: number;
  delivered_at: number | null;
  deliver_text: string | null;
}

function toMessageRow(row: Record<string, SQLOutputValue>): StoredMessageRow {
  return {
    message_id: typeof row.message_id === "number" ? row.message_id : Number(row.message_id),
    sender_session_id: typeof row.sender_session_id === "string" ? row.sender_session_id : "",
    target_session_id: typeof row.target_session_id === "string" ? row.target_session_id : "",
    boot_id: typeof row.boot_id === "string" ? row.boot_id : "",
    kind: row.kind === "query" ? "query" : "send",
    subject: typeof row.subject === "string" ? row.subject : null,
    body: typeof row.body === "string" ? row.body : "",
    deliver: row.deliver === "steer" ? "steer" : "followUp",
    abort: typeof row.abort === "number" ? row.abort : 0,
    correlation_id: typeof row.correlation_id === "string" ? row.correlation_id : null,
    status:
      row.status === "delivered" ? "delivered" : row.status === "rejected" ? "rejected" : "pending",
    rejection_reason: typeof row.rejection_reason === "string" ? row.rejection_reason : null,
    created_at: typeof row.created_at === "number" ? row.created_at : 0,
    delivered_at: typeof row.delivered_at === "number" ? row.delivered_at : null,
    deliver_text: typeof row.deliver_text === "string" ? row.deliver_text : null,
  };
}

const SESSION_COLUMNS =
  "session_id, cwd, repo_root, state, updated_at, turns_json, owner_pid, owner_boot, owner_started, agents_dir, hidden, parent_session_id";

type PreparedDelivery =
  | { kind: "turn"; text: string }
  | { kind: "builtin"; name: string; args: string }
  | { kind: "rejected"; reason: string };

// specs/fleet-tool.md#waited-query
interface QueryWaiter {
  correlationId: string;
  queryMessageId: number;
  targetSessionId: string;
  settled: boolean;
  resolve(text: string): void;
  reject(error: Error): void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

type QueryWaiterOutcome = { reply: string } | { reason: string };

interface QueuedQuery {
  messageId: number;
  correlationId: string;
  target: string;
  state: FleetTargetState;
}

export class FleetCoordinator {
  readonly dbPath: string;
  readonly bootId: string;
  private readonly boot: BootSnapshot;
  private readonly db: DatabaseSync;
  readonly plugins: PluginInboxStore;
  private readonly endpoints = new Map<string, FleetEndpoint>();
  // specs/session-store.md#membership-lifecycle
  private readonly childEndpoints = new Map<string, FleetEndpoint>();
  // specs/fleet-tool.md#parameter-schema
  private readonly refusedChildren = new Set<string>();
  // specs/fleet-tool.md#waited-query
  private readonly hiddenOwned = new Set<string>();
  // specs/session-store.md#membership-lifecycle
  private readonly mainSessionIds = new Set<string>();
  private readonly deliveringFollowUp = new Set<string>();
  private readonly turnStarted = new Set<string>();
  private readonly inFlightMessages = new Set<number>();
  private readonly abortRequested = new Set<number>();
  private readonly inFlightQueries = new Map<
    string,
    Set<{
      correlationId: string;
      row: StoredMessageRow;
      endpoint: FleetEndpoint;
      replied: boolean;
    }>
  >();
  // specs/fleet-tool.md#waited-query
  private readonly queryWaiters = new Map<string, Map<string, QueryWaiter>>();
  private pollTimer: NodeJS.Timeout | undefined;
  private lastSweep = 0;
  private closed = false;
  private releaseBootLock: () => void = () => {};
  private bootLockWarning: string | undefined;
  // specs/session-store.md#membership-lifecycle
  private checkFailureReported = false;
  // specs/session-store.md#session-records
  private readonly idleReads = new EndpointIdleReads();
  private heldWarnings: string[] = [];
  private reaping: Promise<void> | undefined;

  constructor(
    boot: BootSnapshot,
    opts: { dbPath?: string | undefined; bootId?: string | undefined } = {},
  ) {
    this.boot = boot;
    this.bootId = opts.bootId ?? shortUuid();
    this.dbPath = opts.dbPath || sessionStorePath();
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.plugins = new PluginInboxStore(this.db, (write) => this.writeTransaction(write));
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.openFormat();
      // specs/session-store.md#location: after the version check, so a file of another format is left unchanged.
      this.db.exec("PRAGMA journal_mode = WAL;");
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.releaseBootLock = holdBootLock(this.bootId, (error) => {
      const warning = bootLockHeldWarning(this.bootId, error);
      this.bootLockWarning = warning;
      for (const endpoint of this.endpoints.values()) notifyEndpoint(endpoint, warning);
    });
    this.purgeAncientRows();
    trackBootWindow(this.bootId);
    this.sweepDeadOwners();
  }

  // specs/session-store.md#location
  private openFormat(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const versionRow = this.db.prepare("PRAGMA user_version").get();
      const version = typeof versionRow?.user_version === "number" ? versionRow.user_version : 0;
      const tables = this.db
        .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'")
        .get();
      if (version === 0 && tables?.n === 0) {
        this.db.exec(STORE_SCHEMA);
        this.db.exec(`PRAGMA user_version = ${STORE_FORMAT_VERSION};`);
      } else if (version !== STORE_FORMAT_VERSION) {
        throw new Error(`unsupported session store version ${version}`);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private purgeAncientRows(): void {
    const cutoff = Date.now() - RETENTION_MS;
    this.db.prepare("DELETE FROM fleet_messages WHERE created_at < ?").run(cutoff);
  }

  // specs/session-store.md#membership-lifecycle
  registerEndpoint(endpoint: FleetEndpoint, initialState: FleetSessionState = "idle"): boolean {
    this.markMainSession(endpoint.sessionId);
    if (this.closed) return false;
    const claimed = this.claimRecord(() => {
      const existing = this.getSession(endpoint.sessionId);
      if (this.ownedElsewhere(existing)) {
        return false;
      }
      if (initialState === "idle") {
        this.deliveringFollowUp.delete(endpoint.sessionId);
        this.turnStarted.delete(endpoint.sessionId);
      }
      this.upsertSessionRow({
        sessionId: endpoint.sessionId,
        cwd: endpoint.cwd(),
        state: initialState,
        agentsDir: endpoint.agentsDir,
      });
      this.endpoints.set(endpoint.sessionId, endpoint);
      return true;
    });
    if (!claimed) return false;
    if (this.bootLockWarning !== undefined) notifyEndpoint(endpoint, this.bootLockWarning);
    for (const warning of this.heldWarnings.splice(0)) notifyEndpoint(endpoint, warning);
    this.ensurePollLoop();
    this.drainForTarget(endpoint.sessionId);
    return true;
  }

  // specs/session-store.md#membership-lifecycle
  private claimRecord(claim: () => boolean): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    let claimed = false;
    try {
      claimed = claim();
      this.db.exec(claimed ? "COMMIT" : "ROLLBACK");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `claim failed (${errorMessage(error)}) and its rollback failed`,
        );
      }
      throw error;
    }
    return claimed;
  }

  private writeTransaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
        // ast-grep-ignore: no-empty-catch -- rollback of a failed transaction whose error is rethrown
      } catch {}
      throw error;
    }
  }

  // specs/session-store.md#membership-lifecycle
  private ownedElsewhere(existing: FleetSessionRecord | undefined): boolean {
    return (
      existing !== undefined &&
      existing.ownerBoot !== undefined &&
      existing.ownerBoot !== this.bootId &&
      !this.ownerIsGone(existing)
    );
  }

  // specs/session-store.md#membership-lifecycle
  registerChild(parentSessionId: string, endpoint: FleetEndpoint, task: string): ChildRegistration {
    if (this.closed) return "closed";
    // specs/agent-tool.md#child-session
    if (this.mainSessionIds.has(endpoint.sessionId) || this.endpoints.has(endpoint.sessionId)) {
      return "own";
    }
    const claimed = this.claimRecord(() => {
      const existing = this.getSessionIncludingHidden(endpoint.sessionId);
      if (this.ownedElsewhere(existing)) {
        return false;
      }
      // specs/session-store.md#membership-lifecycle
      this.upsertSessionRow({
        sessionId: endpoint.sessionId,
        cwd: endpoint.cwd(),
        state: "running",
        turns: [{ command: firstLine(task), goal: "", files: [], startedAt: Date.now() }],
        agentsDir: endpoint.agentsDir,
        parentSessionId,
      });
      return true;
    });
    if (!claimed) {
      // specs/fleet-tool.md#parameter-schema
      this.refusedChildren.add(endpoint.sessionId);
      return "refused";
    }
    // specs/agent-tool.md#child-session: held only once the record is committed.
    this.childEndpoints.set(endpoint.sessionId, endpoint);
    this.refusedChildren.delete(endpoint.sessionId);
    // specs/fleet-tool.md#waited-query
    this.hiddenOwned.delete(endpoint.sessionId);
    this.ensurePollLoop();
    this.drainForTarget(endpoint.sessionId);
    return "registered";
  }

  // specs/session-store.md#membership-lifecycle
  unregisterChild(sessionId: string): void {
    this.refusedChildren.delete(sessionId);
    if (!this.childEndpoints.delete(sessionId)) return;
    this.deliveringFollowUp.delete(sessionId);
    this.turnStarted.delete(sessionId);
    this.failSessionWaiters(sessionId, "cancelled");
    this.cancelInFlightQueries(sessionId);
    if (this.closed) return;
    this.deleteSession(sessionId, "target session ended before delivery");
    this.stopPollLoopIfIdle();
  }

  private cancelInFlightQueries(sessionId: string): void {
    const inFlight = this.inFlightQueries.get(sessionId);
    if (!inFlight || inFlight.size === 0) return;
    this.inFlightQueries.delete(sessionId);
    for (const query of inFlight) {
      if (query.replied) continue;
      query.replied = true;
      try {
        this.replyToSender(
          query.endpoint,
          query.correlationId,
          query.row,
          "Query cancelled: the target session ended or reloaded.",
        );
      } catch (error) {
        // specs/fleet-tool.md#query
        this.reportReplyFailure(query.endpoint, query.row, error);
      }
    }
  }

  // specs/fleet-tool.md#query
  private reportReplyFailure(endpoint: FleetEndpoint, row: StoredMessageRow, error: unknown): void {
    try {
      endpoint.notify?.(
        `pi-dent: Fleet query reply to ${row.sender_session_id} failed: ${errorMessage(error)}`,
      );
      // ast-grep-ignore: no-empty-catch -- specs/AGENTS.md nothing-silent exemption: failed host notify
    } catch {
      // specs/fleet-tool.md#query
    }
  }

  // specs/session-store.md#membership-lifecycle
  markMainSession(sessionId: string): void {
    this.mainSessionIds.add(sessionId);
  }

  // specs/session-store.md#membership-lifecycle
  private detachEndpoint(sessionId: string): boolean {
    this.cancelInFlightQueries(sessionId);
    if (!this.endpoints.delete(sessionId)) return false;
    this.deliveringFollowUp.delete(sessionId);
    this.turnStarted.delete(sessionId);
    return !this.closed;
  }

  unregisterEndpoint(sessionId: string): void {
    this.mainSessionIds.delete(sessionId);
    if (!this.detachEndpoint(sessionId)) return;
    this.deleteSession(sessionId, "target session ended before delivery");
    this.stopPollLoopIfIdle();
  }

  // specs/session-store.md#membership-lifecycle
  releaseEndpointForReload(sessionId: string): void {
    if (!this.detachEndpoint(sessionId)) return;
    this.db
      .prepare(
        "UPDATE fleet_sessions SET state = 'idle', owner_boot = NULL, updated_at = ? WHERE session_id = ? AND owner_boot = ?",
      )
      .run(Date.now(), sessionId, this.bootId);
    this.stopPollLoopIfIdle();
  }

  // specs/session-store.md#membership-lifecycle, specs/fleet-tool.md#plugin-address: plugin rows are kept
  clearBootWindow(opts: { keepPending?: boolean } = {}): void {
    if (this.closed) return;
    // specs/session-store.md#membership-lifecycle
    this.releaseChildSessions();
    const sql = opts.keepPending
      ? "DELETE FROM fleet_messages WHERE boot_id = ? AND status != 'pending' AND substr(sender_session_id, 1, 7) <> 'plugin:' AND substr(target_session_id, 1, 7) <> 'plugin:'"
      : "DELETE FROM fleet_messages WHERE boot_id = ? AND substr(sender_session_id, 1, 7) <> 'plugin:' AND substr(target_session_id, 1, 7) <> 'plugin:'";
    this.db.prepare(sql).run(this.bootId);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private releaseChildSessions(): void {
    for (const sessionId of this.childEndpoints.keys()) {
      this.unregisterChild(sessionId);
    }
  }

  close(opts: { keepPending?: boolean } = {}): void {
    for (const sessionId of this.inFlightQueries.keys()) {
      this.cancelInFlightQueries(sessionId);
    }
    for (const sessionId of this.queryWaiters.keys()) {
      this.failSessionWaiters(sessionId, "cancelled");
    }
    this.clearBootWindow(opts);
    if (this.closed) return;
    this.closed = true;
    untrackBootWindow(this.bootId);
    try {
      this.db.close();
      // ast-grep-ignore: no-empty-catch -- teardown: database close at shutdown
    } catch {}
    this.releaseBootLock();
  }

  upsertSession(input: {
    sessionId: string;
    cwd: string;
    state: FleetSessionState;
    turns?: FleetTurnRecord[] | undefined;
  }): void {
    if (this.closed) return;
    if (input.state === "idle") {
      this.deliveringFollowUp.delete(input.sessionId);
      this.turnStarted.delete(input.sessionId);
    }
    this.upsertSessionRow(input);
    if (input.state === "idle") {
      this.drainForTarget(input.sessionId);
    }
  }

  private upsertSessionRow(input: {
    sessionId: string;
    cwd: string;
    state: FleetSessionState;
    turns?: FleetTurnRecord[] | undefined;
    agentsDir?: string | undefined;
    // specs/fleet-tool.md#waited-query
    hidden?: boolean | undefined;
    // specs/session-store.md#membership-lifecycle
    parentSessionId?: string | undefined;
  }): void {
    const existing = this.getSessionIncludingHidden(input.sessionId);
    const agentsDir =
      input.agentsDir ?? this.endpointFor(input.sessionId)?.agentsDir ?? existing?.agentsDir;
    const cwd = resolve(input.cwd);
    const repoRoot = resolveRepoRoot(cwd);
    const turns = (input.turns ?? existing?.turns ?? []).slice(-MAX_TURNS);
    this.db
      .prepare(
        `INSERT INTO fleet_sessions (${SESSION_COLUMNS})
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(session_id) DO UPDATE SET
				   cwd = excluded.cwd,
				   repo_root = excluded.repo_root,
				   state = excluded.state,
				   updated_at = excluded.updated_at,
				   turns_json = excluded.turns_json,
				   owner_pid = excluded.owner_pid,
				   owner_boot = excluded.owner_boot,
				   owner_started = excluded.owner_started,
				   agents_dir = excluded.agents_dir,
				   hidden = excluded.hidden,
				   parent_session_id = excluded.parent_session_id`,
      )
      .run(
        input.sessionId,
        cwd,
        repoRoot ?? null,
        input.state,
        Date.now(),
        JSON.stringify(turns),
        process.pid,
        this.bootId,
        PROCESS_STARTED_MS,
        agentsDir ?? null,
        input.hidden === true ? 1 : 0,
        // specs/session-store.md#session-records
        input.parentSessionId ?? null,
      );
  }

  // specs/session-store.md#session-records, specs/session-store.md#membership-lifecycle
  // Why: a turn is tracked apart from state: the host already reports a run when the user message that starts the turn arrives.
  recordTurnStart(sessionId: string, cwd: string, command: string, goal = ""): void {
    if (!this.endpoints.has(sessionId)) return;
    const existing = this.getSession(sessionId);
    const alreadyInTurn = this.turnStarted.has(sessionId);
    const turns = alreadyInTurn
      ? (existing?.turns ?? [])
      : [
          ...(existing?.turns ?? []),
          {
            command: firstLine(command),
            goal: firstLine(goal),
            files: [],
            startedAt: Date.now(),
          },
        ].slice(-MAX_TURNS);
    this.turnStarted.add(sessionId);
    // specs/session-store.md#delivery
    this.deliveringFollowUp.delete(sessionId);
    this.upsertSession({ sessionId, cwd, state: "running", turns });
  }

  // specs/session-store.md#delivery
  recordChildTurnStart(sessionId: string): void {
    if (!this.childEndpoints.has(sessionId)) return;
    this.deliveringFollowUp.delete(sessionId);
  }

  // specs/session-store.md#session-records
  private latestTurn(
    sessionId: string,
  ): { record: FleetSessionRecord; turns: FleetTurnRecord[]; last: FleetTurnRecord } | undefined {
    if (!this.endpoints.has(sessionId)) return undefined;
    const record = this.getSession(sessionId);
    if (record === undefined || record.turns.length === 0) return undefined;
    const turns = [...record.turns];
    const last = turns[turns.length - 1];
    if (last === undefined) return undefined;
    return { record, turns, last };
  }

  recordTurnGoal(sessionId: string, goal: string): void {
    const current = this.latestTurn(sessionId);
    if (current === undefined) return;
    const { record, turns, last } = current;
    if (last.goal === "" && goal.trim() !== "") {
      turns[turns.length - 1] = { ...last, goal: firstLine(goal.trim()) };
      this.upsertSession({
        sessionId,
        cwd: record.cwd,
        state: record.state,
        turns,
      });
    }
  }

  recordTurnFile(sessionId: string, filePath: string): void {
    const current = this.latestTurn(sessionId);
    if (current === undefined) return;
    const { record, turns, last } = current;
    if (!last.files.includes(filePath)) {
      turns[turns.length - 1] = { ...last, files: [...last.files, filePath] };
      this.upsertSession({
        sessionId,
        cwd: record.cwd,
        state: record.state,
        turns,
      });
    }
  }

  recordTurnEnd(sessionId: string): void {
    if (this.childEndpoints.has(sessionId)) {
      this.deliveringFollowUp.delete(sessionId);
      this.drainForTarget(sessionId);
      return;
    }
    if (!this.endpoints.has(sessionId)) return;
    const existing = this.getSession(sessionId);
    if (!existing) return;
    this.upsertSession({
      sessionId,
      cwd: existing.cwd,
      state: "idle",
      turns: existing.turns,
    });
  }

  // specs/session-store.md#membership-lifecycle, specs/fleet-tool.md#parameter-schema
  classifyCaller(sessionId: string): FleetCallerIdentity {
    if (this.endpoints.has(sessionId)) return "endpoint";
    // specs/session-store.md#membership-lifecycle, specs/fleet-tool.md#parameter-schema
    if (this.childEndpoints.has(sessionId) || this.refusedChildren.has(sessionId)) return "child";
    if (this.getSession(sessionId) === undefined) {
      return this.mainSessionIds.has(sessionId) ? "foreign" : "child";
    }
    return "foreign";
  }

  // specs/session-store.md#membership-lifecycle
  getSession(sessionId: string): FleetSessionRecord | undefined {
    return this.selectSession(sessionId, { includeHidden: false });
  }

  private getSessionIncludingHidden(sessionId: string): FleetSessionRecord | undefined {
    return this.selectSession(sessionId, { includeHidden: true });
  }

  private selectSession(
    sessionId: string,
    opts: { includeHidden: boolean },
  ): FleetSessionRecord | undefined {
    if (this.closed) return undefined;
    const filter = opts.includeHidden ? "" : " AND hidden = 0";
    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM fleet_sessions WHERE session_id = ?${filter}`)
      .get(sessionId);
    return row ? this.hydrateSession(row) : undefined;
  }

  // specs/fleet-tool.md#list
  listSessions(
    scope: FleetScope,
    callerCwd: string,
    callerSessionId?: string,
  ): FleetSessionRecord[] {
    if (this.closed) return [];
    const rows = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM fleet_sessions`).all();
    // specs/session-store.md#membership-lifecycle
    let sessions = rows
      .map((row) => this.hydrateSession(row))
      .filter((s) => !s.hidden && !this.isGone(s));
    if (scope === "children") {
      // specs/fleet-tool.md#list
      sessions = sessions.filter(
        (session) =>
          session.parentSessionId !== undefined && this.isTargetCandidate(session, callerSessionId),
      );
    } else {
      // specs/fleet-tool.md#list and specs/fleet-tool.md#result
      sessions = sessions.filter((session) => session.parentSessionId === undefined);
      if (scope === "repo") {
        const callerRepo = resolveRepoRoot(callerCwd);
        const normalizedCallerCwd = resolve(callerCwd);
        sessions = sessions.filter((session) =>
          callerRepo === undefined
            ? session.cwd === normalizedCallerCwd
            : session.repoRoot === callerRepo,
        );
      }
    }
    sessions.sort((a, b) => {
      if (a.state !== b.state) return a.state === "running" ? -1 : 1;
      return a.sessionId.localeCompare(b.sessionId);
    });
    return sessions;
  }

  // specs/fleet-tool.md#parameter-schema
  private isTargetCandidate(
    session: FleetSessionRecord,
    callerSessionId: string | undefined,
  ): boolean {
    if (session.parentSessionId === undefined) return true;
    return callerSessionId !== undefined && session.parentSessionId === callerSessionId;
  }

  // specs/fleet-tool.md#parameter-schema, specs/session-store.md#membership-lifecycle
  resolveRecipient(
    rawTarget: string,
    callerSessionId?: string,
  ): { session: FleetSessionRecord } | { error: string } {
    if (this.closed) return { error: "fleet store is closed" };
    const target = rawTarget.trim();
    // specs/fleet-tool.md#parameter-schema: callers reject an empty target first, so "" here is a target no session ID extends.
    if (target === "") return { error: 'unknown target session ""' };
    const exact = this.getSession(target);
    if (exact && !this.reapIfGone(exact) && this.isTargetCandidate(exact, callerSessionId)) {
      return { session: exact };
    }
    const escaped = target.replace(/[\\%_]/g, "\\$&");
    const rows = this.db
      .prepare(
        `SELECT ${SESSION_COLUMNS} FROM fleet_sessions WHERE session_id LIKE ? ESCAPE '\\' AND hidden = 0`,
      )
      .all(`${escaped}%`);
    const matches = rows
      .map((row) => this.hydrateSession(row))
      .filter(
        (s) =>
          s.sessionId.startsWith(target) &&
          this.isTargetCandidate(s, callerSessionId) &&
          !this.reapIfGone(s),
      );
    if (matches.length === 1) {
      const session = matches[0];
      if (session === undefined) return { error: "target session disappeared" };
      return { session };
    }
    if (matches.length > 1) {
      // specs/fleet-tool.md#list
      const ids = matches.map((m) => m.sessionId);
      ids.sort((a, b) => a.localeCompare(b));
      return {
        error: `ambiguous target prefix "${target}" matches ${ids.join(", ")}`,
      };
    }
    return { error: `unknown target session "${target}"` };
  }

  // specs/fleet-tool.md#delivery-modes
  enqueueSend(input: {
    senderSessionId: string;
    target: FleetSessionRecord;
    subject?: string | undefined;
    body: string;
    deliver: FleetDeliverMode;
    abort: boolean;
    // specs/session-store.md#messages
    bootId?: string | undefined;
  }): {
    messageId: number;
    target: string;
    state: FleetTargetState;
    status: "pending" | "delivered" | "rejected";
    rejectionReason?: string | undefined;
  } {
    const state = this.targetStateOf(input.target);
    const deliverText = input.body.startsWith("/")
      ? null
      : formatEnvelope(input.senderSessionId, input.subject, input.body);
    // specs/session-store.md#membership-lifecycle
    const { messageId, pending } = this.writeTransaction(() => {
      const stillThere = this.hasSessionRecord(input.target.sessionId);
      const result = this.db
        .prepare(
          `INSERT INTO fleet_messages
				 (sender_session_id, target_session_id, boot_id, kind, subject, body, deliver, abort, correlation_id, status, rejection_reason, created_at, delivered_at, deliver_text)
				 VALUES (?, ?, ?, 'send', ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?)`,
        )
        .run(
          input.senderSessionId,
          input.target.sessionId,
          input.bootId ?? this.bootId,
          input.subject ?? null,
          input.body,
          input.deliver,
          input.abort ? 1 : 0,
          stillThere ? "pending" : "rejected",
          stillThere ? null : "target session ended before delivery",
          Date.now(),
          deliverText,
        );
      return { messageId: Number(result.lastInsertRowid), pending: stillThere };
    });
    if (pending) this.drainForTarget(input.target.sessionId);
    const current = this.getMessageById(messageId);
    return {
      messageId,
      target: input.target.sessionId,
      state,
      status: current?.status ?? "pending",
      rejectionReason: current?.rejection_reason ?? undefined,
    };
  }

  // specs/fleet-tool.md#query
  enqueueQuery(input: {
    senderSessionId: string;
    target: FleetSessionRecord;
    subject?: string | undefined;
    body: string;
    // Why: queryAndWait must know the correlation ID before the row exists.
    correlationId?: string | undefined;
  }): QueuedQuery {
    const state = this.targetStateOf(input.target);
    const correlationId = input.correlationId ?? `q-${shortUuid()}`;
    // specs/session-store.md#membership-lifecycle
    const { messageId, pending } = this.writeTransaction(() => {
      const stillThere = this.hasSessionRecord(input.target.sessionId);
      const result = this.db
        .prepare(
          `INSERT INTO fleet_messages
				 (sender_session_id, target_session_id, boot_id, kind, subject, body, deliver, abort, correlation_id, status, rejection_reason, created_at, delivered_at, deliver_text)
				 VALUES (?, ?, ?, 'query', ?, ?, 'followUp', 0, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          input.senderSessionId,
          input.target.sessionId,
          this.bootId,
          input.subject ?? null,
          input.body,
          correlationId,
          stillThere ? "pending" : "rejected",
          stillThere ? null : "target session ended before delivery",
          Date.now(),
        );
      return { messageId: Number(result.lastInsertRowid), pending: stillThere };
    });
    if (pending) this.drainForTarget(input.target.sessionId);
    return {
      messageId,
      correlationId,
      target: input.target.sessionId,
      state,
    };
  }

  // specs/fleet-tool.md#waited-query, specs/session-store.md#membership-lifecycle
  queryAndWait(input: {
    senderSessionId: string;
    cwd: string;
    target: FleetSessionRecord;
    subject?: string | undefined;
    body: string;
    signal?: AbortSignal | undefined;
  }): QueuedQuery & { reply: Promise<string> } {
    // specs/fleet-tool.md#waited-query
    if (this.refusedChildren.has(input.senderSessionId)) {
      throw new Error(`session ${input.senderSessionId} is owned by another live boot window`);
    }
    this.ensureWaitAddress(input.senderSessionId, input.cwd);
    const correlationId = `q-${shortUuid()}`;
    let resolveReply: (text: string) => void = () => {};
    let rejectReply: (error: Error) => void = () => {};
    const reply = new Promise<string>((resolveReplyFn, rejectReplyFn) => {
      resolveReply = resolveReplyFn;
      rejectReply = rejectReplyFn;
    });
    const waiter: QueryWaiter = {
      correlationId,
      queryMessageId: 0,
      targetSessionId: input.target.sessionId,
      settled: false,
      resolve: resolveReply,
      reject: rejectReply,
      signal: input.signal,
      onAbort: undefined,
    };
    let byCorrelation = this.queryWaiters.get(input.senderSessionId);
    if (!byCorrelation) {
      byCorrelation = new Map();
      this.queryWaiters.set(input.senderSessionId, byCorrelation);
    }
    byCorrelation.set(correlationId, waiter);
    this.ensurePollLoop();
    let queued: QueuedQuery;
    try {
      queued = this.enqueueQuery({
        senderSessionId: input.senderSessionId,
        target: input.target,
        subject: input.subject,
        body: input.body,
        correlationId,
      });
    } catch (error) {
      this.abandonWaiter(input.senderSessionId, waiter);
      throw error;
    }
    waiter.queryMessageId = queued.messageId;
    // specs/session-store.md#membership-lifecycle
    const enqueued = this.getMessageById(waiter.queryMessageId);
    if (enqueued?.status === "rejected") {
      this.settleWaiter(input.senderSessionId, waiter, {
        reason: enqueued.rejection_reason ?? "query rejected",
      });
    }
    const sessionId = input.senderSessionId;
    const onAbort = (): void => {
      this.settleWaiter(sessionId, waiter, { reason: "cancelled" });
    };
    if (input.signal?.aborted === true) {
      onAbort();
    } else if (input.signal !== undefined && !waiter.settled) {
      waiter.onAbort = onAbort;
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
    return {
      messageId: queued.messageId,
      correlationId,
      target: queued.target,
      state: queued.state,
      reply,
    };
  }

  // specs/fleet-tool.md#waited-query
  private ensureWaitAddress(sessionId: string, cwd: string): void {
    if (this.childEndpoints.has(sessionId)) return;
    const existing = this.getSessionIncludingHidden(sessionId);
    // specs/fleet-tool.md#waited-query
    if (existing !== undefined && !existing.hidden) return;
    this.upsertSessionRow({ sessionId, cwd, state: "running", hidden: true });
    this.hiddenOwned.add(sessionId);
  }

  // specs/session-store.md#membership-lifecycle
  private settleWaiter(sessionId: string, waiter: QueryWaiter, outcome: QueryWaiterOutcome): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    this.releaseWaiter(sessionId, waiter);
    if ("reply" in outcome) {
      waiter.resolve(outcome.reply);
      return;
    }
    if (outcome.reason === "cancelled") this.cancelPendingQueryRow(waiter);
    waiter.reject(new Error(outcome.reason));
  }

  // specs/fleet-tool.md#waited-query
  private releaseWaiter(sessionId: string, waiter: QueryWaiter): void {
    const byCorrelation = this.queryWaiters.get(sessionId);
    byCorrelation?.delete(waiter.correlationId);
    if (byCorrelation !== undefined && byCorrelation.size > 0) return;
    this.queryWaiters.delete(sessionId);
    if (this.hiddenOwned.delete(sessionId)) {
      this.deleteSession(sessionId, "target session ended before delivery");
    }
    this.stopPollLoopIfIdle();
  }

  private abandonWaiter(sessionId: string, waiter: QueryWaiter): void {
    waiter.settled = true;
    this.releaseWaiter(sessionId, waiter);
  }

  // specs/fleet-tool.md#waited-query
  private cancelPendingQueryRow(waiter: QueryWaiter): void {
    if (waiter.queryMessageId === 0) return;
    this.markRejected(waiter.queryMessageId, "cancelled");
  }

  // specs/fleet-tool.md#waited-query
  private failSessionWaiters(sessionId: string, reason: string): void {
    const byCorrelation = this.queryWaiters.get(sessionId);
    if (!byCorrelation) return;
    // Why: deleting the current entry while iterating a Map is well defined.
    for (const waiter of byCorrelation.values()) {
      this.settleWaiter(sessionId, waiter, { reason });
    }
  }

  // specs/fleet-tool.md#waited-query
  private consumePendingReplies(sessionId: string): void {
    if (!this.queryWaiters.has(sessionId)) return;
    const rows = this.db
      .prepare(
        "SELECT * FROM fleet_messages WHERE target_session_id = ? AND status = 'pending' ORDER BY message_id ASC",
      )
      .all(sessionId)
      .map(toMessageRow);
    for (const row of rows) {
      const byCorrelation = this.queryWaiters.get(sessionId);
      if (!byCorrelation) return;
      const match = QUERY_REPLY_PREFIX.exec(row.body);
      const correlationId = match?.[1];
      const waiter = correlationId === undefined ? undefined : byCorrelation.get(correlationId);
      if (match !== null && waiter !== undefined) {
        if (this.markDelivered(row.message_id)) {
          this.settleWaiter(sessionId, waiter, { reply: row.body.slice(match[0].length) });
        }
        continue;
      }
      // specs/fleet-tool.md#waited-query
      if (this.childEndpoints.has(sessionId)) continue;
      this.markRejected(row.message_id, "session takes query replies only");
    }
  }

  // specs/fleet-tool.md#waited-query
  // Why: the target's existence is read before replies are consumed, so a reply that arrived wins over the failure.
  private checkWaiterFailures(): void {
    if (this.queryWaiters.size === 0) return;
    for (const sessionId of this.queryWaiters.keys()) {
      const byCorrelation = this.queryWaiters.get(sessionId);
      if (!byCorrelation) continue;
      const targetGone = new Map<string, boolean>();
      for (const waiter of byCorrelation.values()) {
        targetGone.set(waiter.targetSessionId, !this.hasSessionRecord(waiter.targetSessionId));
      }
      this.consumePendingReplies(sessionId);
      const remaining = this.queryWaiters.get(sessionId);
      if (!remaining) continue;
      for (const waiter of remaining.values()) {
        if (waiter.settled) continue;
        const row = this.getMessageById(waiter.queryMessageId);
        if (row?.status === "rejected") {
          this.settleWaiter(sessionId, waiter, {
            reason: row.rejection_reason ?? "query rejected",
          });
          continue;
        }
        if (targetGone.get(waiter.targetSessionId) === true) {
          this.settleWaiter(sessionId, waiter, { reason: "target session ended before replying" });
        }
      }
    }
  }

  private hasSessionRecord(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS present FROM fleet_sessions WHERE session_id = ?")
      .get(sessionId);
    return row !== undefined;
  }

  // specs/fleet-tool.md#status
  getMessageStatus(
    callerSessionId: string,
    messageId: number,
  ): {
    messageId: number;
    status: FleetMessageStatus;
    target?: string | undefined;
    deliveredAt?: number | undefined;
    rejectionReason?: string | undefined;
  } {
    const row = this.getMessageById(messageId);
    const sameBoot = row?.boot_id === this.bootId || isPluginAddress(callerSessionId);
    if (!row || row.sender_session_id !== callerSessionId || !sameBoot) {
      return { messageId, status: "unknown" };
    }
    return {
      messageId,
      status: row.status,
      target: row.target_session_id,
      ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
      ...(row.rejection_reason === null ? {} : { rejectionReason: row.rejection_reason }),
    };
  }

  // specs/session-store.md#delivery
  private endpointFor(sessionId: string): FleetEndpoint | undefined {
    return this.endpoints.get(sessionId) ?? this.childEndpoints.get(sessionId);
  }

  // specs/fleet-tool.md#waited-query
  drainForTarget(targetSessionId: string): void {
    if (this.closed) return;
    if (this.queryWaiters.has(targetSessionId)) this.consumePendingReplies(targetSessionId);
    const endpoint = this.endpointFor(targetSessionId);
    if (!endpoint) return;
    const pending = this.db
      .prepare(
        "SELECT * FROM fleet_messages WHERE target_session_id = ? AND status = 'pending' ORDER BY message_id ASC",
      )
      .all(targetSessionId)
      .map(toMessageRow);
    this.processPendingRows(endpoint, pending);
  }

  private drainPending(): void {
    const rows = this.db
      .prepare("SELECT DISTINCT target_session_id FROM fleet_messages WHERE status = 'pending'")
      .all();
    for (const row of rows) {
      const targetId = row.target_session_id;
      if (typeof targetId !== "string") continue;
      try {
        this.drainForTarget(targetId);
        // ast-grep-ignore: no-empty-catch -- specs/session-store.md#delivery
      } catch {
        // specs/session-store.md#delivery
      }
    }
  }

  private processPendingRows(endpoint: FleetEndpoint, rows: StoredMessageRow[]): void {
    // specs/session-store.md#delivery
    let followUpHostApplied = false;
    for (const row of rows) {
      if (this.endpointFor(row.target_session_id) !== endpoint) return;
      if (this.inFlightMessages.has(row.message_id)) continue;
      // Why: rows is a snapshot, and a re-entrant drain may have settled this row already.
      if (this.getMessageById(row.message_id)?.status !== "pending") continue;
      if (row.kind === "query") {
        this.deliverQueryRow(endpoint, row);
        continue;
      }
      if (row.deliver === "steer") {
        if (row.abort === 1 && !this.idleReads.read(endpoint)) {
          // specs/fleet-tool.md#delivery-modes. The poll loop retries; the abort is requested once per message.
          if (!this.abortRequested.has(row.message_id)) {
            this.abortRequested.add(row.message_id);
            try {
              endpoint.abortTurn();
            } catch (error) {
              // specs/session-store.md#delivery
              this.abortRequested.delete(row.message_id);
              this.failDelivery(endpoint.sessionId, row, "steer", error);
            }
          }
          continue;
        }
        this.abortRequested.delete(row.message_id);
        // specs/fleet-tool.md#delivery-modes
        const steerPrepared = this.prepareDelivery(row);
        if (steerPrepared.kind !== "turn") {
          this.applyTerminal(endpoint, row, steerPrepared);
          continue;
        }
        this.injectTurn(endpoint, row, "steer", steerPrepared.text);
        continue;
      }
      if (followUpHostApplied) continue;
      const prepared = this.prepareDelivery(row);
      if (prepared.kind === "rejected") {
        this.markRejected(row.message_id, prepared.reason);
        continue;
      }
      const busy =
        !this.idleReads.read(endpoint) || this.deliveringFollowUp.has(endpoint.sessionId);
      if (prepared.kind === "builtin") {
        // specs/fleet-tool.md#delivery-modes
        if (busy) continue;
        followUpHostApplied = this.applyTerminal(endpoint, row, prepared);
        continue;
      }
      if (busy) continue;
      this.deliveringFollowUp.add(endpoint.sessionId);
      this.writeState(endpoint.sessionId, "running");
      this.injectTurn(endpoint, row, "followUp", prepared.text);
    }
  }

  // specs/fleet-tool.md#delivery-modes
  private applyTerminal(
    endpoint: FleetEndpoint,
    row: StoredMessageRow,
    prepared: Exclude<PreparedDelivery, { kind: "turn" }>,
  ): boolean {
    if (prepared.kind === "rejected") {
      this.markRejected(row.message_id, prepared.reason);
      return false;
    }
    let handled = false;
    try {
      handled = endpoint.runBuiltinCommand?.(prepared.name, prepared.args) === true;
    } catch (error) {
      this.markRejected(row.message_id, deliveryFailedReason(error));
      return false;
    }
    if (handled) {
      this.markDelivered(row.message_id);
    } else {
      this.markRejected(row.message_id, "target session does not support built-in commands");
    }
    return handled;
  }

  // specs/fleet-tool.md#delivery-modes
  private prepareDelivery(row: StoredMessageRow): PreparedDelivery {
    if (row.deliver_text !== null) return { kind: "turn", text: row.deliver_text };
    const check = this.validateBodyCommand(row.body);
    if (check.kind === "builtin") return { kind: "builtin", name: check.name, args: check.args };
    if (check.kind === "rejected") return { kind: "rejected", reason: check.reason };
    return { kind: "turn", text: check.rendered };
  }

  // specs/session-store.md#delivery
  private injectTurn(
    endpoint: FleetEndpoint,
    row: StoredMessageRow,
    mode: FleetDeliverMode,
    text: string,
  ): void {
    // Why: the host may pump its own queue from inside deliverTurn; a re-entrant drain must not inject the same row twice.
    if (this.inFlightMessages.has(row.message_id)) return;
    let outcome: void | Promise<void>;
    try {
      this.inFlightMessages.add(row.message_id);
      outcome = endpoint.deliverTurn(text, mode);
    } catch (error) {
      this.inFlightMessages.delete(row.message_id);
      this.failDelivery(endpoint.sessionId, row, mode, error);
      return;
    }
    if (isPromiseLike(outcome)) {
      void Promise.resolve(outcome).then(
        () => {
          this.inFlightMessages.delete(row.message_id);
          this.markDelivered(row.message_id);
        },
        (error) => {
          this.inFlightMessages.delete(row.message_id);
          this.failDelivery(endpoint.sessionId, row, mode, error);
        },
      );
    } else {
      this.inFlightMessages.delete(row.message_id);
      this.markDelivered(row.message_id);
    }
  }

  private failDelivery(
    targetSessionId: string,
    row: StoredMessageRow,
    mode: FleetDeliverMode,
    error: unknown,
  ): void {
    if (mode === "followUp") {
      this.deliveringFollowUp.delete(targetSessionId);
      this.writeState(targetSessionId, "idle");
    }
    this.markRejected(row.message_id, deliveryFailedReason(error));
  }

  // specs/session-store.md#session-records
  private writeState(sessionId: string, state: FleetSessionState): void {
    if (this.childEndpoints.has(sessionId)) return;
    this.db
      .prepare("UPDATE fleet_sessions SET state = ?, updated_at = ? WHERE session_id = ?")
      .run(state, Date.now(), sessionId);
  }

  private deliverQueryRow(endpoint: FleetEndpoint, row: StoredMessageRow): void {
    if (!endpoint.runQuery) {
      this.markRejected(row.message_id, "target session does not support queries");
      return;
    }
    if (!this.markDelivered(row.message_id)) return;
    const correlationId = row.correlation_id ?? `q-${row.message_id}`;
    let inFlight = this.inFlightQueries.get(endpoint.sessionId);
    if (!inFlight) {
      inFlight = new Set();
      this.inFlightQueries.set(endpoint.sessionId, inFlight);
    }
    const queryHandle = {
      correlationId,
      row,
      endpoint,
      replied: false,
    };
    inFlight.add(queryHandle);

    // specs/fleet-tool.md#query
    const reply = (text: string): void => {
      if (queryHandle.replied) return;
      queryHandle.replied = true;
      inFlight.delete(queryHandle);
      if (inFlight.size === 0) {
        this.inFlightQueries.delete(endpoint.sessionId);
      }
      try {
        this.replyToSender(endpoint, correlationId, row, text);
      } catch (error) {
        // specs/fleet-tool.md#query
        this.reportReplyFailure(endpoint, row, error);
      }
    };
    const runQuery = endpoint.runQuery;
    let dispatch: Promise<{ text: string; isError: boolean }>;
    try {
      dispatch = runQuery({
        correlationId,
        senderSessionId: row.sender_session_id,
        subject: row.subject ?? undefined,
        body: row.body,
      });
    } catch (error) {
      // specs/fleet-tool.md#query
      reply(`Query error: ${errorMessage(error)}`);
      return;
    }
    void dispatch.then(
      (settled) => reply(settled.text),
      (error: unknown) => reply(`Query error: ${errorMessage(error)}`),
    );
  }

  private replyToSender(
    endpoint: FleetEndpoint,
    correlationId: string,
    row: StoredMessageRow,
    text: string,
  ): void {
    if (this.closed) return;
    if (isPluginAddress(row.sender_session_id)) {
      this.plugins.reply(row, endpoint.sessionId, correlationId, text);
      return;
    }
    const senderRecord = this.getSessionIncludingHidden(row.sender_session_id);
    if (!senderRecord) return;
    this.enqueueSend({
      senderSessionId: endpoint.sessionId,
      target: senderRecord,
      subject: row.subject ? `Re: ${row.subject}` : `Query reply ${correlationId}`,
      body: `[Fleet query reply correlationId=${correlationId}]\n${text}`,
      deliver: "followUp",
      abort: false,
      bootId: row.boot_id,
    });
  }

  private validateBodyCommand(
    body: string,
  ):
    | { kind: "plugin"; rendered: string }
    | { kind: "builtin"; name: string; args: string }
    | { kind: "rejected"; reason: string } {
    // specs/slash-commands.md#registration
    const firstSpace = body.indexOf(" ");
    const token = (firstSpace === -1 ? body.slice(1) : body.slice(1, firstSpace)).trim();
    const args = firstSpace === -1 ? "" : body.slice(firstSpace + 1).trim();
    if (token === "") {
      return { kind: "rejected", reason: 'empty slash command "/"' };
    }
    const colon = token.indexOf(":");
    if (colon !== -1) {
      const namespace = token.slice(0, colon);
      const cmdName = token.slice(colon + 1);
      const plugin = this.boot.pluginIndex.get(namespace);
      const cmd = plugin?.commands.find((c) => c.name === cmdName);
      if (!plugin || !cmd) {
        return { kind: "rejected", reason: `unknown plugin slash command "/${token}"` };
      }
      try {
        const rendered = renderPluginCommand(plugin.root, cmd.name, args);
        return { kind: "plugin", rendered };
      } catch (error) {
        return { kind: "rejected", reason: `failed to render "/${token}": ${errorMessage(error)}` };
      }
    }
    if (BUILTIN_COMMANDS.has(token)) {
      return { kind: "builtin", name: token, args };
    }
    return { kind: "rejected", reason: `unsupported slash command "/${token}"` };
  }

  private markDelivered(messageId: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE fleet_messages SET status = 'delivered', delivered_at = ? WHERE message_id = ? AND status = 'pending'",
      )
      .run(Date.now(), messageId);
    return Number(res.changes) > 0;
  }

  private markRejected(messageId: number, reason: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE fleet_messages SET status = 'rejected', rejection_reason = ? WHERE message_id = ? AND status = 'pending'",
      )
      .run(reason, messageId);
    return Number(res.changes) > 0;
  }

  // specs/session-store.md#membership-lifecycle
  private deleteSession(sessionId: string, reason: string): void {
    this.db.prepare("DELETE FROM fleet_sessions WHERE session_id = ?").run(sessionId);
    this.deadLetterPending(sessionId, reason);
  }

  // specs/session-store.md#membership-lifecycle
  private deleteIfUnchanged(
    sql: string,
    params: (string | number | null)[],
    sessionId: string,
  ): boolean {
    if (this.closed) return false;
    return this.writeTransaction(() => {
      const deleted = Number(this.db.prepare(sql).run(...params).changes) > 0;
      if (deleted) this.deadLetterPending(sessionId, "target session ended before delivery");
      return deleted;
    });
  }

  private deadLetterPending(sessionId: string, reason: string): void {
    this.db
      .prepare(
        "UPDATE fleet_messages SET status = 'rejected', rejection_reason = ? WHERE target_session_id = ? AND status = 'pending'",
      )
      .run(reason, sessionId);
  }

  private getMessageById(messageId: number): StoredMessageRow | undefined {
    const row = this.db.prepare("SELECT * FROM fleet_messages WHERE message_id = ?").get(messageId);
    return row ? toMessageRow(row) : undefined;
  }

  private targetStateOf(session: FleetSessionRecord): FleetTargetState {
    const endpoint = this.endpoints.get(session.sessionId);
    if (endpoint) {
      // specs/session-store.md#session-records
      return !this.idleReads.read(endpoint) || this.deliveringFollowUp.has(session.sessionId)
        ? "running"
        : "idle";
    }
    // specs/fleet-tool.md#result
    return session.state;
  }

  // specs/session-store.md#membership-lifecycle
  private ownerIsGone(session: {
    ownerPid: number;
    ownerBoot?: string | undefined;
    ownerStarted: number;
  }): boolean {
    if (session.ownerBoot === this.bootId) return false;
    if (session.ownerPid === process.pid) {
      // Why: a same pid may be a recycled pid from before this process started, or another thread's boot window, gone only once its boot lock is found free.
      if (session.ownerStarted < PROCESS_STARTED_MS - 1000) return true;
      return (
        session.ownerBoot !== undefined &&
        !liveBootWindows.has(session.ownerBoot) &&
        closedBootWindows.has(session.ownerBoot)
      );
    }
    return !isPidAlive(session.ownerPid);
  }

  private isGone(session: FleetSessionRecord): boolean {
    return this.endpointFor(session.sessionId) === undefined && this.ownerIsGone(session);
  }

  private reapIfGone(session: FleetSessionRecord): boolean {
    if (!this.isGone(session)) return false;
    // specs/session-store.md#membership-lifecycle
    return this.deleteIfUnchanged(
      "DELETE FROM fleet_sessions WHERE session_id = ? AND owner_pid IS ? AND owner_boot IS ? AND owner_started IS ?",
      [session.sessionId, session.ownerPid, session.ownerBoot ?? null, session.ownerStarted],
      session.sessionId,
    );
  }

  // specs/session-store.md#membership-lifecycle
  private sweepDeadOwners(): void {
    if (this.closed) return;
    const rows = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM fleet_sessions`).all();
    for (const row of rows) {
      this.reapIfGone(this.hydrateSession(row));
    }
  }

  // specs/session-store.md#membership-lifecycle
  reapGoneOwners(): Promise<void> {
    this.reaping ??= this.reapGoneOwnersOnce().finally(() => {
      this.reaping = undefined;
    });
    return this.reaping;
  }

  private reportCheckFailure(warning: string): void {
    if (this.checkFailureReported) return;
    this.checkFailureReported = true;
    if (this.endpoints.size === 0) {
      this.heldWarnings.push(warning);
      return;
    }
    for (const endpoint of this.endpoints.values()) notifyEndpoint(endpoint, warning);
  }

  private async reapGoneOwnersOnce(): Promise<void> {
    if (this.closed) return;
    this.sweepDeadOwners();
    const byBoot = new Map<string, FleetSessionRecord[]>();
    const rows = this.db
      .prepare(
        `SELECT ${SESSION_COLUMNS} FROM fleet_sessions WHERE owner_pid = ? AND owner_boot IS NOT NULL`,
      )
      .all(process.pid);
    for (const row of rows) {
      const session = this.hydrateSession(row);
      const boot = session.ownerBoot;
      if (boot === undefined || liveBootWindows.has(boot)) continue;
      if (this.endpointFor(session.sessionId) !== undefined) continue;
      byBoot.set(boot, [...(byBoot.get(boot) ?? []), session]);
    }
    for (const [boot, sessions] of byBoot) {
      let free: boolean;
      try {
        free = await bootLockIsFree(boot);
      } catch (error) {
        // specs/session-store.md#membership-lifecycle
        this.reportCheckFailure(bootLockCheckWarning(boot, error));
        continue;
      }
      if (this.closed) return;
      if (!free) continue;
      for (const session of sessions) {
        this.deleteIfUnchanged(
          "DELETE FROM fleet_sessions WHERE session_id = ? AND owner_pid IS ? AND owner_boot IS ? AND owner_started IS ?",
          [session.sessionId, session.ownerPid, boot, session.ownerStarted],
          session.sessionId,
        );
      }
    }
  }

  // specs/agent-tool.md#retention-sweep
  liveAgentDirs(): string[] | undefined {
    if (this.closed) return undefined;
    try {
      const dirs: string[] = [];
      for (const row of this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM fleet_sessions`).all()) {
        const session = this.hydrateSession(row);
        // specs/agent-tool.md#retention-sweep
        if (session.hidden) continue;
        if (this.isGone(session)) continue;
        if (!session.agentsDir) return undefined;
        dirs.push(session.agentsDir);
      }
      return dirs;
      // ast-grep-ignore: no-catch-return-silently -- specs/agent-tool.md#retention-sweep: undefined makes the sweep delete nothing
    } catch {
      return undefined;
    }
  }

  private hydrateSession(row: Record<string, SQLOutputValue>): FleetSessionRecord {
    const sessionId = typeof row.session_id === "string" ? row.session_id : "";
    const cwd = typeof row.cwd === "string" ? row.cwd : "";
    const repoRoot = typeof row.repo_root === "string" ? row.repo_root : undefined;
    const rawTurns = typeof row.turns_json === "string" ? row.turns_json : "[]";
    let turns: FleetTurnRecord[] = [];
    try {
      const parsed = JSON.parse(rawTurns);
      if (Array.isArray(parsed)) {
        turns = parsed
          .filter((item): item is Record<string, unknown> => isPlainObject(item))
          .flatMap((item): FleetTurnRecord[] =>
            typeof item.startedAt === "number"
              ? [
                  {
                    command: typeof item.command === "string" ? item.command : "",
                    goal: typeof item.goal === "string" ? item.goal : "",
                    files: Array.isArray(item.files)
                      ? item.files.filter((f): f is string => typeof f === "string")
                      : [],
                    startedAt: item.startedAt,
                  },
                ]
              : [],
          );
      }
    } catch {
      turns = [];
    }
    const endpoint = this.endpoints.get(sessionId);
    const parentSessionId =
      typeof row.parent_session_id === "string" ? row.parent_session_id : undefined;
    // specs/session-store.md#session-records
    const state: FleetSessionState =
      row.hidden === 1 || parentSessionId !== undefined
        ? "running"
        : endpoint
          ? !this.idleReads.read(endpoint) || this.deliveringFollowUp.has(sessionId)
            ? "running"
            : "idle"
          : row.state === "running"
            ? "running"
            : "idle";
    return {
      sessionId,
      cwd,
      repoRoot,
      state,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
      turns,
      ownerPid: integerColumn(row, "owner_pid"),
      ownerBoot: typeof row.owner_boot === "string" ? row.owner_boot : undefined,
      ownerStarted: integerColumn(row, "owner_started"),
      agentsDir: typeof row.agents_dir === "string" ? row.agents_dir : undefined,
      hidden: row.hidden === 1,
      parentSessionId,
    };
  }

  // specs/session-store.md#session-records
  private syncStates(): void {
    for (const [sessionId, endpoint] of this.endpoints) {
      const state: FleetSessionState =
        !this.idleReads.read(endpoint) || this.deliveringFollowUp.has(sessionId)
          ? "running"
          : "idle";
      const row = this.db
        .prepare("SELECT state FROM fleet_sessions WHERE session_id = ?")
        .get(sessionId);
      if (!row || row.state === state) continue;
      this.db
        .prepare("UPDATE fleet_sessions SET state = ?, updated_at = ? WHERE session_id = ?")
        .run(state, Date.now(), sessionId);
    }
  }

  private ensurePollLoop(): void {
    if (this.pollTimer || this.closed) return;
    this.pollTimer = setInterval(() => {
      this.runPollTick();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  // specs/session-store.md#delivery
  private runPollTick(): void {
    if (this.closed) return;
    this.pollStep(() => {
      this.syncStates();
    });
    this.pollStep(() => {
      this.drainPending();
    });
    this.pollStep(() => {
      this.checkWaiterFailures();
    });
    const now = Date.now();
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    // ast-grep-ignore: no-empty-promise-catch -- specs/session-store.md#delivery
    void this.reapGoneOwners().catch(() => {
      // specs/session-store.md#delivery
    });
  }

  private pollStep(run: () => void): void {
    try {
      run();
      // ast-grep-ignore: no-empty-catch -- specs/session-store.md#delivery
    } catch {
      // specs/session-store.md#delivery
    }
  }

  // specs/session-store.md#delivery
  private stopPollLoopIfIdle(): void {
    if (this.endpoints.size > 0 || this.childEndpoints.size > 0 || this.queryWaiters.size > 0)
      return;
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }
}

// specs/fleet-tool.md#list
function fleetSessionKind(session: FleetSessionRecord): "instance" | "machine" {
  return session.ownerPid === process.pid ? "instance" : "machine";
}

// specs/fleet-tool.md#list
export function fleetListSession(s: FleetSessionRecord): {
  sessionId: string;
  kind: "instance" | "machine";
  state: FleetSessionState;
  cwd: string;
  repoRoot?: string;
  parent?: string;
  turns: FleetTurnRecord[];
} {
  return {
    sessionId: s.sessionId,
    kind: fleetSessionKind(s),
    state: s.state,
    cwd: s.cwd,
    ...(s.repoRoot === undefined ? {} : { repoRoot: s.repoRoot }),
    // specs/fleet-tool.md#list
    ...(s.parentSessionId === undefined ? {} : { parent: s.parentSessionId }),
    turns: s.turns,
  };
}

export function formatFleetList(
  sessions: readonly FleetSessionRecord[],
  scope: FleetScope,
  format: FleetListFormat | undefined,
): string {
  const caveat = "(Discovery snapshot — local machine only; carries no authoritative session age.)";
  if (format === "json") {
    return JSON.stringify(
      {
        scope,
        snapshot: true,
        sessions: sessions.map(fleetListSession),
      },
      null,
      2,
    );
  }
  if (sessions.length === 0) {
    return `(no active sessions in ${scope} scope)\n${caveat}`;
  }
  if (format === "full") {
    const blocks = sessions.map((s) => {
      const header = `${s.sessionId} [${s.state}] kind=${fleetSessionKind(s)} cwd=${s.cwd}`;
      if (s.turns.length === 0) return `${header}\n  (no turns recorded)`;
      const turnLines = s.turns.map((t, idx) => {
        const files = t.files.length > 0 ? t.files.join(", ") : "(none)";
        return `  turn ${idx + 1}: command=${JSON.stringify(t.command)} goal=${JSON.stringify(t.goal)} files=${files}`;
      });
      return [header, ...turnLines].join("\n");
    });
    return [...blocks, caveat].join("\n\n");
  }
  // specs/fleet-tool.md#list
  const lines = sessions.map(formatFleetCompactLine);
  return [...lines, caveat].join("\n");
}

// specs/fleet-tool.md#query
const NO_LIVE_SESSION_QUERY_TEXT = "no live session to answer the query";

// specs/fleet-tool.md#query
export function runFleetQuery<Host>(
  host: Host | undefined,
  run: (host: Host) => Promise<{ text: string; isError: boolean }>,
): Promise<{ text: string; isError: boolean }> {
  if (host === undefined) {
    return Promise.resolve({ text: NO_LIVE_SESSION_QUERY_TEXT, isError: true });
  }
  return run(host);
}

// specs/fleet-tool.md#list
export function formatFleetCompactLine(session: FleetSessionRecord): string {
  const last = session.turns[session.turns.length - 1];
  const summary = last?.goal || last?.command || "(no turns yet)";
  return `${session.sessionId} · ${fleetSessionKind(session)} · ${session.state} · ${session.cwd} · ${summary}`;
}

export function extractChangedFiles(
  toolName: string,
  input: unknown,
  details: unknown,
  isError: boolean,
): string[] {
  if (isError) return [];
  const lower = toolName.toLowerCase();
  const out: string[] = [];
  if (isPlainObject(input)) {
    if (lower === "edit" || lower === "write") {
      const p =
        typeof input.path === "string"
          ? input.path
          : typeof input.file_path === "string"
            ? input.file_path
            : undefined;
      if (p) out.push(p);
    }
  }
  if (lower === "apply_patch") {
    if (isPlainObject(details) && Array.isArray(details.files)) {
      for (const item of details.files) {
        if (isPlainObject(item)) {
          if (typeof item.path === "string") out.push(item.path);
          if (typeof item.moveTo === "string") out.push(item.moveTo);
        }
      }
    }
  }
  return out;
}
