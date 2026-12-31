/**
 * The `SessionSearch` tool (specs/search-tool.md): `find` returns compact hits for the
 * transcript items of the call's sessions, `get` returns one item's text with its
 * neighbours, and `sessions` lists sessions. The session tree, the project, the
 * item address, and transcript order are owned by specs/session-transcript.md;
 * the index the tool answers from and its failures by specs/session-index.md; the
 * covering, ordering, matching, and evaluation engine by `lib/search-eval.ts`; the
 * parameters by `lib/search/params.ts`; a `get` with `fullOutput` by `lib/search/output.ts`.
 *
 * Everything host-specific is a parameter — the invoking session's file and agent
 * directory, whether it is a main session, the index path, the clock, and the
 * abort signal — so every rule is testable without the host. Covering and
 * evaluation yield to the event loop between steps, and a regular expression is
 * evaluated in a worker thread the call terminates, so an abort or the end of the
 * time budget returns within 1000 ms (specs/search-tool.md#abort and specs/search-tool.md#evaluation).
 */

import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "./engine.ts";
import { localStamp } from "./schedule-time.ts";
import {
  compareParts,
  formatItemAddress,
  itemAddress,
  pairedItem,
  parseItemAddress,
  realPath,
  resolveItem,
  sessionItems,
  readSessionHeaderFile,
  sessionTreeAsync,
  projectMembersAsync,
  type ItemAddress,
  type SessionHeader,
  type SessionRead,
  type TranscriptItem,
} from "./session-transcript.ts";
import {
  openSessionIndex,
  type CatchUpContinuation,
  type IndexItemRow,
  type SessionIndex,
} from "./session-index.ts";
import { GET_LIMIT, fullOutput, pageLines } from "./search/output.ts";
import {
  SEARCH_ACTIONS,
  TASK_ID,
  checkCall,
  memberOf,
  searchParameterSchema,
  type SearchToolParams,
} from "./search/params.ts";
import { isPlainObject, safeName } from "./util.ts";
import {
  abortedResult,
  addressOf,
  afterSlotOf,
  compareStrings,
  coverDirectly,
  coverSessions,
  coversOf,
  evaluate,
  hitDetails,
  hitLine,
  isAborted,
  isCovered,
  makePacer,
  sessionCount,
  note,
  queryOf,
  readSessionChunked,
  refreshIndexState,
  recoverAfterSession,
  resetStaleRow,
  snippetOf,
  stampOf,
  startContinuation,
  stepLimitsOf,
  textError,
  uncoveredCount,
  type Call,
  type Cover,
  type FindOutcome,
  type PatternEvaluator,
  type Forest,
  type HitLineParts,
  type LoweredStepLimits,
  type Reached,
  type SearchHost,
  type SearchProgress,
  type SearchScope,
  type Settings,
} from "./search-eval.ts";

/** The invoking session as the host sees it (specs/search-tool.md#reach), re-exported for callers. */
export type { SearchHost, SearchProgress, LoweredStepLimits } from "./search-eval.ts";
export { STEP_LIMITS } from "./search-eval.ts";

/** The tool name (specs/search-tool.md#registration). */
const SEARCH_TOOL_NAME = "SessionSearch";

/** The covering deadline after the call started, in milliseconds (specs/search-tool.md#coverage). */
const COVERING_MS = 3000;

/** The `find` time budget from the call's start, in milliseconds (specs/search-tool.md#evaluation). */
const BUDGET_MS = 5000;

/** The default `sessions` limit (specs/search-tool.md#parameter-schema). */
const SESSIONS_LIMIT = 50;

const PREVIEW_CHUNK_BYTES = 262144;

/** The number of a session file's first lines a preview reads (specs/search-tool.md#sessions). */
const PREVIEW_LINES = 50;

// specs/search-tool.md#model-texts: model-facing texts, verbatim

/** The tool's `description` (specs/search-tool.md#model-texts). */
const SEARCH_DESCRIPTION =
  "Look back into session transcripts: this session, the agents it dispatched, and the project's earlier sessions. Use it before asking the user, guessing, or redoing work whenever the answer may already be in a transcript: what was decided, tried, run, or returned, in this session or an earlier one. find searches messages, tool calls, and tool results and returns compact hits, each starting with an address; get returns one item's full text by its address, or with fullOutput the full output of a Bash or Script call; sessions lists sessions. find searches this session only unless scope widens it: scope project reaches the project's earlier sessions, from a main session only.";

/** The tool's `promptSnippet` (specs/search-tool.md#model-texts). */
const SEARCH_PROMPT_SNIPPET =
  "Look back into transcripts: this session, the agents it dispatched, and with scope project the project's earlier sessions";

/** The tool's `promptGuidelines` (specs/search-tool.md#model-texts). */
const SEARCH_PROMPT_GUIDELINES: readonly string[] = [
  'When the user refers to earlier work ("last time", "as before", "again", "we decided") or asks why something is the way it is and neither the files nor the Git history say, look in the project\'s earlier sessions before asking or guessing: `SessionSearch` `find` with `scope: "project"` and one distinctive word or value per query, trying another before concluding that nothing is recorded, then `get` the hit by its address; `SessionSearch` `sessions` with `scope: "project"` lists them.',
  "Before re-running a command or asking again for something this session already produced, and after a summary replaced earlier turns, look it up with a bare `SessionSearch` `find`.",
  "Read session transcripts with `SessionSearch`, never with shell or file tools.",
];

interface SearchInvocation extends SearchHost {
  params: SearchToolParams;
  signal: AbortSignal | undefined;
}

export interface SearchRuntimeOptions {
  /** The index file's path. Default `searchIndexPath()` (specs/session-index.md#location). */
  indexPath?: string | undefined;
  /** The SQLite busy timeout of the index, in milliseconds. Default 1000 (specs/session-index.md#location). */
  busyTimeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  /** The local zone every rendered time stamp is in (specs/billing.md#billing-text). */
  zone: string;
  /** The instant the boot window ends: the bound of a background continuation (specs/search-tool.md#coverage). */
  bootDeadline?: number | undefined;
  progress?: ((event: SearchProgress) => void) | undefined;
  /** A test seam: how a regular-expression evaluator is made (specs/search-tool.md#abort). */
  makeEvaluator?: ((pattern: string, flags: string) => PatternEvaluator) | undefined;
  /** A test seam: called for each item read back from a session file (specs/search-tool.md#evaluation). */
  onItemRead?: (() => void) | undefined;
  /** The test seam of specs/search-tool.md#test-seam: lowered step limits. The extension never sets it. */
  limits?: LoweredStepLimits | undefined;
}

