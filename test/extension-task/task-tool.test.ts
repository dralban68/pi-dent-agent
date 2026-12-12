import assert from "node:assert/strict";
import { test } from "node:test";
import { must } from "../support/must.ts";
import { LedgerHolder, LedgerTap, NestedCalls } from "../../lib/task-ledger-wiring.ts";
import { makeTaskTool } from "../../lib/tools.ts";
import { collectTaskTree, renderTaskTree } from "../../lib/task-widget.ts";
import { openLedger, raw } from "../task-ledger/support.ts";
import {
  harness,
  manualRun,
  registryWithHost,
  settled,
  stoppableRun,
  type Controller,
} from "./support.ts";

/**
 * An `extension` row through the `Task` tool (specs/task-tool.md), the task ledger
 * (specs/task-ledger.md#ledger-row), and the task tree widget (specs/task.md#task-tree-widget).
 */

interface Result {
  content: Array<{ type: string; text?: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

function taskTool(
  h: ReturnType<typeof harness>,
  ledger?: Parameters<typeof makeTaskTool>[0]["ledger"],
) {
  const tool = makeTaskTool({ registry: () => h.registry, ledger });
  return async (params: Record<string, unknown>): Promise<Result> =>
    (await tool.execute("tc", params as never, undefined, undefined, undefined as never)) as Result;
}

const textOf = (result: Result): string => result.content[0]?.text ?? "";

// specs/task-tool.md#read and specs/task-tool.md#wait: `details.counts` of an extension row.
test("read and wait carry the row's counts, and the progress or result text", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const { taskId } = h.register({ run: job.run });
  await settled();
  const call = taskTool(h);
  const before = await call({ action: "read", taskId });
  assert.equal(textOf(before), "(running, no output yet)");
  assert.deepEqual(before.details, { action: "read", taskId, status: "running" });

  const controller = job.controllers[0] as Controller;
  controller.progress({ line: "fetched", counts: { pages: 2 } });
  const running = await call({ action: "read", taskId });
  assert.equal(textOf(running), "fetched");
  assert.deepEqual(running.details, {
    action: "read",
    taskId,
    status: "running",
    counts: { pages: 2 },
  });

  const waiting = call({ action: "wait", taskId });
  job.settle({ status: "completed", result: "two pages reformatted" });
  const waited = await waiting;
  assert.equal(textOf(waited), "two pages reformatted");
  assert.deepEqual(waited.details, {
    action: "wait",
    taskId,
    status: "completed",
    counts: { pages: 2 },
  });
  assert.equal(h.registry.get(String(taskId))?.consumed, true);
});

// specs/task-tool.md#kill and specs/extension-task-api.md#cancellation
test("Task kill cancels the job, and its own kill is not delivered back", async () => {
  const h = harness();
  h.start();
  const { taskId } = h.register({ run: stoppableRun() });
  await settled();
  const call = taskTool(h);
  const killed = await call({ action: "kill", taskId });
  assert.equal(killed.details.action, "kill");
  await settled();
  const row = h.registry.get(String(taskId));
  assert.equal(row?.status, "cancelled");
  assert.equal(row?.result, "stopped: AbortError: killed with Task kill");
  assert.deepEqual(h.notices, []);
});

// specs/task-tool.md#list: an extension row has empty figures and no toolCalls.
test("list shows an extension row with empty figures", async () => {
  const { ledger } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const h = harness(
    new LedgerTap({ holder, sessionId: () => "s", cwd: () => "/work", calls: new NestedCalls() }),
  );
  h.start();
  const { taskId } = h.register({ run: manualRun().run, label: "reformat page" });
  await settled();
  const list = await taskTool(h, () => ledger)({ action: "list" });
  assert.match(textOf(list), new RegExp(`^${String(taskId)} · running · \\d+s · reformat page$`));
  const [entry] = list.details.tasks as Array<Record<string, unknown>>;
  assert.equal(list.details.ledger, "ok");
  assert.equal(entry?.toolCalls, undefined);
  ledger.close();
});

// specs/task-ledger.md#ledger-row: kind, cwd, and `dispatched` once `run` is called.
test("an extension row's ledger row is dispatched when its run is called", async () => {
  const { ledger, path } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const h = harness(
    new LedgerTap({ holder, sessionId: () => "s", cwd: () => "/work", calls: new NestedCalls() }),
  );
  h.start();
  const stopping = manualRun();
  const first = h.register({ run: stopping.run, key: "k", label: "first" });
  await settled();
  const firstRow = must(h.registry.get(String(first.taskId)));
  h.registry.cancel(firstRow);
  // A queued job's row stays undispatched when it is cancelled before its run.
  const queued = h.register({ run: manualRun().run, key: "k", label: "queued" });
  h.registry.cancel(must(h.registry.get(String(queued.taskId))));
  stopping.settle({ status: "completed", result: "ok" });
  await settled();
  await ledger.flushed();
  const db = raw(path);
  try {
    const rows = db
      .prepare(
        "SELECT task_id, kind, background, cwd, label, status, dispatched, tool_calls, turns, result_path FROM tasks ORDER BY started_at, label",
      )
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      {
        task_id: first.taskId,
        kind: "extension",
        background: 1,
        cwd: "/work",
        label: "first",
        status: "completed",
        dispatched: 1,
        tool_calls: null,
        turns: null,
        result_path: null,
      },
      {
        task_id: queued.taskId,
        kind: "extension",
        background: 1,
        cwd: "/work",
        label: "queued",
        status: "cancelled",
        dispatched: 0,
        tool_calls: null,
        turns: null,
        result_path: null,
      },
    ]);
  } finally {
    db.close();
    ledger.close();
  }
});

// specs/task-ledger.md#ledger-row: a row that joins a job already run is dispatched at registration.
test("a joining row of a job already run is dispatched at registration", async () => {
  const { ledger, path } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const tap = new LedgerTap({
    holder,
    sessionId: () => "s",
    cwd: () => "/work",
    calls: new NestedCalls(),
  });
  const h = harness(tap);
  h.start();
  const job = manualRun();
  h.register({ run: job.run, key: "k", label: "first" });
  await settled();
  h.start(registryWithHost([], tap));
  const joined = h.register({ run: job.run, key: "k", label: "joined" });
  assert.equal(joined.joined, true);
  await ledger.flushed();
  const db = raw(path);
  try {
    const row = db
      .prepare("SELECT dispatched, status FROM tasks WHERE task_id = ?")
      .get(String(joined.taskId));
    assert.deepEqual({ ...row }, { dispatched: 1, status: "running" });
  } finally {
    db.close();
    ledger.close();
  }
});

// specs/task.md#task-tree-widget: `<detail>` of an extension row is its extension.
test("the task tree widget shows an extension row with its extension as detail", async () => {
  const h = harness();
  h.start();
  const { taskId } = h.register({ run: manualRun().run, label: "reformat page" });
  const lines = renderTaskTree(collectTaskTree(h.registry), Date.now(), 200) ?? [];
  assert.equal(lines.length, 1);
  assert.match(
    lines[0] ?? "",
    new RegExp(`${String(taskId)} · extension · bg · .* · web-fetch · reformat page`),
  );
});
