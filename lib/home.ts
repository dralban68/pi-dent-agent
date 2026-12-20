import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** specs/config-file.md#pi-dent-dir */
export const PI_DENT_DIR_ENV = "PI_DENT_DIR";

function effectiveValue(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const configured = env[PI_DENT_DIR_ENV];
  return configured !== undefined && /\S/.test(configured) ? configured : undefined;
}

/** specs/config-file.md#pi-dent-dir */
export function piDentDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  cwd: string = process.cwd(),
): string {
  const configured = effectiveValue(env);
  return configured === undefined ? resolve(cwd, home, ".pi", "pi-dent") : resolve(cwd, configured);
}

/** specs/config-file.md#pi-dent-dir: rewrites an effective relative `PI_DENT_DIR` of `env` to its absolute path. */
export function absolutizePiDentDir(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): void {
  const configured = effectiveValue(env);
  if (configured !== undefined && !isAbsolute(configured)) {
    env[PI_DENT_DIR_ENV] = resolve(cwd, configured);
  }
}