export interface SearchRuntime {
  /** One call of the tool (specs/search-tool.md#find, specs/search-tool.md#get, specs/search-tool.md#sessions). */
  execute(invocation: SearchInvocation): Promise<ToolResult>;
  /** Stop every continuation of catch-up the runtime started (specs/search-tool.md#coverage). */
  stop(): void;
  /** Settles when every background continuation this runtime started has ended (specs/search-tool.md#coverage). */
  backgroundDone(): Promise<void>;
}

export interface SearchToolDeps {
  runtime: SearchRuntime;
  host: (ctx: ExtensionToolContext | undefined) => SearchHost;
}

// specs/search-tool.md#reach: reach and session resolution

/** A resolved session, or the error text that replaces it (specs/search-tool.md#reach). */
type Resolved = { kind: "session"; session: Reached } | { kind: "error"; message: string };

/**
 * A member below a tree's root, or a project member: discovery admitted it only
 * as a regular file, not a symbolic link (specs/session-transcript.md#session-tree and
 * specs/session-transcript.md#project), so its path with symbolic links resolved is its directory's resolved path
 * and its own name. `realDirs` memoizes the directories of one discovery.
 */
function reachedOf(
  member: {
    key: string;
    path: string;
    header: SessionHeader | undefined;
    stems: string[];
  },
  tree: number,
  realDirs: Map<string, string>,
): Reached {
  const directory = dirname(member.path);
  let realDirectory = realDirs.get(directory);
  if (realDirectory === undefined) {
    realDirectory = realPath(directory);
    realDirs.set(directory, realDirectory);
  }
  return {
    key: member.key,
    path: member.path,
    resolvedPath: join(realDirectory, basename(member.path)),
    header: member.header,
    stems: member.stems,
    tree,
  };
}

/** A forest with no session in it, before discovery runs (specs/search-tool.md#reach). */
function emptyForest(host: SearchHost): Forest {
  const rootPath = host.sessionFile ?? join(host.agentDirectory, "self");
  return {
    trees: [],
    invoking: {
      key: "self",
      path: resolve(rootPath),
      resolvedPath: realPath(resolve(rootPath)),
      header: undefined,
      stems: [],
      tree: 0,
    },
  };
}

/** A `files` row's header and the checks a discovery makes on it (specs/search-tool.md#reach). */
interface HeaderRow {
  sessionId: string;
  started: number;
  consumed: number;
  mtime: number;
}

/**
 * A session header provider that answers a file the index already knows from its
 * `files` row, and reads the headers of every other file (specs/search-tool.md#reach). A row
 * answers only when its `path` is the file's path with symbolic links resolved,
 * its `consumed` is the file's size, and its `mtime` is the file's modification
 * time — the conditions under which the file's catch-up is complete unchanged
 * (specs/session-index.md#catch-up, step 2) — so those checks, and no file read, keep
 * the header the one the file holds. No path is resolved per row: rows are keyed
 * by their resolved path, and a file by its directory's resolved path and name.
 */
function headerProvider(call: Call): (path: string) => SessionHeader | undefined {
  const known = new Map<string, HeaderRow>();
  const index = call.index;
  if (index !== undefined && call.indexUnusable === undefined) {
    const outcome = index.files();
    refreshIndexState(call);
    if (outcome.ok) {
      for (const row of outcome.value) {
        known.set(row.path, {
          sessionId: row.sessionId,
          started: row.started,
          consumed: row.consumed,
          mtime: row.mtime,
        });
      }
    }
  }
  // specs/session-index.md#schema; a file discovery asks about is resolved through its directory, once per directory: a regular file found so is the index's path; anything else misses and is read from disk.
  const realDirs = new Map<string, string>();
  const read = new Map<string, SessionHeader | undefined>();
  return (path) => {
    const directory = dirname(path);
    let realDirectory = realDirs.get(directory);
    if (realDirectory === undefined) {
      realDirectory = realPath(directory);
      realDirs.set(directory, realDirectory);
    }
    const resolved = join(realDirectory, basename(path));
    if (read.has(resolved)) return read.get(resolved);
    const row = known.get(resolved);
    if (row !== undefined) {
      const stamp = stampOf(path);
      if (stamp !== undefined && stamp.size === row.consumed && stamp.mtime === row.mtime) {
        return { sessionId: row.sessionId, time: row.started, bytes: 0 };
      }
    }
    const header = readSessionHeaderFile(path);
    read.set(resolved, header);
    return header;
  };
}

/** The call's header provider, built once however many discoveries run (specs/search-tool.md#abort). */
function headerOfCall(call: Call): (path: string) => SessionHeader | undefined {
  call.headerOf ??= headerProvider(call);
  return call.headerOf;
}

/**
 * The invoking session's own session tree (specs/session-transcript.md#session-tree). A
 * session without a session file is the root of its tree with no session
 * entries, and its agent directory is still read for children. The walk yields to
 * the event loop between members (specs/search-tool.md#abort).
 */
async function ownTree(call: Call): Promise<Forest> {
  const host = call.host;
  const rootPath = host.sessionFile ?? join(host.agentDirectory, "self");
  const members = await sessionTreeAsync(
    rootPath,
    host.agentDirectory,
    headerOfCall(call),
    call.pace,
    () => isAborted(call),
  );
  const root = members[0];
  const invoking: Reached = {
    key: "self",
    path: root === undefined ? resolve(rootPath) : root.path,
    resolvedPath: realPath(root === undefined ? resolve(rootPath) : root.path),
    header: root === undefined ? undefined : root.header,
    stems: [],
    tree: 0,
  };
  const own: Reached[] = [invoking];
  const realDirs = new Map<string, string>();
  for (let index = 1; index < members.length; index += 1) {
    const member = members[index];
    if (member === undefined) continue;
    own.push(reachedOf(member, 0, realDirs));
  }
  return { trees: [own], invoking };
}

/**
 * Read the project members and their session trees into the forest (specs/search-tool.md#reach).
 * Only a main session with a session file has a project, and only a call that asks
 * for it reads one.
 */
async function loadProject(call: Call): Promise<void> {
  if (call.projectLoaded) return;
  call.projectLoaded = true;
  const sessionFile = call.host.sessionFile;
  if (sessionFile === undefined) return;
  const forest = await discoverForest(call, true);
  call.forest = {
    trees: [call.forest.trees[0] ?? [], ...forest.trees.slice(1)],
    invoking: call.forest.invoking,
  };
}

/** A discovered forest kept for later calls of this process, with what it is valid for (specs/search-tool.md#abort). */
interface CachedForest {
  forest: Forest;
  dirs: Array<{ path: string; stamp: string }>;
  misses: string[];
}

