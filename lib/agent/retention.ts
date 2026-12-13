import { lstatSync, mkdirSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { HostSession } from "../host.ts";
import { errorCode } from "../util.ts";

/**
 * Agent session directories and their retention (specs/agent-tool.md#retention-sweep): where a
 * session's child directories live, which of them the sweep deletes, and the directory timeout
 * that marks a session's own directory at its end.
 */

/**
 * Whether any of `dir`, every entry inside it at any depth, or `extra` paths has a
 * modification time of `cutoff` or later. Stops at the first one; symlinks are not
 * followed; an entry or listing that cannot be read counts as recent, so the
 * directory is left whole (specs/agent-tool.md#retention-sweep).
 */
function isActiveSince(dir: string, cutoff: number, extra: readonly string[] = []): boolean {
  const recent = (path: string): boolean => {
    try {
      return lstatSync(path).mtimeMs >= cutoff;
    } catch (error) {
      // Absent is old; an unreadable time leaves the directory whole, unreported
      // (specs/agent-tool.md#retention-sweep).
      return errorCode(error) !== "ENOENT";
    }
  };
  const visit = (path: string): boolean => {
    if (recent(path)) return true;
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch (error) {
      // A directory removed meanwhile has no newer entry; an unreadable listing leaves the
      // directory whole, unreported (specs/agent-tool.md#retention-sweep).
      return errorCode(error) !== "ENOENT";
    }
    return entries.some((entry) => {
      const child = join(path, entry.name);
      return entry.isDirectory() ? visit(child) : recent(child);
    });
  };
  if (visit(dir)) return true;
  return extra.some(recent);
}

/**
 * The retention sweep (specs/agent-tool.md#retention-sweep): at boot-window start only,
 * delete each top-level agent directory (`<stem>.agents` in a session-store
 * project directory, or a directory under `<tmpdir>/pi-dent-sessions/`) whose
 * last activity is older than `PI_DENT_SESSION_TTL_DAYS` days, whole, unless it is
 * or contains the agent directory of a live session (`liveDirs`; undefined —
 * the store was unreadable — deletes no agent directory). Output files have no
 * sweep of their own: they are deleted only with their agent directory. Nothing
 * else is deleted.
 */
export function retentionSweep(ttlDays: number, liveDirs: readonly string[] | undefined): void {
  const cutoff = Date.now() - ttlDays * 86_400_000;
  const live = (liveDirs ?? []).map((dir) => resolve(dir));
  const pruneIfOld = (path: string, sessionFile?: string) => {
    if (liveDirs === undefined) return;
    const top = resolve(path);
    if (live.some((dir) => dir === top || dir.startsWith(top + sep))) return;
    try {
      if (!isActiveSince(path, cutoff, sessionFile ? [sessionFile] : [])) {
        rmSync(path, { recursive: true, force: true });
      }
      // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep
    } catch {
      // An agent directory the sweep cannot delete is left in place; no failure is reported
      // (specs/agent-tool.md#retention-sweep).
    }
  };
  const sweepAgentsDirs = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
      // ast-grep-ignore: no-catch-return-silently -- specs/agent-tool.md#retention-sweep: an unreadable directory is left
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.endsWith(".agents")) {
        const stem = entry.name.slice(0, -".agents".length);
        pruneIfOld(join(dir, entry.name), join(dir, `${stem}.jsonl`));
      }
    }
  };
  try {
    for (const entry of readdirSync(join(tmpdir(), "pi-dent-sessions"), { withFileTypes: true })) {
      if (entry.isDirectory()) pruneIfOld(join(tmpdir(), "pi-dent-sessions", entry.name));
    }
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: no fallback root to sweep
  } catch {
    // No fallback root.
  }
  try {
    const sessionsRoot = join(getAgentDir(), "sessions");
    for (const project of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (project.isDirectory()) sweepAgentsDirs(join(sessionsRoot, project.name));
    }
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: no sessions root to sweep
  } catch {
    // No sessions root.
  }
}

/** A session's agent directory: `<sessionDir>/<sessionStem>.agents/`, else under `<tmpdir>/pi-dent-sessions/`. */
export function agentsDirFor(sessionFile: string | undefined, sessionId: string): string {
  if (sessionFile) {
    const stem = basename(sessionFile).replace(/\.jsonl$/, "");
    return join(dirname(sessionFile), `${stem}.agents`);
  }
  return join(tmpdir(), "pi-dent-sessions", sessionId);
}

/**
 * The agent directory of the session a host adapter speaks for (specs/agent-tool.md#child-session): the value `openMainSessionDir` creates and exposes, computed
 * from the host rather than read from the environment, so a child session's
 * tools never resolve the main session's directory.
 */
export function agentDirForHost(host: HostSession): string {
  return agentsDirFor(host.sessionFile(), host.sessionId());
}

/**
 * Create the main session's agent directory and expose it as `PI_DENT_SESSION_DIR`
 * in the process environment (specs/agent-tool.md#child-session). A failure leaves the
 * variable unset.
 */
export function openMainSessionDir(sessionFile: string | undefined, sessionId: string): void {
  const dir = agentsDirFor(sessionFile, sessionId);
  try {
    mkdirSync(dir, { recursive: true });
    process.env.PI_DENT_SESSION_DIR = dir;
  } catch {
    delete process.env.PI_DENT_SESSION_DIR;
  }
}

/**
 * Refresh the directory's modification time (the end of the session, specs/agent-tool.md#retention-sweep) and unset `PI_DENT_SESSION_DIR`; never removes the directory.
 */
export function closeMainSessionDir(sessionFile: string | undefined, sessionId: string): void {
  const dir = agentsDirFor(sessionFile, sessionId);
  if (process.env.PI_DENT_SESSION_DIR === dir) delete process.env.PI_DENT_SESSION_DIR;
  try {
    const now = new Date();
    utimesSync(dir, now, now);
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: a failure to set the time is not reported
  } catch {
    // Absent or unwritable.
  }
}
