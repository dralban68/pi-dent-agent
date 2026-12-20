import { homedir } from "node:os";
import { join } from "node:path";

/** specs/config-file.md#pi-dent-dir */
export const PI_DENT_DIR_ENV = "PI_DENT_DIR";

/** specs/config-file.md#pi-dent-dir */
export function piDentDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const configured = env[PI_DENT_DIR_ENV];
  if (configured !== undefined && /\S/.test(configured)) return configured;
  return join(home, ".pi", "pi-dent");
}