/**
 * The forests this process has discovered, keyed by the invoking session and the
 * reach asked, at most `FOREST_CACHE_SIZE` of them, least recently used first out.
 * A directory's modification time changes whenever an entry in it appears, goes,
 * or is renamed, so a forest is reused only while every directory discovery
 * listed is unchanged and every file it passed over for want of a session header
 * still has none: then a fresh discovery would find the same sessions (specs/search-tool.md#reach and specs/search-tool.md#abort). Session files are appended to, never rewritten
 * (specs/session-transcript.md#gaps), so a member's header does not change.
 */
const forestCache = new Map<string, CachedForest>();

// Why: every invoking session that calls `SessionSearch` adds one forest, and without a bound
// each would stay for the life of the process.
const FOREST_CACHE_SIZE = 8;

// Why: a directory changed this recently, in milliseconds, is not trusted to stay as listed.
const FOREST_SETTLE_MS = 2000;

function dirStamp(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) return;
  return String(stat.mtimeMs);
}

function agentsDirOf(path: string): string {
  const name = basename(path);
  const stem = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
  return join(dirname(path), `${stem}.agents`);
}

// Why: a directory that does not exist is left out, since creating it changes the
// directory that holds it.
function forestDirs(host: SearchHost, forest: Forest, project: boolean): string[] {
  const dirs = new Set<string>();
  if (project && host.sessionFile !== undefined) dirs.add(dirname(host.sessionFile));
  dirs.add(host.agentDirectory);
  if (host.sessionFile !== undefined) dirs.add(dirname(host.agentDirectory));
  for (const tree of forest.trees) {
    for (let index = 0; index < tree.length; index += 1) {
      const member = tree[index];
      if (member === undefined) continue;
      if (member.tree === 0 && index === 0) continue;
      dirs.add(agentsDirOf(member.path));
    }
  }
  return [...dirs];
}

function forestValid(cached: CachedForest): boolean {
  for (const dir of cached.dirs) {
    if (dirStamp(dir.path) !== dir.stamp) return false;
  }
  for (const path of cached.misses) {
    if (readSessionHeaderFile(path) !== undefined) return false;
  }
  return true;
}

/**
 * The invoking session's forest, found once and reused while it is valid, so a
 * repeat call does not walk thousands of session files again (specs/search-tool.md#reach and
 * specs/search-tool.md#abort). A forest any of whose directories changed within `FOREST_SETTLE_MS` of
 * its discovery is not kept: an entry made while discovery ran could be missing
 * from it with the directory's time already recorded.
 */
async function discoverForest(call: Call, project: boolean): Promise<Forest> {
  const host = call.host;
  const key = `${host.sessionFile ?? ""}\u0000${host.agentDirectory}\u0000${host.main}\u0000${project ? 1 : 0}`;
  const cached = forestCache.get(key);
  if (cached !== undefined) {
    // Why: re-inserting keeps the entry the most recently used one.
    forestCache.delete(key);
    if (forestValid(cached)) {
      forestCache.set(key, cached);
      return cached.forest;
    }
  }
  const begun = Date.now();
  const misses: string[] = [];
  const provider = headerOfCall(call);
  call.headerOf = (path) => {
    const header = provider(path);
    if (header === undefined && path.endsWith(".jsonl")) misses.push(path);
    return header;
  };
  let forest: Forest;
  try {
    forest = project ? await projectForest(call) : await ownTree(call);
  } finally {
    call.headerOf = provider;
  }
  if (isAborted(call)) return forest;
  const dirs: Array<{ path: string; stamp: string }> = [];
  let settled = true;
  for (const path of forestDirs(host, forest, project)) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) continue;
    if (stat.mtimeMs >= begun - FOREST_SETTLE_MS) settled = false;
    dirs.push({ path, stamp: String(stat.mtimeMs) });
  }
  if (settled) {
    forestCache.set(key, { forest, dirs, misses });
    // Bound the cache: the least recently used forest goes first (specs/search-tool.md#abort).
    while (forestCache.size > FOREST_CACHE_SIZE) {
      const oldest = forestCache.keys().next();
      if (oldest.done === true) break;
      forestCache.delete(oldest.value);
    }
  }
  return forest;
}

/** The whole forest of a main session: its own tree and one tree per project member (specs/search-tool.md#reach). */
async function projectForest(call: Call): Promise<Forest> {
  const own = await ownTree(call);
  const trees: Reached[][] = [own.trees[0] ?? []];
  const sessionFile = call.host.sessionFile;
  const realDirs = new Map<string, string>();
  if (sessionFile !== undefined) {
    let tree = 1;
    for (const member of await projectMembersAsync(sessionFile, headerOfCall(call), call.pace, () =>
      isAborted(call),
    )) {
      await call.pace();
      if (isAborted(call)) break;
      trees.push(member.members.map((one) => reachedOf(one, tree, realDirs)));
      tree += 1;
    }
  }
  return { trees, invoking: own.invoking };
}

function everyReached(trees: readonly Reached[][]): Reached[] {
  const all: Reached[] = [];
  for (const tree of trees) {
    for (const session of tree) all.push(session);
  }
  return all;
}

function oneOf(matches: readonly Reached[], value: string): Resolved {
  const first = matches[0];
  if (first === undefined) return { kind: "error", message: `unknown session "${value}"` };
  if (matches.length > 1) {
    const paths = matches
      .map((session) => session.path)
      .toSorted(compareStrings)
      .join(", ");
    return { kind: "error", message: `ambiguous session "${value}" matches ${paths}` };
  }
  return { kind: "session", session: first };
}

/**
 * The session a `session` value names, after trimming, by the first rule of
 * specs/search-tool.md#reach that applies. With `keysOnly`, only rules 1 to 3 apply: that is how
 * the session key of an `address` or an `after` resolves.
 */
function resolveSession(forest: Forest, value: string, keysOnly: boolean): Resolved {
  const text = value.trim();
  if (text === "" || text === "self") return { kind: "session", session: forest.invoking };
  if (text.startsWith("~")) {
    const matches = everyReached(forest.trees).filter((session) => session.key === text);
    return oneOf(matches, text);
  }
  const own = forest.trees[0] ?? [];
  const exact = own.find((session) => session.key === text);
  if (exact !== undefined) return { kind: "session", session: exact };
  if (keysOnly) return { kind: "error", message: `unknown session "${text}"` };
  if (text.startsWith("/")) {
    const wanted = realPath(text);
    const found = everyReached(forest.trees).find((session) => session.resolvedPath === wanted);
    if (found === undefined) return { kind: "error", message: `unknown session "${text}"` };
    return { kind: "session", session: found };
  }
  const suffix = `-${text}`;
  const matches = own.filter((session) => {
    const last = session.stems[session.stems.length - 1];
    if (last === undefined) return false;
    return last === text || last.endsWith(suffix);
  });
  return oneOf(matches, text);
}

