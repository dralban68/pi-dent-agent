import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { singleNumber, userVersion, withReadOnlyDatabase } from "../lib/sqlite.ts";

// specs/session-index.md#failures and specs/task-ledger.md#failures: a probe reads a file on a
// read-only connection, and a file that cannot be read is classified instead of thrown.
function scratch(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "sqlite-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function databaseAt(path: string, version: number): void {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE t (a);");
  db.exec(`PRAGMA user_version = ${version};`);
  db.close();
}

test("withReadOnlyDatabase: the read's value and a file that is corrupt or cannot be opened", (t) => {
  const root = scratch(t);
  const path = join(root, "store.sqlite");
  databaseAt(path, 7);
  assert.deepEqual(withReadOnlyDatabase(path, undefined, userVersion), { kind: "read", value: 7 });
  assert.deepEqual(
    withReadOnlyDatabase(path, 10, (db) => singleNumber(db, "PRAGMA user_version", "user_version")),
    { kind: "read", value: 7 },
  );

  const garbage = join(root, "garbage.sqlite");
  writeFileSync(garbage, "this file is not a database");
  const corrupt = withReadOnlyDatabase(garbage, undefined, userVersion);
  assert.equal(corrupt.kind, "corrupt", "a file that is not a database is corrupt");
  assert.equal(corrupt.kind === "corrupt" && corrupt.error instanceof Error, true);

  assert.deepEqual(
    withReadOnlyDatabase(join(root, "absent", "store.sqlite"), undefined, userVersion),
    {
      kind: "unreadable",
    },
  );
  assert.deepEqual(withReadOnlyDatabase(root, undefined, userVersion), { kind: "unreadable" });
});

// A read-only connection waits the timeout given before it reports the lock of a writer, so the
// caller can attempt the probe again (specs/task-ledger.md#concurrent-access).
test("withReadOnlyDatabase: a file a writer holds exclusively is busy", (t) => {
  const root = scratch(t);
  const path = join(root, "store.sqlite");
  databaseAt(path, 3);
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec("PRAGMA journal_mode = DELETE;");
  writer.exec("BEGIN EXCLUSIVE");
  assert.deepEqual(withReadOnlyDatabase(path, 1, userVersion), { kind: "busy" });
  writer.exec("COMMIT");
  assert.deepEqual(withReadOnlyDatabase(path, 1, userVersion), { kind: "read", value: 3 });
});
