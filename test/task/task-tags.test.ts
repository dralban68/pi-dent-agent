import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskRegistry } from "../../lib/registry.ts";
import { hostTagsOf, sortedTags, withHostTagCall, type TaskTags } from "../../lib/task-tags.ts";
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

/** Runs `register` as one tool call of the plugin UI call `ui-1` carrying `tags`, as `Agent` and `Bash` run. */
function registerInUiCall<R>(tags: TaskTags, register: (toolCallId: string) => R): Promise<R> {
  return withHostTagCall("ui-1", tags, async (toolCallId) => register(toolCallId));
}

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

test("register sets the row's tags and no operation changes them (specs/task-registry.md#tags)", async () => {
  const root = reg();
  const untagged = root.register({ kind: "agent", cohort: "c", label: "a", background: true });
  assert.deepEqual(untagged.tags, {});

  const tagged = await registerInUiCall(pluginTags, (toolCallId) =>
    root.register({ toolCallId, kind: "bash", cohort: "c", label: "b", background: false }),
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
  const nested = await registerInUiCall(pluginTags, (toolCallId) =>
    child.register({ toolCallId, kind: "script", cohort: "c", label: "s", background: true }),
  );
  child.end();
  assert.equal(nested.orphan, true);
  assert.deepEqual(nested.tags, pluginTags);
});

test("a row inherits every tag of its parent row, at any depth and without the ledger", async () => {
  const scope = mainScope();
  const root = scopedRegistry(scope);
  assert.equal(scope.holder.ledger, undefined, "no task ledger is wired");
  const parent = await registerInUiCall(pluginTags, (toolCallId) =>
    root.register({ toolCallId, kind: "agent", cohort: "c", label: "p", background: true }),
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

  // Rule 1 (specs/task-ledger.md#parent-row): a nested call of a `Script` run takes the run's row
  // as its parent, and so its tags.
  const scriptTags: TaskTags = { "dent.plugin": "script-run" };
  const script = await registerInUiCall(scriptTags, (toolCallId) =>
    root.register({ toolCallId, kind: "script", cohort: "c", label: "run", background: true }),
  );
  scope.calls.scriptRegistered("call-script", script);
  scope.calls.started("call-nested", "call-script");
  const nestedCall = root.register({
    kind: "agent",
    cohort: "c",
    label: "x",
    background: true,
    toolCallId: "call-nested",
  });
  assert.deepEqual(nestedCall.tags, scriptTags, "the nested call inherits the run row's tags");

  // A row of the same registry beside the tagged one, neither nested nor by a plugin UI tool
  // call, takes none of its tags.
  const sibling = root.register({
    kind: "agent",
    cohort: "c",
    label: "sibling",
    background: true,
    toolCallId: "call-other",
  });
  assert.deepEqual(sibling.tags, {}, "a row beside a tagged row is untagged");
});

test("a parent row's tags win over the host tags of the plugin UI tool call that registers the row", async () => {
  const scope = mainScope();
  const root = scopedRegistry(scope);
  const otherTags: TaskTags = { "dent.plugin": "other", "dent.ui": "ui-0" };
  const tagged = await registerInUiCall(otherTags, (toolCallId) =>
    root.register({
      toolCallId,
      kind: "agent",
      cohort: "c",
      label: "tagged parent",
      background: true,
    }),
  );
  const untagged = root.register({ kind: "agent", cohort: "c", label: "plain", background: true });

  for (const [parent, expected] of [
    [tagged, otherTags],
    [untagged, {}],
  ] as const) {
    const child = scopedRegistry(childScope(scope, parent, () => "/work"));
    root.attach(parent, child);
    const row = await registerInUiCall(pluginTags, (toolCallId) =>
      child.register({
        toolCallId,
        kind: "bash",
        cohort: "c",
        label: "in the call",
        background: true,
      }),
    );
    assert.deepEqual(row.tags, expected, `the tags of the ${parent.label} row`);
  }
});

test("a row without a parent takes the host tags of the plugin UI tool call that registers it, and only it", async () => {
  const root = reg();
  let callId = "";
  const inside = await registerInUiCall(pluginTags, (toolCallId) => {
    callId = toolCallId;
    return {
      agent: root.register({
        kind: "agent",
        cohort: "c",
        label: "a",
        background: true,
        toolCallId,
      }),
      bash: root.register({ kind: "bash", cohort: "c", label: "b", background: true, toolCallId }),
      // Another tool call's row while the plugin UI tool call executes: a turn's, a query's.
      other: root.register({
        kind: "agent",
        cohort: "c",
        label: "q",
        background: false,
        fleetQuery: true,
        toolCallId: "query-1",
      }),
      none: root.register({ kind: "agent", cohort: "c", label: "n", background: true }),
    };
  });
  assert.match(callId, /^ui:ui-1\/\d+$/);
  assert.deepEqual(inside.agent.tags, pluginTags);
  assert.deepEqual(inside.bash.tags, pluginTags);
  assert.deepEqual(inside.other.tags, {}, "a row another tool call registers carries none");
  assert.deepEqual(inside.none.tags, {}, "a row no tool call registers carries none");

  const later = root.register({
    kind: "bash",
    cohort: "c",
    label: "later",
    background: true,
    toolCallId: callId,
  });
  assert.deepEqual(later.tags, {}, "the tool call's ID carries no tags once the call has ended");
});

test("the task feed carries tags with keys in ascending code-unit order, absent when none", async () => {
  const root = reg();
  const tags: TaskTags = { "dent.ui": "u", "dent.root": "/r", "b.tag": "2", "a.tag": "1" };
  await registerInUiCall(tags, (toolCallId) =>
    root.register({ toolCallId, kind: "agent", cohort: "c", label: "a", background: true }),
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

test("the task detail feed carries the task feed's tags verbatim, and none when not found", async () => {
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
  const row = await registerInUiCall(tags, (toolCallId) =>
    root.register({ toolCallId, kind: "agent", cohort: "c", label: "a", background: true }),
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