function isBeneath(stems: readonly string[], ancestor: readonly string[]): boolean {
  if (stems.length < ancestor.length) return false;
  for (let index = 0; index < ancestor.length; index += 1) {
    if (stems[index] !== ancestor[index]) return false;
  }
  return true;
}

function projectRoots(trees: readonly Reached[][]): Reached[] {
  const roots: Reached[] = [];
  for (const tree of trees.slice(1)) {
    const root = tree[0];
    if (root !== undefined) roots.push(root);
  }
  return roots;
}

/** The sessions of a call, per the table of specs/search-tool.md#reach. */
function callSessions(forest: Forest, scope: SearchScope, resolved: Reached): Reached[] {
  if (scope === "session") return [resolved];
  if (scope === "tree") {
    const tree = forest.trees[resolved.tree] ?? [];
    return tree.filter((session) => isBeneath(session.stems, resolved.stems));
  }
  if (scope === "project") return [forest.invoking, ...projectRoots(forest.trees)];
  // specs/search-tool.md#reach
  const all: Reached[] = [];
  for (const tree of forest.trees) {
    for (const session of tree) all.push(session);
  }
  return all;
}

// specs/search-tool.md#find: the `find` action

/** True when the call asks for the project: by `scope`, by a `~` session key, or by a `~` address (specs/search-tool.md#reach). */
function asksForProject(call: Call, address: ItemAddress | undefined): boolean {
  const settings = call.settings;
  if (settings.scope === "project" || settings.scope === "project-trees") return true;
  if (settings.session !== undefined && settings.session.startsWith("~")) return true;
  if (address !== undefined && address.sessionKey.startsWith("~")) return true;
  return false;
}

/** The error text of a project request the invoking session cannot make, or undefined (specs/search-tool.md#reach). */
function projectRefusal(call: Call, asks: boolean): string | undefined {
  if (!asks) return;
  if (call.host.main && call.host.sessionFile !== undefined) return;
  if (call.host.main) return "this session has no session file and so no project";
  return "project scope is available to a main session only";
}

/** Resolve the sessions of a `find` or `sessions` call, or the error text (specs/search-tool.md#reach and specs/search-tool.md#result). */
interface ReachedCall {
  sessions: Reached[];
  /** The session the key of `after` names, when it is one of the sessions (specs/search-tool.md#coverage). */
  afterSession: Reached | undefined;
}

async function reachCall(call: Call): Promise<ReachedCall | { error: string }> {
  const settings = call.settings;
  const afterAddress = settings.after === undefined ? undefined : parseItemAddress(settings.after);
  const asks = asksForProject(call, afterAddress);
  const refusal = projectRefusal(call, asks);
  if (refusal !== undefined) return { error: refusal };
  // specs/search-tool.md#reach
  const namesPath =
    call.host.main && settings.session !== undefined && settings.session.startsWith("/");
  const wantsProject = asks || namesPath;
  if (wantsProject) await loadProject(call);
  const resolved = resolveSession(call.forest, settings.session ?? "", false);
  if (resolved.kind === "error") return { error: resolved.message };
  const sessions = callSessions(call.forest, settings.scope, resolved.session);
  let afterSession: Reached | undefined;
  if (afterAddress !== undefined) {
    const afterResolved = resolveSession(call.forest, afterAddress.sessionKey, true);
    if (afterResolved.kind === "error") return { error: afterResolved.message };
    if (!sessions.includes(afterResolved.session)) {
      return { error: `no item ${settings.after ?? ""} in the searched sessions` };
    }
    afterSession = afterResolved.session;
  }
  return { sessions, afterSession };
}

/** The one uncovered-sessions line of a `find` result (specs/search-tool.md#result). */
function uncoveredLine(call: Call, uncovered: number, sessions: number): string {
  if (call.indexUnusable !== undefined) {
    return `${uncovered} of ${sessions} sessions were not searched: the search index is unavailable (${call.indexUnusable}). Narrow the scope.`;
  }
  if (call.failedWrite !== undefined) {
    return `${uncovered} of ${sessions} sessions were not searched: the search index cannot be written (${call.failedWrite}). Narrow the scope.`;
  }
  return `${uncovered} of ${sessions} sessions are not indexed yet and were not searched; indexing continues in the background. Repeat the call later, without after, to include them.`;
}

/** The result of a `find` call (specs/search-tool.md#result): each line under its own condition, in the table's order. */
function findResult(call: Call, evaluation: FindOutcome): ToolResult {
  const shown = evaluation.hits.length;
  const indexError = call.indexUnusable ?? call.failedWrite;
  const sessions = sessionCount(call);
  const uncovered = uncoveredCount(call);
  const stopped = evaluation.stopped;
  const afterState = evaluation.afterUncovered;
  const lines: string[] = [];
  lines.push(shown === 0 ? "(no hits)" : `${shown} hits, ${call.settings.order} first`);
  for (const hit of evaluation.hits) {
    lines.push(
      hitLine(
        {
          address: hit.address,
          time: hit.time,
          kind: hit.kind,
          label: hit.label,
          isError: hit.isError === true,
          offLineage: hit.offLineage,
          length: hit.length,
          at: hit.at,
          snippet: hit.snippet,
        },
        call.zone,
      ),
    );
  }
  if (evaluation.unmatched >= 1) {
    lines.push(
      `${evaluation.unmatched} items were not matched: the pattern ran over 1000 ms on each. Simplify the pattern.`,
    );
  }
  const last = evaluation.hits[evaluation.hits.length - 1];
  let next: string | undefined;
  if (!stopped && evaluation.more && last !== undefined) {
    next = last.address;
    lines.push(`More hits follow: repeat the call with after: "${next}"`);
  }
  if (stopped && evaluation.stop !== undefined) {
    next = evaluation.stop;
    lines.push(
      `SessionSearch stopped after 5000 ms at ${evaluation.stop}: every hit of the searched sessions up to there is shown. Continue with after: "${evaluation.stop}"`,
    );
  }
  if (stopped && evaluation.stop === undefined) {
    let reason = " before any item was examined. Repeat the call.";
    if (afterState) reason = ": the session of after is not indexed yet. Repeat the call later.";
    else if (indexError !== undefined)
      reason =
        " before any item was examined: a session is too large to read without the search index.";
    lines.push(`SessionSearch stopped after 5000 ms${reason}`);
  }
  if (uncovered >= 1 && !afterState) lines.push(uncoveredLine(call, uncovered, sessions));
  const details: Record<string, unknown> = {
    action: "find",
    order: call.settings.order,
    more: !stopped && evaluation.more,
    stopped,
    sessions,
    uncovered,
    unmatched: evaluation.unmatched,
    hits: evaluation.hits.map(hitDetails),
  };
  if (next !== undefined) details.next = next;
  if (indexError !== undefined) details.indexError = indexError;
  return { content: [{ type: "text", text: lines.join("\n") }], details };
}

