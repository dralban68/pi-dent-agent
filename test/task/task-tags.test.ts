import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskRegistry, type AgentTaskRow } from "../../lib/registry.ts";
import { hostTagsOf, sortedTags, withHostTags, type TaskTags } from "../../lib/task-tags.ts";
import { readRecord, recordFileName, writeRunningRecord } from "../../lib/task-record.ts";
import { rebuildInterruptedTasks } from "../../lib/task-rebuild.ts";
import { taskFeedTasks } from "../../lib/task-feed.ts";
import { TaskDetailFeed } from "../../lib/task-detail-feed.ts";
import {
  childScope,
  LedgerHolder,
  LedgerTap,
  NestedCalls,
  parentRowOf,
  type LedgerScope,
} from "../../lib/task-ledger-wiring.ts";
import { at, must } from "../support/must.ts";

/**
 * Task tags conformance per specs/task-registry.md#tags, specs/task.md#task-feed,
 * specs/task.md#task-detail-feed and specs/task-record.md#format.
 */

const pluginTags: TaskTags = hostTagsOf({
  id: "ui-1",
  namespace: "demo",
  path: "scripts/app.ts",
  root: "/plugins/demo",
});

const reg = (): TaskRegistry => new TaskRegistry(() => undefined);

/** A registry whose rows are filed under `scope`, with the parent-row rules of specs/task-ledger.md#parent-row. */
function scopedRegistry(scope: LedgerScope): TaskRegistry {
  return new TaskRegistry(() => undefined, undefined, undefined, new LedgerTap(scope), {
    parentRow: (toolCallId) => parentRowOf(scope, toolCallId),
  });
}

function mainScope(): LedgerScope {
  return {
    holder: new LedgerHolder(),
    sessionId: () => "session-a",
    cwd: () => "/work",
    calls: new NestedCalls(),
  };
}

test("register sets the row's tags and no operation changes them (specs/task-registry.md#tags)", () => {
  const root = reg();
  const untagged = root.register({ kind: "agent", cohort: "c", label: "a", background: true });
  assert.deepEqual(untagged.tags, {});

  const tagged = withHostTags(pluginTags, () =>
    root.register({ kind: "bash", cohort: "c", label: "b", background: false }),
  );
  assert.deepEqual(tagged.tags, pluginTags);
  root.amend(tagged, { label: "renamed" });
  assert.deepEqual(tagged.tags, pluginTags, "amend keeps the tags");
  root.settle(tagged, { status: "completed", result: "done" });
  assert.deepEqual(tagged.tags, pluginTags, "settle keeps the tags");

  // Adoption keeps them (specs/task-registry.md#registry-end).
  const parent = root.register({ kind: "agent", cohort: "c", label: "p", background: true });
  const child = reg();
  root.attach(parent, child);
  const nested = withHostTags(pluginTags, () =>
    child.register({ kind: "script", cohort: "c", label: "s", background: true }),
  );
  child.end();
  assert.equal(nested.orphan, true);
  assert.deepEqual(nested.tags, pluginTags);
});

test("a row inherits every tag of its parent row, at any depth and without the ledger", () => {
  const scope = mainScope();
  const root = scopedRegistry(scope);
  assert.equal(scope.holder.ledger, undefined, "no task ledger is wired");
  const parent = withHostTags(pluginTags, () =>
    root.register({ kind: "agent", cohort: "c", label: "p", background: true }),
  );
  assert.deepEqual(parent.tags, pluginTags);

  // Rule 2: the rows of an attempt's registry go under the dispatch's row.
  const attempt = childScope(scope, parent, () => "/work");
  const attemptRegistry = scopedRegistry(attempt);
  root.attach(parent, attemptRegistry);
  const nested = attemptRegistry.register({
    kind: "agent",
    cohort: "c",
    label: "n",
    background: true,
  });
  assert.deepEqual(nested.tags, pluginTags);
  attemptRegistry.attach(nested, scopedRegistry(childScope(attempt, nested, () => "/work")));
  const grandchild = must(nested.children);
  const deep = grandchild.register({ kind: "bash", cohort: "c", label: "d", background: true });
  assert.deepEqual(deep.tags, pluginTags, "a task nested at any depth carries the tags");

  // Rule 1: a nested call of a `Script` run takes the run's row as its parent.
  scope.calls.started("call-nested", "call-script");
  const nestedCall = root.register({
    kind: "agent",
    cohort: "c",
    label: "x",
    background: true,
    toolCallId: "call-nested",
  });
  assert.deepEqual(
    nestedCall.tags,
    {},
    "the run's row carries no tags, so neither does its nested call",
  );

  // A resume is a new row: it takes tags by these rules, not from the row it continues.
  const resumed = root.register({
    kind: "agent",
    cohort: "c",
    label: "resumed",
    background: true,
    toolCallId: "call-other",
  });
  assert.deepEqual(resumed.tags, {}, "the continued row's tags are not copied");
});

