import assert from "node:assert/strict";
import test from "node:test";
import { LEDGER_SCHEMA } from "../../lib/task-ledger-sqlite.ts";
import { hostTagsOf } from "../../lib/task-tags.ts";
import { inserted, openLedger, raw, tempDir, userVersionOf } from "./support.ts";

/**
 * Ledger tag rows per specs/task-ledger.md#tag-row, specs/task-ledger.md#location and
 * specs/task-ledger.md#sweep.
 */

const tags = hostTagsOf({ id: "ui-1", namespace: "demo", path: "scripts/app.ts", root: "/p/demo" });

function tagRows(path: string): Array<{ row_id: string; key: string; value: string }> {
  const db = raw(path);
  try {
    return db
      .prepare("SELECT row_id, key, value FROM task_tags ORDER BY row_id, key")
      .all()
      .map((row) => ({
        row_id: String(row.row_id),
        key: String(row.key),
        value: String(row.value),
      }));
  } finally {
    db.close();
  }
}

function taskCount(path: string): number {
  const db = raw(path);
  try {
    const row = db.prepare("SELECT count(*) AS n FROM tasks").get();
    return typeof row?.n === "number" ? row.n : -1;
  } finally {
    db.close();
  }
}

/** A version 1 file of the format before `task_tags`, holding the schema's other statements. */
function oldVersionOneFile(dir: string): string {
  const path = `${dir}/tasks-v1.sqlite`;
  const db = raw(path);
  try {
    db.exec(LEDGER_SCHEMA);
    db.exec("DROP INDEX task_tags_key_value;");
    db.exec("DROP TABLE task_tags;");
    db.exec("PRAGMA user_version = 1;");
  } finally {
    db.close();
  }
  return path;
}

test("an old version 1 file gains task_tags at opening, keeps user_version 1 and stays usable", async () => {
  const path = oldVersionOneFile(tempDir());
  const { ledger, notices } = openLedger({ path });
  await ledger.flushed();
  assert.equal(ledger.unusableReason(), undefined);
  assert.deepEqual(notices, []);
  assert.equal(userVersionOf(path), 1, "the format version stays 1");
  const db = raw(path);
  try {
    assert.deepEqual(
      db
        .prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'task_tags%' ORDER BY name")
        .all()
        .map((row) => `${String(row.type)} ${String(row.name)}`),
      ["table task_tags", "index task_tags_key_value"],
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_tags").get()?.n, 0);
  } finally {
    db.close();
  }
  // The upgraded file is usable: a register writes its tags (specs/task-ledger.md#tag-row).
  const rowId = inserted(ledger, { tags });
  await ledger.flushed();
  assert.equal(tagRows(path).length, 4);
  assert.equal(tagRows(path)[0]?.row_id, rowId);
  ledger.close();
});

test("register inserts one tag row per tag in the same transaction; no tags inserts none", async () => {
  const { ledger, path } = openLedger();
  const tagged = inserted(ledger, { tags });
  const untagged = inserted(ledger, { taskId: "0badf00d", kind: "bash" });
  const fleet = inserted(ledger, { taskId: "0badf00e", tags: { "dent.ui": "ui-2" } });
  await ledger.flushed();
  assert.deepEqual(
    tagRows(path)
      .filter((row) => row.row_id === tagged)
      .map((row) => `${row.key}=${row.value}`),
    ["dent.plugin=demo", "dent.root=/p/demo", "dent.script=scripts/app.ts", "dent.ui=ui-1"],
  );
  assert.equal(
    tagRows(path).filter((row) => row.row_id === untagged).length,
    0,
    "a row without tags has no tag row",
  );
  assert.deepEqual(
    tagRows(path)
      .filter((row) => row.row_id === fleet)
      .map((row) => `${row.key}=${row.value}`),
    ["dent.ui=ui-2"],
  );
  ledger.close();
});

test("a failing tag insert rolls its transaction back and makes the ledger unusable", async () => {
  const { ledger, path, notices } = openLedger();
  await ledger.flushed();
  ledger.close();
  // A tag row the table refuses: the ledger row's insert must roll back with it.
  const db = raw(path);
  try {
    db.exec("DROP TABLE task_tags;");
    db.exec(
      `CREATE TABLE task_tags (row_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL
         CHECK (value <> 'boom'), PRIMARY KEY (row_id, key)) WITHOUT ROWID;`,
    );
  } finally {
    db.close();
  }
  const second = openLedger({ path });
  const before = taskCount(path);
  inserted(second.ledger, { tags: { "dent.plugin": "boom" } });
  await second.ledger.flushed();
  assert.match(
    second.ledger.unusableReason() ?? "",
    /boom|constraint/i,
    "the ledger is unusable by the error's message",
  );
  assert.deepEqual(notices, []);
  assert.equal(taskCount(path), before, "the ledger row's insert is rolled back");
  assert.equal(tagRows(path).length, 0);
  assert.equal(second.notices.length, 1);
  assert.equal(second.notices[0]?.level, "warning");
  assert.match(second.notices[0]?.message ?? "", /^pi-dent: task ledger unavailable: /);
  second.ledger.close();
});

test("the sweep deletes the tag rows whose ledger row is gone, and no others", async () => {
  const first = openLedger();
  const kept = inserted(first.ledger, { tags });
  const gone = inserted(first.ledger, { taskId: "0badf00d", tags: { "dent.ui": "ui-2" } });
  await first.ledger.flushed();
  first.ledger.close();
  // A tag row an older process's delete left behind.
  const db = raw(first.path);
  try {
    db.prepare("DELETE FROM tasks WHERE row_id = ?").run(gone);
    db.prepare("INSERT INTO task_tags (row_id, key, value) VALUES (?, 'dent.plugin', 'ghost')").run(
      "11111111-2222-4333-8444-555555555555",
    );
  } finally {
    db.close();
  }
  const second = openLedger({ path: first.path });
  await second.ledger.flushed();
  assert.deepEqual(new Set(tagRows(first.path).map((row) => row.row_id)), new Set([kept]));
  assert.deepEqual(second.notices, []);
  second.ledger.close();
});
