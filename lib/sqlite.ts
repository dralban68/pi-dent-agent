/**
 * Helpers shared by the SQLite stores of the session index and the task ledger: the location of a
 * database file, value guards, error classification, and single-value reads.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { errorMessage, isPlainObject } from "./util.ts";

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

export function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The number in `column` of the one row `sql` returns; 0 when it returns no row or no number. */
export function singleNumber(db: DatabaseSync, sql: string, column: string): number {
  const row = db.prepare(sql).get();
  return isPlainObject(row) ? (numberOf(row[column]) ?? 0) : 0;
}

/** The `user_version` of the open database (specs/session-index.md#location, specs/task-ledger.md#location). */
export function userVersion(db: DatabaseSync): number {
  return singleNumber(db, "PRAGMA user_version", "user_version");
}

/** The number of tables in the open database (specs/session-index.md#location, specs/task-ledger.md#location). */
export function tableCount(db: DatabaseSync): number {
  return singleNumber(db, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'", "n");
}

const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function sqliteCode(error: unknown): number | undefined {
  if (!isPlainObject(error)) return;
  const code = error.errcode;
  if (typeof code !== "number") return;
  return code & 0xff;
}

/** A transaction that cannot begin within the busy timeout: attempted again, never a failure (specs/session-index.md#concurrent-access, specs/task-ledger.md#concurrent-access). */
export function isBusyError(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_BUSY;
  return errorMessage(error).toLowerCase().includes("database is locked");
}

/** True when SQLite reported that the file is not a database or is malformed (specs/session-index.md#failures, specs/task-ledger.md#failures). */
export function isCorruptError(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
  const message = errorMessage(error).toLowerCase();
  return message.includes("not a database") || message.includes("malformed");
}
