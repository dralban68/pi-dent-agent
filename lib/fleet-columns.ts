import type { SQLOutputValue } from "node:sqlite";

/**
 * Typed reads of a local session store row (specs/session-store.md#messages). A column of another
 * type is a corrupt row: each read throws, naming the column, rather than substituting a value.
 */

export function integerColumn(row: Record<string, SQLOutputValue>, column: string): number {
  const value = row[column];
  if (typeof value === "number") return value;
  throw new Error(`session store column ${column} holds no integer`);
}

export function textColumn(row: Record<string, SQLOutputValue>, column: string): string {
  const value = row[column];
  if (typeof value === "string") return value;
  throw new Error(`session store column ${column} holds no text`);
}

export function nullableTextColumn(
  row: Record<string, SQLOutputValue>,
  column: string,
): string | null {
  const value = row[column];
  if (value === null || typeof value === "string") return value;
  throw new Error(`session store column ${column} holds neither text nor null`);
}
