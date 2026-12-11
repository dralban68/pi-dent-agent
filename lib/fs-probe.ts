import { type Stats, existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { errorCode } from "./util.ts";

/**
 * A file's real path, symbolic links and `..` segments resolved (specs/agent-tool.md#resume); a
 * path that cannot be resolved compares as resolved. Two rows name one session file when this
 * yields one value for both.
 */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A path's `stat`, or none when the path does not exist or cannot be examined; the
 * dispatch caller reports none as its pre-start rejection.
 */
export function statOrUndefined(path: string): Stats | undefined {
  try {
    return statSync(path);
    // ast-grep-ignore: no-catch-return-silently -- its one caller reports undefined as the not-found rejection
  } catch {
    return undefined;
  }
}

/**
 * Whether a path names a regular file, or cannot be examined: the reader then meets the
 * failure when opening it (specs/agent-tool.md#result-contract, #resume).
 */
export function mayBeFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    const code = errorCode(error);
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * How `sameFile` examines a path: its stat, and the resolution of one that does not exist.
 */
export interface PathIdentity {
  /** A path's stat, or undefined when it does not exist; a path the probe cannot examine is the caller's to report. */
  readonly stat: (path: string) => Stats | undefined;
  /** The path with symbolic links resolved as far as it exists. */
  readonly resolveMissing: (path: string) => string;
}

/**
 * True when two paths name one file (specs/session-index.md#location, specs/task-ledger.md#location): the device
 * and inode decide when both exist, so a differently-cased name on a case-insensitive volume and a hard link are
 * the same file; otherwise the resolved paths decide.
 */
export function sameFile(one: string, other: string, identity: PathIdentity): boolean {
  const first = identity.stat(one);
  const second = identity.stat(other);
  if (first !== undefined && second !== undefined) {
    return first.dev === second.dev && first.ino === second.ino;
  }
  return identity.resolveMissing(one) === identity.resolveMissing(other);
}

/** The path with symbolic links resolved as far as it exists. */
export function resolvedPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(resolvedPath(parent), basename(absolute));
}