async function findAction(
  call: Call,
  register: (continuation: CatchUpContinuation) => void,
): Promise<ToolResult> {
  const reached = await reachCall(call);
  if ("error" in reached) return textError(reached.error);
  call.covers = await coversOf(call, reached.sessions, reached.afterSession);
  call.afterCover =
    reached.afterSession === undefined
      ? undefined
      : call.covers.find((candidate) => candidate.session === reached.afterSession);
  const exceptions: (Reached | undefined)[] = [reached.afterSession];
  if (call.covers.length === 1) {
    const only = call.covers[0];
    if (only !== undefined) exceptions.push(only.session);
  }
  await coverSessions(call, exceptions);
  if (isAborted(call)) return abortedResult();
  const settings = call.settings;
  if (settings.after !== undefined) {
    const address = parseItemAddress(settings.after);
    const cover = call.afterCover;
    if (address === undefined || cover === undefined || cover.state === "lost") {
      return textError(`no item ${settings.after} in the searched sessions`);
    }
    if (!isCovered(cover)) {
      // The session `after` names is uncovered: the call is stopped, with no stop item (specs/search-tool.md#evaluation).
      startContinuation(call, register);
      return findResult(call, {
        kind: "evaluation",
        hits: [],
        more: false,
        stopped: true,
        stop: undefined,
        unmatched: 0,
        // The after-session state of specs/search-tool.md#result needs a usable index and no failed write.
        afterUncovered: call.indexUnusable === undefined && call.failedWrite === undefined,
      });
    }
    let slot = afterSlotOf(call, cover, address);
    if (slot === undefined && cover.state === "catchup") {
      // specs/search-tool.md#coverage
      await recoverAfterSession(call, cover, false);
      if (!isCovered(cover)) {
        return textError(`no item ${settings.after} in the searched sessions`);
      }
      slot = afterSlotOf(call, cover, address);
    }
    if (slot === undefined) {
      return textError(`no item ${settings.after} in the searched sessions`);
    }
    call.after = slot;
  }
  call.query = queryOf(call);
  const evaluation = await evaluate(call);
  if (evaluation.kind === "aborted") return abortedResult();
  if (evaluation.kind === "failed") return textError(`SessionSearch failed: ${evaluation.message}`);
  if (call.afterLost) return textError(`no item ${settings.after ?? ""} in the searched sessions`);
  startContinuation(call, register);
  return findResult(call, evaluation);
}

// specs/search-tool.md#get: the `get` action

interface Neighbour {
  item: TranscriptItem;
  onLineage: boolean;
  address: string;
  sessionKey: string;
}

/** The item a `get` call answers with (specs/search-tool.md#get). */
interface Addressed {
  item: TranscriptItem;
  sessionKey: string;
  onLineage: boolean;
  address: string;
  /** The address of the paired item, when the line of step 2 has one (specs/search-tool.md#get). */
  paired: string | undefined;
  before: Neighbour[];
  after: Neighbour[];
}

type IndexedItem =
  | { kind: "item"; addressed: Addressed }
  | { kind: "missing" }
  | { kind: "stale"; row: IndexItemRow }
  | { kind: "unreadable" };

/** The partner of one row, when the row is the first of its kind with its tool-call ID (specs/session-transcript.md#transcript-items). */
function partnerRow(rows: readonly IndexItemRow[], row: IndexItemRow): IndexItemRow | undefined {
  const callId = row.callId;
  if (callId === null) return;
  if (row.kind !== "tool_call" && row.kind !== "tool_result") return;
  const own = rows.filter((other) => other.kind === row.kind && other.callId === callId);
  const first = own[0];
  if (first === undefined || first.itemId !== row.itemId) return;
  const otherKind = row.kind === "tool_call" ? "tool_result" : "tool_call";
  return rows.find((other) => other.kind === otherKind && other.callId === callId);
}

function rowAddress(sessionKey: string, row: IndexItemRow): string {
  return addressOf(sessionKey, row.entryId, row.part === "" ? undefined : row.part);
}

/** The neighbours of one side of an addressed row, or the failure that ends the `get` read (specs/search-tool.md#get). */
type NeighboursRead =
  | { kind: "neighbours"; neighbours: Neighbour[] }
  | { kind: "failure"; failure: IndexedItem };

/** The neighbours among `rows`, read from the index, or the failure that ends the read (specs/search-tool.md#get). */
function indexNeighbours(
  call: Call,
  index: SessionIndex,
  cover: Cover,
  rows: readonly IndexItemRow[],
  onLineage: (row: IndexItemRow) => boolean,
): NeighboursRead {
  const neighbours: Neighbour[] = [];
  for (const other of rows) {
    const neighbour = index.readItem(other);
    refreshIndexState(call);
    if (neighbour.status === "stale")
      return { kind: "failure", failure: { kind: "stale", row: other } };
    if (neighbour.status !== "item") return { kind: "failure", failure: { kind: "unreadable" } };
    neighbours.push({
      item: neighbour.item,
      onLineage: onLineage(other),
      address: rowAddress(cover.session.key, other),
      sessionKey: cover.session.key,
    });
  }
  return { kind: "neighbours", neighbours };
}

