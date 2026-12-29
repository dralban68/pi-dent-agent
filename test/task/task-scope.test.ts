import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskRegistry, type TaskRow } from "../../lib/registry.ts";
import { hostTagsOf, withHostTagCall } from "../../lib/task-tags.ts";
import type { ToolResult } from "../../lib/engine.ts";
import { makeTaskTool } from "../../lib/tools.ts";

/** `Task` reaches only its call's task scope (specs/task-registry.md#tags, specs/task-tool.md#operations). */

const app = (over: Partial<Parameters<typeof hostTagsOf>[0]> = {}) =>
  hostTagsOf({ id: "ui-1", namespace: "demo", path: "scripts/a.ts", root: "/p/demo", ...over });

const textOf = (result: ToolResult): string => {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
};

async function setup() {
  const registry = new TaskRegistry(() => undefined);
  const tool = makeTaskTool({ registry: () => registry });
  const start = (label: string, toolCallId: string): TaskRow =>
    registry.register({ kind: "bash", cohort: "c", label, background: true, toolCallId });
  const own = await withHostTagCall("ui-1", app(), async (id) => start("own", id));
  const rows = {
    own,
    otherPlugin: await withHostTagCall("ui-2", app({ namespace: "other" }), async (id) =>
      start("other plugin", id),
    ),
    otherRoot: await withHostTagCall("ui-3", app({ root: "/p/copy" }), async (id) =>
      start("other root", id),
    ),
    session: start("session", "call-1"),
  };
  const run = (params: object, toolCallId: string): Promise<ToolResult> =>
    tool.execute(
      toolCallId,
      params as never,
      undefined,
      undefined,
      undefined as never,
    ) as Promise<ToolResult>;
  /** The same plugin after a page reload: another call ID and another script. */
  const asApp = (params: object): Promise<ToolResult> =>
    withHostTagCall("ui-9", app({ id: "ui-9", path: "scripts/b.ts" }), (id) => run(params, id));
  return { registry, rows, run, asApp };
}

test("a plugin UI call lists and controls only its own plugin's tasks", async () => {
  const { rows, asApp } = await setup();
  const listed = await asApp({ action: "list" });
  assert.deepEqual(
    (listed.details as { tasks: { taskId: string }[] }).tasks.map(({ taskId }) => taskId),
    [rows.own.taskId],
  );
  for (const row of [rows.otherPlugin, rows.otherRoot, rows.session]) {
    for (const action of ["read", "kill", "wait"]) {
      const result = await asApp({ action, taskId: row.taskId });
      assert.equal(result.isError, true, `${action} ${row.label}`);
      assert.equal(textOf(result), `no task "${row.taskId}" is owned by this session`);
      assert.deepEqual(result.details, { code: "task-not-found" });
    }
    assert.equal(row.status, "running", `${row.label} was not killed`);
    assert.equal(row.consumed, false, `${row.label} was not consumed`);
  }
  const read = await asApp({ action: "read", taskId: rows.own.taskId });
  assert.notEqual(read.isError, true);
});

test("a plugin without tasks lists none, though the session has some", async () => {
  const { run } = await setup();
  const listed = await withHostTagCall("ui-5", app({ namespace: "empty" }), (id) =>
    run({ action: "list" }, id),
  );
  assert.equal(textOf(listed), "(no tasks)");
});

test("the session's own Task call reaches every task", async () => {
  const { registry, rows, run } = await setup();
  const listed = await run({ action: "list" }, "call-2");
  assert.equal((listed.details as { tasks: unknown[] }).tasks.length, registry.list().length);
  const read = await run({ action: "read", taskId: rows.own.taskId }, "call-3");
  assert.notEqual(read.isError, true);
});