test("a row without a parent takes the host tags of the plugin UI call, and none outside one", () => {
  const root = reg();
  const inside = withHostTags(pluginTags, () => ({
    agent: root.register({ kind: "agent", cohort: "c", label: "a", background: true }),
    bash: root.register({ kind: "bash", cohort: "c", label: "b", background: true }),
    query: root.register({
      kind: "agent",
      cohort: "c",
      label: "q",
      background: false,
      fleetQuery: true,
    }),
  }));
  assert.deepEqual(inside.agent.tags, pluginTags);
  assert.deepEqual(inside.bash.tags, pluginTags);
  assert.deepEqual(
    inside.query.tags,
    pluginTags,
    "a Fleet query dispatch of the call carries them",
  );

  const outside = root.register({ kind: "bash", cohort: "c", label: "later", background: true });
  assert.deepEqual(outside.tags, {}, "a task started later is not in the plugin UI call");
});

test("a Schedule entry's later task carries no tags", async () => {
  const root = reg();
  // The entry a plugin UI call creates runs its prompt in a later turn, outside the call.
  const due = withHostTags(
    pluginTags,
    () => () => root.register({ kind: "agent", cohort: "c", label: "scheduled", background: true }),
  );
  const row = await new Promise<AgentTaskRow>((resolve) => {
    setTimeout(() => resolve(due()), 0);
  });
  assert.deepEqual(row.tags, {});
});

test("the task feed carries tags with keys in ascending code-unit order, absent when none", () => {
  const root = reg();
  const tags: TaskTags = { "dent.ui": "u", "dent.root": "/r", "b.tag": "2", "a.tag": "1" };
  withHostTags(tags, () =>
    root.register({ kind: "agent", cohort: "c", label: "a", background: true }),
  );
  root.register({ kind: "bash", cohort: "c", label: "b", background: true });

  const tasks = taskFeedTasks(root);
  const order = ["a.tag", "b.tag", "dent.root", "dent.ui"];
  const tagged = at(tasks, 0);
  assert.deepEqual(tagged.tags, { "a.tag": "1", "b.tag": "2", "dent.root": "/r", "dent.ui": "u" });
  assert.deepEqual(Object.keys(must(tagged.tags)), order);
  assert.equal("tags" in at(tasks, 1), false, "absent for a row without tags");
  assert.deepEqual(sortedTags(tags), must(tagged.tags));
  // The feed's own text keeps that order (specs/task.md#task-feed).
  const text = JSON.stringify({ piDent: "tasks/2", tasks });
  assert.equal(
    text.includes('{"a.tag":"1","b.tag":"2","dent.root":"/r","dent.ui":"u"}'),
    true,
    text,
  );
});

test("the task detail feed carries the task feed's tags verbatim, and none when not found", () => {
  const calls: Array<[string, string[] | undefined]> = [];
  const root = reg();
  const feed = new TaskDetailFeed({
    registry: root,
    host: { setWidget: (key, lines) => void calls.push([key, lines]) },
    zone: "UTC",
    readSession: () => undefined,
    ticker: { start: () => () => {} },
  });
  // A control character in a value stays verbatim (specs/task.md#task-detail-feed).
  const tags: TaskTags = { "dent.plugin": "demo\x07", "dent.script": "scripts/app.ts" };
  const row = withHostTags(tags, () =>
    root.register({ kind: "agent", cohort: "c", label: "a", background: true }),
  );
  feed.watch(row.taskId);
  const found = JSON.parse(at(must(calls.at(-1))[1] ?? [], 0)) as Record<string, unknown>;
  assert.deepEqual(found.tags, { "dent.plugin": "demo\x07", "dent.script": "scripts/app.ts" });

  feed.watch("ffffffff");
  const missing = JSON.parse(at(must(calls.at(-1))[1] ?? [], 0)) as Record<string, unknown>;
  assert.equal(missing.found, false);
  assert.equal("tags" in missing, false);
  feed.stop();
});

test("a task record writes its tags and a rebuild restores them (specs/task-record.md#format)", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-tags-"));
  const fields = {
    agent: "agent-a",
    label: "a label",
    cohort: "cohort-1",
    startedAt: 1000,
    sessionPath: "/abs/session.jsonl",
  };
  const tagged = writeRunningRecord(dir, { ...fields, taskId: "01234567", tags: pluginTags });
  const plain = writeRunningRecord(dir, { ...fields, taskId: "07654321" });
  assert.deepEqual(readRecord(tagged)?.tags, pluginTags);
  const written = JSON.parse(readFileSync(tagged, "utf8")) as { tags?: unknown };
  assert.deepEqual(written.tags, pluginTags, "the file carries the tags verbatim");
  assert.equal("tags" in (JSON.parse(readFileSync(plain, "utf8")) as object), false);

  const registry = reg();
  assert.equal(rebuildInterruptedTasks(registry, dir), 2);
  assert.deepEqual(must(registry.get("01234567")).tags, pluginTags);
  assert.deepEqual(
    must(registry.get("07654321")).tags,
    {},
    "a record without tags rebuilds a row without tags",
  );

  // A record whose `tags` is of another type is skipped (specs/task-record.md#rebuild).
  const wrong = join(dir, recordFileName("11111111"));
  writeFileSync(
    wrong,
    JSON.stringify({ ...fields, taskId: "11111111", status: "running", tags: ["a"] }),
  );
  assert.equal(readRecord(wrong), undefined);
  const badKey = join(dir, recordFileName("22222222"));
  writeFileSync(
    badKey,
    JSON.stringify({ ...fields, taskId: "22222222", status: "running", tags: { "Bad Key": "v" } }),
  );
  assert.equal(readRecord(badKey), undefined);
  assert.equal(rebuildInterruptedTasks(reg(), dir), 2, "the skipped records insert nothing");
});