/** The addressed item from the index (specs/search-tool.md#get). */
function addressedFromIndex(call: Call, cover: Cover, address: ItemAddress): IndexedItem {
  const index = call.index;
  if (index === undefined || cover.fileId === undefined) return { kind: "unreadable" };
  const found = index.findItem(cover.fileId, address.entryId, address.part);
  refreshIndexState(call);
  if (!found.ok) return { kind: "unreadable" };
  const row = found.value;
  if (row === undefined) return { kind: "missing" };
  // Only the entries terminated when the call started are used (specs/search-tool.md#coverage).
  const size = cover.size ?? 0;
  if (row.offset + row.bytes + 1 > size) return { kind: "missing" };
  const read = index.readItem(row);
  refreshIndexState(call);
  if (read.status === "stale") return { kind: "stale", row };
  if (read.status !== "item") return { kind: "unreadable" };
  note(call, { phase: "read", key: cover.session.key });
  const listed = index.listItems(cover.fileId);
  refreshIndexState(call);
  if (!listed.ok) return { kind: "unreadable" };
  // specs/session-index.md#concurrent-access
  if (row.path !== cover.session.resolvedPath) return { kind: "unreadable" };
  const floor = cover.consumed ?? 0;
  if (row.consumed < floor) return { kind: "unreadable" };
  let consumed = row.consumed;
  let holdsRow = false;
  for (const other of listed.value) {
    if (other.path !== row.path) return { kind: "unreadable" };
    if (other.consumed < floor) return { kind: "unreadable" };
    if (other.consumed > consumed) consumed = other.consumed;
    // Why: `item_id` alone is a reused rowid, so the row this call read is the one on the
    // same line and part, as `probeRows` compares it.
    if (other.itemId === row.itemId && other.line === row.line && other.part === row.part) {
      holdsRow = true;
    }
  }
  if (!holdsRow) return { kind: "unreadable" };
  // The lineage is that of the entries terminated when the call started (specs/search-tool.md#coverage).
  let lineage: ReadonlySet<string> | undefined;
  if (consumed > size || cover.lineageIds !== undefined) {
    if (cover.lineageIds === undefined) {
      const computed = index.lineageWithin(cover.fileId, size);
      refreshIndexState(call);
      if (!computed.ok) return { kind: "unreadable" };
      cover.lineageIds = new Set(computed.value);
    }
    lineage = cover.lineageIds;
  }
  const onLineage = (other: IndexItemRow): boolean =>
    lineage === undefined ? other.lineage : lineage.has(other.entryId);
  const rows = listed.value.filter((other) => other.offset + other.bytes + 1 <= size);
  const position = rows.findIndex((other) => other.itemId === row.itemId);
  const context = call.settings.context;
  let before: Neighbour[] = [];
  let after: Neighbour[] = [];
  if (position >= 0 && context > 0) {
    const beforeRead = indexNeighbours(
      call,
      index,
      cover,
      rows.slice(Math.max(0, position - context), position),
      onLineage,
    );
    if (beforeRead.kind === "failure") return beforeRead.failure;
    before = beforeRead.neighbours;
    const afterRead = indexNeighbours(
      call,
      index,
      cover,
      rows.slice(position + 1, position + 1 + context),
      onLineage,
    );
    if (afterRead.kind === "failure") return afterRead.failure;
    after = afterRead.neighbours;
  }
  const partner = partnerRow(rows, row);
  return {
    kind: "item",
    addressed: {
      item: read.item,
      sessionKey: cover.session.key,
      onLineage: onLineage(row),
      address: rowAddress(cover.session.key, row),
      paired: partner === undefined ? undefined : rowAddress(cover.session.key, partner),
      before,
      after,
    },
  };
}

/** The neighbours among a slice of a direct read's items, in file order (specs/search-tool.md#get). */
function readNeighbours(cover: Cover, items: readonly TranscriptItem[]): Neighbour[] {
  return items.map((item) => ({
    item,
    onLineage: cover.onLineage?.has(item.entryId) === true,
    address: formatItemAddress(itemAddress(cover.session.key, item)),
    sessionKey: cover.session.key,
  }));
}

/** The addressed item from a direct read of its session (specs/search-tool.md#get). */
function addressedFromRead(call: Call, cover: Cover, address: ItemAddress): Addressed | undefined {
  const items = cover.items ?? [];
  const item = resolveItem(items, address);
  if (item === undefined) return;
  const ordered = items.toSorted((one, other) => {
    if (one.line !== other.line) return one.line - other.line;
    return compareParts(one.part, other.part);
  });
  const position = ordered.findIndex(
    (other) => other.entryId === item.entryId && other.part === item.part,
  );
  const context = call.settings.context;
  let before: Neighbour[] = [];
  let after: Neighbour[] = [];
  if (position >= 0 && context > 0) {
    before = readNeighbours(cover, ordered.slice(Math.max(0, position - context), position));
    after = readNeighbours(cover, ordered.slice(position + 1, position + 1 + context));
  }
  const partner = pairedItem(item, ordered);
  return {
    item,
    sessionKey: cover.session.key,
    onLineage: cover.onLineage?.has(item.entryId) === true,
    address: formatItemAddress(itemAddress(cover.session.key, item)),
    paired:
      partner === undefined
        ? undefined
        : formatItemAddress(itemAddress(cover.session.key, partner)),
    before,
    after,
  };
}

/** The hit line parts of a neighbour: no `at`, and the snippet with start position 0 (specs/search-tool.md#get). */
function neighbourParts(neighbour: Neighbour): HitLineParts {
  return {
    address: neighbour.address,
    time: neighbour.item.time,
    kind: neighbour.item.kind,
    label: neighbour.item.label,
    isError: neighbour.item.kind === "tool_result" ? neighbour.item.isError : false,
    offLineage: !neighbour.onLineage,
    length: neighbour.item.length,
    at: undefined,
    snippet: snippetOf(neighbour.item.text, 0),
  };
}

/** The `<hit>` object of a neighbour (specs/search-tool.md#get). */
function neighbourDetails(neighbour: Neighbour): Record<string, unknown> {
  return hitDetails({
    address: neighbour.address,
    sessionKey: neighbour.sessionKey,
    kind: neighbour.item.kind,
    label: neighbour.item.label,
    isError: neighbour.item.kind === "tool_result" ? neighbour.item.isError : undefined,
    offLineage: !neighbour.onLineage,
    time: neighbour.item.time,
    length: neighbour.item.length,
    at: undefined,
    snippet: snippetOf(neighbour.item.text, 0),
  });
}

/** The result of a `get` call (specs/search-tool.md#get). */
function getResult(call: Call, addressed: Addressed): ToolResult {
  const item = addressed.item;
  const settings = call.settings;
  const limit = settings.limit ?? GET_LIMIT;
  const offset = settings.offset;
  const end = Math.min(item.length, offset + limit);
  const lines: string[] = [
    hitLine(
      {
        address: addressed.address,
        time: item.time,
        kind: item.kind,
        label: item.label,
        isError: item.kind === "tool_result" ? item.isError : false,
        offLineage: !addressed.onLineage,
        length: item.length,
        at: undefined,
        snippet: undefined,
      },
      call.zone,
    ),
  ];
  if (item.kind === "tool_call") lines.push(`result: ${addressed.paired ?? "(none)"}`);
  if (item.kind === "tool_result") lines.push(`call: ${addressed.paired ?? "(none)"}`);
  lines.push(...pageLines(item.text.slice(offset, end), offset, item.length));
  if (addressed.before.length > 0) {
    lines.push("Before:");
    for (const neighbour of addressed.before) {
      lines.push(hitLine(neighbourParts(neighbour), call.zone));
    }
  }
  if (addressed.after.length > 0) {
    lines.push("After:");
    for (const neighbour of addressed.after) {
      lines.push(hitLine(neighbourParts(neighbour), call.zone));
    }
  }
  const details: Record<string, unknown> = {
    action: "get",
    address: addressed.address,
    session: addressed.sessionKey,
    kind: item.kind,
    offLineage: !addressed.onLineage,
    time: item.time,
    length: item.length,
    offset,
    end,
    before: addressed.before.map(neighbourDetails),
    after: addressed.after.map(neighbourDetails),
  };
  if (item.label !== undefined) details.label = item.label;
  if (item.kind === "tool_result") details.isError = item.isError;
  if (addressed.paired !== undefined) details.paired = addressed.paired;
  return { content: [{ type: "text", text: lines.join("\n") }], details };
}

