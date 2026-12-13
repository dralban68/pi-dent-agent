import assert from "node:assert/strict";
import { test } from "node:test";
import { must } from "../support/must.ts";
import { LedgerHolder, LedgerTap, NestedCalls } from "../../lib/task-ledger-wiring.ts";
import { makeTaskTool } from "../../lib/tools.ts";
import { collectTaskTree, renderTaskTree } from "../../lib/task-widget.ts";
import { openLedger, raw } from "../task-ledger/support.ts";
import type { CompletionRegistry } from "../../lib/extension/complete.ts";
import { harness, readyHarness, registryWithHost, Remote, until } from "./support.ts";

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
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input() });
  await remote.next("ran");
  const call = taskTool(h);
  const before = await call({ action: "read", taskId });
  assert.equal(textOf(before), "(running, no output yet)");
  assert.deepEqual(before.details, { action: "read", taskId, status: "running" });

  remote.send({ do: "progress", update: { line: "fetched", counts: { pages: 2 } } });
  await until(() => h.registry.get(String(taskId))?.progress.length === 1, "the progress line");
  const running = await call({ action: "read", taskId });
  assert.equal(textOf(running), "fetched");
  assert.deepEqual(running.details, {
    action: "read",
    taskId,
    status: "running",
    counts: { pages: 2 },
  });

  const waiting = call({ action: "wait", taskId });
  remote.send({ do: "settle", value: { status: "completed", result: "two pages reformatted" } });
  const waited = await waiting;
  assert.equal(textOf(waited), "two pages reformatted");
  assert.deepEqual(waited.details, {
    action: "wait",
    taskId,
    status: "completed",
    counts: { pages: 2 },
  });
  assert.equal(h.registry.get(String(taskId))?.consumed, true);
  remote.close();
});

// specs/task-tool.md#kill and specs/extension-task-api.md#cancellation
test("Task kill cancels the job, and its own kill is not delivered back", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input({ stopOnAbort: true }) });
  await remote.next("ran");
  const call = taskTool(h);
  const killed = await call({ action: "kill", taskId });
  assert.equal(killed.details.action, "kill");
  const row = h.registry.get(String(taskId));
  await until(() => row?.status !== "running", "the row's settlement");
  assert.equal(row?.status, "cancelled");
  assert.equal(row?.result, "stopped: killed with Task kill");
  remote.close();
  assert.deepEqual(h.notices, []);
});

// specs/task-tool.md#list: an extension row has empty figures and no toolCalls.
test("list shows an extension row with empty figures", async () => {
  const { ledger } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const h = await readyHarness({
    observer: new LedgerTap({
      holder,
      sessionId: () => "s",
      cwd: () => "/work",
      calls: new NestedCalls(),
    }),
  });
  const { taskId } = h.register({ label: "reformat page" });
  const list = await taskTool(h, () => ledger)({ action: "list" });
  assert.match(textOf(list), new RegExp(`^${String(taskId)} · running · \\d+s · reformat page$`));
  const [entry] = list.details.tasks as Array<Record<string, unknown>>;
  assert.equal(list.details.ledger, "ok");
  assert.equal(entry?.toolCalls, undefined);
  ledger.close();
});

// specs/task-ledger.md#ledger-row: kind, cwd, and `dispatched` once the job's worker is started.
test("an extension row's ledger row is dispatched when its job's worker is started", async () => {
  const { ledger, path } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const h = await readyHarness({
    observer: new LedgerTap({
      holder,
      sessionId: () => "s",
      cwd: () => "/work",
      calls: new NestedCalls(),
    }),
  });
  const remote = new Remote();
  const first = h.register({ input: remote.input(), key: "k", label: "first" });
  await remote.next("ran");
  const firstRow = must(h.registry.get(String(first.taskId)));
  h.registry.cancel(firstRow);
  // A queued job's row stays undispatched when it is cancelled before its worker is started.
  const queued = h.register({ key: "k", label: "queued" });
  h.registry.cancel(must(h.registry.get(String(queued.taskId))));
  remote.send({ do: "settle", value: { status: "completed", result: "ok" } });
  await until(() => firstRow.status !== "running", "the first row's settlement");
  remote.close();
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

// specs/task-ledger.md#ledger-row: a row that joins a job already started is dispatched at registration.
test("a joining row of a job already started is dispatched at registration", async () => {
  const { ledger, path } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const tap = new LedgerTap({
    holder,
    sessionId: () => "s",
    cwd: () => "/work",
    calls: new NestedCalls(),
  });
  const h = await readyHarness({ observer: tap });
  const remote = new Remote();
  h.register({ input: remote.input(), key: "k", label: "first" });
  await remote.next("ran");
  h.start(registryWithHost([], tap));
  const joined = h.register({ key: "k", label: "joined" });
  remote.close();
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
  const h = await readyHarness();
  const { taskId } = h.register({ label: "reformat page" });
  const lines = renderTaskTree(collectTaskTree(h.registry), Date.now(), 200) ?? [];
  assert.equal(lines.length, 1);
  assert.match(
    lines[0] ?? "",
    new RegExp(`${String(taskId)} · extension · bg · .* · web-fetch · reformat page`),
  );
});

// specs/task-ledger.md#write-rules, specs/task-ledger.md#derived-figures and
// specs/extension-task-api.md#complete: a completion's usage reaches the first row's ledger row,
// whose tool_calls stays null, and the session's agent figures.
test("a completion's usage is written to the first row's ledger row and counted in the session's agent figures", async () => {
  const { ledger, path } = openLedger();
  const holder = new LedgerHolder();
  holder.ledger = ledger;
  const tap = new LedgerTap({
    holder,
    sessionId: () => "s",
    cwd: () => "/work",
    calls: new NestedCalls(),
  });
  const h = await readyHarness({ observer: tap });
  const usage = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: { total: 0.25 } };
  h.modelRegistry = {
    find: () => ({}),
    getApiKeyAndHeaders: async () => ({ ok: true }),
    streamSimple: () => ({
      result: async () => ({ role: "assistant", content: [], stopReason: "stop", usage }),
    }),
  } as unknown as CompletionRegistry;
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input() });
  await remote.next("ran");
  const request = { provider: "p", id: "m", context: { messages: [] } };
  remote.send({ do: "complete", id: 1, request });
  await remote.next("answer");
  remote.send({ do: "settle", value: { status: "completed", result: "done" } });
  const row = must(h.registry.get(String(taskId)));
  await until(() => row.status !== "running", "the row's settlement");
  await ledger.flushed();
  const db = raw(path);
  try {
    const written = db
      .prepare(
        "SELECT input, output, cache_read, cache_write, cost, turns, tool_calls FROM tasks WHERE task_id = ?",
      )
      .get(String(taskId));
    assert.deepEqual(
      { ...written },
      {
        input: 10,
        output: 20,
        cache_read: 30,
        cache_write: 40,
        cost: 0.25,
        turns: 1,
        tool_calls: null,
      },
    );
  } finally {
    db.close();
  }
  const figures = await ledger.readAgentFigures("s");
  assert.equal(figures.status, "ok");
  assert.deepEqual(figures.status === "ok" ? figures.value : undefined, {
    count: 0,
    usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: 0.25, turns: 1 },
  });
  remote.close();
  ledger.close();
});
