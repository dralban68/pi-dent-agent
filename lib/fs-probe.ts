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

export interface PathIdentity {
  readonly stat: (path: string) => Stats | undefined;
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

export function resolvedPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(resolvedPath(parent), basename(absolute));
}
