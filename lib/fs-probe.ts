import { type Stats, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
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
