import assert from "node:assert/strict";
import { test } from "node:test";
import { TASK_DETAIL_WIDGET_ID, TaskDetailFeed } from "../../lib/task-detail-feed.ts";
import { startTaskFeed } from "../../lib/task-feed.ts";
import { TASK_WIDGET_ID } from "../../lib/task-widget.ts";
import { at, must } from "../support/must.ts";
import { harness, manualRun, settled, type Controller } from "./support.ts";

/**
 * An `extension` row in the task feed and the task detail feed (specs/task.md#task-feed,
 * specs/task.md#task-detail-feed).
 */

type Call = [string, string[] | undefined];

function recorder() {
  const calls: Call[] = [];
  return {
    calls,
    host: {
      setWidget(key: string, lines: string[] | undefined) {
        calls.push([key, lines]);
      },
    },
  };
}

/** The JSON payload of the last set of widget `id`: exactly one line. */
function lastPayload(calls: Call[], id: string): Record<string, unknown> {
  const last = must(calls.filter(([key]) => key === id).at(-1));
  const lines = must(last[1]);
  assert.equal(lines.length, 1);
  return JSON.parse(at(lines, 0)) as Record<string, unknown>;
}

/** A started main session with one running job registered with `key`, and that job's controller. */
async function runningJob(): Promise<{ h: ReturnType<typeof harness>; controller: Controller }> {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run, key: "page-1" });
  await settled();
  return { h, controller: must(job.controllers[0]) };
}

// specs/task.md#task-feed: kind `extension`, the extension as detail, and no toolCalls.
test("task feed: an extension task has kind extension, its extension as detail, and no toolCalls", async () => {
  const { h, controller } = await runningJob();
  const rec = recorder();
  const feed = startTaskFeed(h.registry, rec.host);
  const row = must(h.registry.list()[0]);
  const tasks = lastPayload(rec.calls, TASK_WIDGET_ID).tasks as Array<Record<string, unknown>>;
  assert.deepEqual(tasks, [
    {
      taskId: row.taskId,
      depth: 0,
      kind: "extension",
      background: true,
      status: "running",
      orphan: false,
      startedAt: row.startedAt,
      detail: "web-fetch",
      label: "reformat",
    },
  ]);

  // The task feed carries no counts, so a counts-only change leaves its text, and the widget, as they are.
  const before = rec.calls.length;
  controller.progress({ counts: { pages: 1 } });
  assert.equal(rec.calls.length, before);
  controller.progress({ label: "reformat 2 pages" });
  assert.equal(rec.calls.length, before + 1);
  const [task] = lastPayload(rec.calls, TASK_WIDGET_ID).tasks as Array<Record<string, unknown>>;
  assert.equal(task?.label, "reformat 2 pages");
  feed.stop();
});

// specs/task.md#task-detail-feed: the `Extension` section's fields, other than `delivery`, and the output.
test("detail feed: an extension row carries its Extension fields, its output, and no command or events", async () => {
  const { h, controller } = await runningJob();
  controller.progress({ line: "fetched\nreformatting", counts: { done: 1, total: 3 } });
  const rec = recorder();
  let timers = 0;
  let reads = 0;
  const feed = new TaskDetailFeed({
    registry: h.registry,
    host: rec.host,
    zone: "UTC",
    readSession: () => {
      reads++;
      return undefined;
    },
    ticker: {
      start: () => {
        timers++;
        return () => {};
      },
    },
  });
  const row = must(h.registry.list()[0]);
  feed.watch(row.taskId);
  const payload = lastPayload(rec.calls, TASK_DETAIL_WIDGET_ID);
  assert.equal(payload.kind, "extension");
  assert.equal(payload.killable, true);
  assert.deepEqual(payload.fields, [
    { name: "label", value: "reformat" },
    { name: "extension", value: "web-fetch" },
    { name: "key", value: "page-1" },
    { name: "counts", value: "done 1 · total 3" },
    {
      name: "started",
      value: new Date(row.startedAt).toISOString().slice(0, 19).replace("T", " "),
    },
  ]);
  assert.deepEqual(payload.output, ["fetched", "reformatting"]);
  assert.deepEqual(payload.events, []);
  assert.equal("toolCalls" in payload, false);
  assert.equal("command" in payload, false);
  assert.equal(timers, 0, "no session file timer for an extension row");
  assert.equal(reads, 0);

  // A counts change is a change of the watched task's text: the widget is set with the new value.
  controller.progress({ counts: {} });
  const fields = lastPayload(rec.calls, TASK_DETAIL_WIDGET_ID).fields as Array<{ name: string }>;
  assert.deepEqual(
    fields.map((field) => field.name),
    ["label", "extension", "key", "started"],
  );
  feed.stop();
});
