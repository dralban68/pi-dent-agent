/**
 * Helpers shared by the SQLite stores of the session index and the task ledger: the location of a
 * database file, value guards, error classification, and single-value reads.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** Resolves a database file's path from an environment and a home directory. */
export type DatabaseLocator = (
  env?: Readonly<Record<string, string | undefined>>,
  home?: string,
) => string;

/**
 * The locator of a database file: the value of `variable` when set and non-empty, else `fileName`
 * under `<home>/.pi/pi-dent/`. The environment and home default to the process's, read at each call.
 */
export function databaseLocator(variable: string, fileName: string): DatabaseLocator {
  return (env = process.env, home = homedir()) => {
    const configured = env[variable];
    if (configured !== undefined && configured.length > 0) return configured;
    return join(home, ".pi", "pi-dent", fileName);
  };
}