/** True when covering found the file not readable as a session file (specs/search-tool.md#coverage). */
function coverLost(cover: Cover): boolean {
  return cover.state === "lost";
}

/** The item a `get` call's address names, with its session, or the result that replaces it (specs/search-tool.md#get). */
async function lookUp(
  call: Call,
  settings: Settings,
): Promise<{ addressed: Addressed; session: Reached } | ToolResult> {
  const addressText = settings.address ?? "";
  const address = parseItemAddress(addressText);
  if (address === undefined) {
    return textError("address must be an item address such as self:1a2b3c4d or self:1a2b3c4d.0");
  }
  const asks = asksForProject(call, address);
  const refusal = projectRefusal(call, asks);
  if (refusal !== undefined) return textError(refusal);
  if (asks) await loadProject(call);
  const resolved = resolveSession(call.forest, address.sessionKey, true);
  if (resolved.kind === "error") return textError(resolved.message);
  const session = resolved.session;
  call.covers = await coversOf(call, [session]);
  await coverSessions(call, [session]);
  if (isAborted(call)) return abortedResult();
  const cover = call.covers[0];
  if (cover === undefined) return textError(`no item ${addressText}`);
  if (cover.state === "lost") {
    // The file is not a session of the call: its key names no session (specs/search-tool.md#coverage).
    return textError(`unknown session "${address.sessionKey}"`);
  }
  let addressed: Addressed | undefined;
  if (cover.state === "catchup" && !cover.dropped) {
    const outcome = addressedFromIndex(call, cover, address);
    if (outcome.kind === "item") {
      addressed = outcome.addressed;
    } else if (outcome.kind === "missing") {
      return textError(`no item ${addressText}`);
    } else {
      if (outcome.kind === "stale") await resetStaleRow(call, outcome.row);
      // A stale row, or rows the call cannot read: answer from a direct read (specs/search-tool.md#coverage).
      await coverDirectly(call, cover);
      if (isAborted(call)) return abortedResult();
    }
  } else if (cover.state !== "direct" || cover.dropped) {
    await coverDirectly(call, cover);
    if (isAborted(call)) return abortedResult();
  }
  if (addressed === undefined) {
    if (coverLost(cover)) {
      // The file is not readable as a session file: its key names no session (specs/search-tool.md#coverage).
      return textError(`unknown session "${address.sessionKey}"`);
    }
    addressed = addressedFromRead(call, cover, address);
  }
  if (addressed === undefined) return textError(`no item ${addressText}`);
  return { addressed, session };
}

/** The agent directory of the session that ran the tasks of `session`'s items (specs/search-tool.md#full-output). */
function taskDirectoryOf(call: Call, session: Reached): string {
  if (session.key === "self") return call.host.agentDirectory;
  const id = session.header?.sessionId;
  const belowRoot = session.stems.length > 0;
  const toolLog =
    belowRoot && id !== undefined && basename(session.path) === `script-${safeName(id)}.jsonl`;
  return toolLog ? dirname(session.path) : agentsDirOf(session.path);
}

async function getAction(call: Call, settings: Settings): Promise<ToolResult> {
  const found = await lookUp(call, settings);
  if (!("addressed" in found)) return found;
  const { addressed, session } = found;
  const item = addressed.item;
  if (settings.fullOutput) {
    const address = settings.address ?? "";
    if (item.kind !== "tool_result") {
      return textError(`fullOutput needs a tool_result item: ${address} is a ${item.kind} item`);
    }
    const taskId = item.taskId;
    if (taskId === undefined || !TASK_ID.test(taskId)) {
      return textError(`${address} records no task, so it has no output file`);
    }
    return fullOutput(call, { address, taskId, agentDirectory: taskDirectoryOf(call, session) });
  }
  if (settings.offset > item.length) {
    return textError(
      `offset ${settings.offset} is past the end of the text (${item.length} characters)`,
    );
  }
  return getResult(call, addressed);
}

// specs/search-tool.md#sessions: the `sessions` action

/** The snippet of the first `user` item among the entries of a file's first 50 lines (specs/search-tool.md#sessions). */
function previewOf(read: SessionRead | undefined): string {
  if (read === undefined) return "(no user message)";
  for (const item of sessionItems(read.entries)) {
    if (item.kind !== "user") continue;
    return snippetOf(item.text, 0);
  }
  return "(no user message)";
}

/** The preview of one session, read from its file's first 50 lines (specs/search-tool.md#sessions). */
async function previewAt(call: Call, path: string, size: number): Promise<string> {
  const outcome = await readSessionChunked(path, {
    to: size,
    maxLines: PREVIEW_LINES,
    chunkBytes: PREVIEW_CHUNK_BYTES,
    call,
    key: path,
  });
  if (outcome.kind !== "read") return "(no user message)";
  return previewOf(outcome.read);
}

// specs/search-tool.md#sessions
function byMtimeThenKey(
  mtimes: ReadonlyMap<string, number | undefined>,
): (one: Reached, other: Reached) => number {
  return (one, other) => {
    const delta = (mtimes.get(other.path) ?? 0) - (mtimes.get(one.path) ?? 0);
    if (delta !== 0) return delta;
    return compareStrings(one.key, other.key);
  };
}

// specs/search-tool.md#sessions
function treeListing(
  sessions: readonly Reached[],
  root: Reached,
  mtimes: ReadonlyMap<string, number | undefined>,
): Reached[] {
  const childrenOf = (parent: Reached): Reached[] => {
    const children = sessions.filter(
      (session) =>
        session.stems.length === parent.stems.length + 1 && isBeneath(session.stems, parent.stems),
    );
    return children.toSorted(byMtimeThenKey(mtimes));
  };
  const ordered: Reached[] = [];
  const visit = (session: Reached): void => {
    ordered.push(session);
    for (const child of childrenOf(session)) visit(child);
  };
  visit(root);
  return ordered;
}

