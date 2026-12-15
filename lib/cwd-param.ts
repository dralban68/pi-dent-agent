import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/** The `cwd` parameter of `Agent`, `Script`, and `Bash` (specs/task.md#cwd-parameter). */
export function resolveCwdParam(
  value: string | undefined,
  sessionCwd: string,
): { cwd: string | undefined } | { error: string } {
  if (value === undefined || value.trim() === "") return { cwd: undefined };
  const cwd = isAbsolute(value) ? value : resolve(sessionCwd, value);
  let ok = false;
  try {
    ok = statSync(cwd).isDirectory();
    // ast-grep-ignore: no-empty-catch -- probe: a miss is returned as the not-a-directory error
  } catch {}
  return ok ? { cwd } : { error: `cwd is not an existing directory: ${cwd}` };
}