/** The result of a `sessions` call (specs/search-tool.md#sessions). */
async function sessionsAction(call: Call, settings: Settings): Promise<ToolResult> {
  const value = settings.session;
  const asks = settings.scope === "project" || (value !== undefined && value.startsWith("~"));
  const refusal = projectRefusal(call, asks);
  if (refusal !== undefined) return textError(refusal);
  const namesPath = call.host.main && value !== undefined && value.startsWith("/");
  if (asks || namesPath) await loadProject(call);
  const resolved = resolveSession(call.forest, settings.session ?? "", false);
  if (resolved.kind === "error") return textError(resolved.message);
  const sessions = callSessions(call.forest, settings.scope, resolved.session);
  const mtimes = new Map<string, number | undefined>();
  for (const session of sessions) {
    const stamp = stampOf(session.path);
    mtimes.set(session.path, stamp === undefined ? undefined : stamp.mtime);
  }
  let ordered: Reached[];
  if (settings.scope === "project") {
    const first = sessions[0];
    const rest = sessions.slice(1).toSorted(byMtimeThenKey(mtimes));
    ordered = first === undefined ? rest : [first, ...rest];
  } else {
    // specs/search-tool.md#sessions
    ordered = treeListing(sessions, resolved.session, mtimes);
  }
  const kept: Reached[] = [];
  for (const session of ordered) {
    const mtime = mtimes.get(session.path);
    if (mtime === undefined) {
      if (settings.since === undefined && settings.until === undefined) kept.push(session);
      continue;
    }
    if (settings.since !== undefined && mtime < settings.since) continue;
    if (settings.until !== undefined && mtime >= settings.until) continue;
    kept.push(session);
  }
  const limit = settings.limit ?? SESSIONS_LIMIT;
  const listed = kept.slice(0, limit);
  const lines: string[] = [];
  const entries: Record<string, unknown>[] = [];
  for (const session of listed) {
    const stamp = stampOf(session.path);
    const header = session.header;
    if (stamp === undefined || header === undefined) {
      lines.push(`${session.key} \u00b7 (no session file)`);
      entries.push({
        key: session.key,
        path: null,
        startedAt: null,
        bytes: null,
        modifiedAt: null,
        preview: null,
      });
      continue;
    }
    const preview = await previewAt(call, session.path, stamp.size);
    if (isAborted(call)) return abortedResult();
    lines.push(
      `${session.key} \u00b7 ${localStamp(header.time, call.zone)} \u00b7 ${stamp.size} bytes \u00b7 modified ${localStamp(stamp.mtime, call.zone)} \u00b7 ${preview}`,
    );
    entries.push({
      key: session.key,
      path: session.path,
      startedAt: header.time,
      bytes: stamp.size,
      modifiedAt: stamp.mtime,
      preview,
    });
  }
  if (kept.length > listed.length) {
    lines.push(`\u2026 ${kept.length - listed.length} more sessions`);
  }
  const text = lines.length === 0 ? "(no sessions)" : lines.join("\n");
  return {
    content: [{ type: "text", text }],
    details: {
      action: "sessions",
      scope: settings.scope,
      total: kept.length,
      sessions: entries,
    },
  };
}

export function searchRuntime(options: SearchRuntimeOptions): SearchRuntime {
  const now = options.now ?? (() => Date.now());
  // specs/search-tool.md#test-seam: a lowered value that breaks a rule throws here.
  const limits = stepLimitsOf(options.limits);
  const running = new Set<Promise<unknown>>();

  async function execute(invocation: SearchInvocation): Promise<ToolResult> {
    const fields: Record<string, unknown> = isPlainObject(invocation.params)
      ? invocation.params
      : {};
    const started = now();
    const action = memberOf(SEARCH_ACTIONS, fields.action);
    if (action === undefined) {
      return textError("action must be one of find, get, or sessions");
    }
    const checked = checkCall(action, fields, started);
    if (checked.kind === "error") return textError(checked.message);
    const call: Call = {
      settings: checked.settings,
      action,
      host: invocation,
      zone: options.zone,
      now,
      pace: makePacer(),
      progress: options.progress,
      signal: invocation.signal,
      started,
      coveringDeadline: started + COVERING_MS,
      budgetDeadline: started + BUDGET_MS,
      indexPath: options.indexPath,
      busyTimeoutMs: options.busyTimeoutMs,
      bootDeadline: options.bootDeadline,
      forest: emptyForest(invocation),
      index: undefined,
      indexUnusable: undefined,
      failedWrite: undefined,
      covers: [],
      query: undefined,
      after: undefined,
      afterCover: undefined,
      afterLost: false,
      afterRecovered: false,
      sources: [],
      evaluator: undefined,
      headerOf: undefined,
      onItemRead: options.onItemRead,
      projectLoaded: false,
      knownVersion: undefined,
      makeEvaluator: options.makeEvaluator,
      continuation: undefined,
      limits,
    };
    note(call, { phase: "start" });
    try {
      const address = checked.settings.address ?? "";
      if (checked.settings.fullOutput && TASK_ID.test(address)) {
        const agentDirectory = invocation.agentDirectory;
        return await fullOutput(call, { address, taskId: address, agentDirectory });
      }
      if (action !== "sessions") {
        const opened = openSessionIndex({
          path: call.indexPath,
          busyTimeoutMs: call.busyTimeoutMs,
          probeByIdRows: limits.probeByIdRows,
        });
        if (opened.ok) call.index = opened.index;
        else call.indexUnusable = opened.reason;
      }
      const forest = await discoverForest(call, false);
      call.forest = forest;
      const register = (continuation: CatchUpContinuation): void => {
        continuations.add(continuation);
        const settled = continuation.done.then((outcome) => {
          continuations.delete(continuation);
          running.delete(settled);
          call.index?.close();
          return outcome;
        });
        running.add(settled);
      };
      if (isAborted(call)) return abortedResult();
      if (action === "sessions") return await sessionsAction(call, checked.settings);
      if (action === "get") return await getAction(call, checked.settings);
      return await findAction(call, register);
    } finally {
      call.evaluator?.close();
      if (call.continuation === undefined) call.index?.close();
    }
  }

  const continuations = new Set<CatchUpContinuation>();

  return {
    execute,
    /** Stop every continuation of catch-up: the boot window ends (specs/search-tool.md#coverage). */
    stop(): void {
      for (const continuation of continuations) continuation.stop();
      continuations.clear();
    },
    async backgroundDone(): Promise<void> {
      await Promise.allSettled(running);
    },
  };
}

/** The `SessionSearch` tool definition the host registers (specs/search-tool.md#registration). */
export function makeSearchTool(deps: SearchToolDeps) {
  return defineTool({
    name: SEARCH_TOOL_NAME,
    label: SEARCH_TOOL_NAME,
    description: SEARCH_DESCRIPTION,
    promptSnippet: SEARCH_PROMPT_SNIPPET,
    promptGuidelines: [...SEARCH_PROMPT_GUIDELINES],
    parameters: searchParameterSchema,
    async execute(
      _toolCallId: string,
      params: SearchToolParams,
      signal: AbortSignal | undefined,
      _onUpdate: ((partial: ToolResult) => void) | undefined,
      ctx: ExtensionToolContext,
    ): Promise<ToolResult> {
      const host = deps.host(ctx);
      return deps.runtime.execute({ ...host, params, signal });
    },
  });
}
