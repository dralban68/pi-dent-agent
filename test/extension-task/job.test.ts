import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtensionTaskRow, PROGRESS_CAP } from "../../lib/registry.ts";
import type { TaskRow } from "../../lib/task-row.ts";
import { must } from "../support/must.ts";
import {
  jobModule,
  readyHarness,
  registryWithHost,
  Remote,
  settled,
  until,
  type Harness,
} from "./support.ts";

/**
 * The extension job per specs/extension-task-api.md#job: its worker and module, progress, output,
 * settlement, cancellation and stop grace, joining, job end, and result spill.
 */

const lines = (row: TaskRow | undefined): string[] => (row?.progress ?? []).map((e) => e.line);
const extensionRow = (h: Harness, taskId: unknown): ExtensionTaskRow => {
  const row = h.registry.get(String(taskId));
  assert.ok(row instanceof ExtensionTaskRow);
  return row;
};
const settledRow = (row: TaskRow) =>
  until(() => row.status !== "running", `row ${row.taskId} settled`);

// specs/extension-task-api.md#module and specs/extension-task-api.md#register
test("run is called once with a clone of the input and a controller of exactly signal, progress and complete", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const input = remote.input({ list: [1, 2] });
  const { taskId } = h.register({ input });
  (input.list as number[]).push(3);
  const ran = await remote.next("ran");
  assert.deepEqual(ran.input, remote.input({ list: [1, 2] }));
  assert.deepEqual(ran.keys, ["signal", "progress", "complete"]);
  remote.send({ do: "settle", value: { status: "completed", result: "done" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.equal(remote.events.filter((e) => e.event === "ran").length, 0);
  remote.close();
});

// specs/extension-task-api.md#settlement
test("the value settles every running row with its outcome, and an invalid value fails", async () => {
  const h = await readyHarness();
  for (const [value, status, result, code] of [
    [{ status: "completed", result: "ok", extra: 1 }, "completed", "ok", undefined],
    [{ status: "cancelled", result: "" }, "cancelled", "", undefined],
    [
      { status: "done", result: "x" },
      "failed",
      "Extension task settled with an invalid value: expected { status, result }.",
      "invalid-outcome",
    ],
    [
      "text",
      "failed",
      "Extension task settled with an invalid value: expected { status, result }.",
      "invalid-outcome",
    ],
  ] as const) {
    const remote = new Remote();
    const ends: Array<Record<string, unknown>> = [];
    const { taskId } = h.register({
      input: remote.input(),
      onEnd: (end: unknown) => ends.push(end as Record<string, unknown>),
    });
    await remote.next("ran");
    remote.send({ do: "settle", value });
    const row = extensionRow(h, taskId);
    await settledRow(row);
    assert.deepEqual([row.status, row.result, row.resultPath], [status, result, undefined]);
    await until(() => ends.length === 1, "onEnd");
    const end = must(ends[0]);
    assert.equal(end.code, code);
    if (code === undefined)
      assert.equal("code" in end, false, "no code when the job gives the status");
    remote.close();
  }
  await h.tasks.sessionEnded();
});

// specs/extension-task-api.md#settlement: failures before and after run.
test("a run that rejects, a module that cannot start, and a worker that fails or exits settle failed", async () => {
  const h = await readyHarness();
  const settle = async (fields: Record<string, unknown>, command?: Record<string, unknown>) => {
    const remote = new Remote();
    const ends: Array<Record<string, unknown>> = [];
    const { taskId } = h.register({
      input: remote.input(),
      onEnd: (end: unknown) => ends.push(end as Record<string, unknown>),
      ...fields,
    });
    if (command !== undefined) {
      await remote.next("ran");
      remote.send(command);
    }
    const row = extensionRow(h, taskId);
    await settledRow(row);
    await until(() => ends.length === 1, "onEnd");
    remote.close();
    return [row.status, row.result, must(ends[0]).code];
  };
  assert.deepEqual(await settle({}, { do: "reject", message: "boom" }), [
    "failed",
    "Extension task failed: boom",
    "run-failed",
  ]);
  assert.deepEqual(await settle({}, { do: "throw-later", message: "late" }), [
    "failed",
    "Extension task worker failed: late",
    "worker-failed",
  ]);
  assert.deepEqual(await settle({}, { do: "exit", code: 3 }), [
    "failed",
    "Extension task worker exited before it settled (code 3)",
    "worker-exited",
  ]);
  const thrower = jobModule("throws.ts", "export function run(): never { throw 'plain'; }");
  assert.deepEqual(await settle({ module: thrower }), [
    "failed",
    "Extension task failed: plain",
    "run-failed",
  ]);
  const norun = jobModule("norun.ts", "export const run: number = 1;");
  assert.deepEqual(await settle({ module: norun }), [
    "failed",
    "Extension task could not start: the module exports no run function",
    "start-failed",
  ]);
  const [status, result, code] = await settle({ module: "file:///nonexistent/job.ts" });
  assert.equal(status, "failed");
  assert.equal(code, "start-failed");
  assert.match(String(result), /^Extension task could not start: .*nonexistent/);
});

// specs/task-registry.md#cohorts and specs/extension-task-api.md#settlement
test("a completed row is listed by its cohort's completion notification", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input(), label: "fetch a" });
  await remote.next("ran");
  remote.send({ do: "settle", value: { status: "completed", result: "fine" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.deepEqual(h.notices, [`Background tasks settled:\n${taskId} · completed · fetch a`]);
  assert.equal(row.consumed, true);
  remote.close();
});

// specs/extension-task-api.md#joining
test("a request of the same extension and key joins the live job, and in another registry registers a row with its counts and latest entry", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const first = h.register({ key: "k", input: remote.input() });
  await remote.next("ran");
  remote.send({ do: "progress", update: { line: "one\ntwo", counts: { pages: 2 } } });
  await remote.next("progressed");
  const row = extensionRow(h, first.taskId);
  await until(() => lines(row).length === 2, "the progress lines");
  assert.deepEqual(h.register({ key: "k", label: "again" }), {
    ok: true,
    taskId: first.taskId,
    joined: true,
  });
  const other = registryWithHost([]);
  h.start(other);
  const joined = h.register({ key: "k", label: "elsewhere" });
  assert.equal(joined.joined, true);
  const second = other.get(String(joined.taskId));
  assert.ok(second instanceof ExtensionTaskRow);
  assert.deepEqual(second.counts, { pages: 2 });
  assert.deepEqual(lines(second), ["two"]);
  assert.equal(second.label, "elsewhere");
  remote.send({ do: "settle", value: { status: "completed", result: "both" } });
  await settledRow(second);
  assert.deepEqual([row.result, second.result], ["both", "both"]);
  assert.equal(remote.events.filter((e) => e.event === "ran").length, 0, "one worker only");
  remote.close();
});

// specs/extension-task-api.md#progress
test("progress amends label and counts, then appends each line, on every running row; an empty counts clears them", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ key: "k", input: remote.input() });
  await remote.next("ran");
  const other = registryWithHost([]);
  h.start(other);
  const joined = h.register({ key: "k" });
  const rows = [extensionRow(h, taskId), must(other.get(String(joined.taskId)))];
  remote.send({
    do: "progress",
    update: { line: "a\r\nb\rc\n", label: "new", counts: { z: 1, a: 2 } },
  });
  remote.send({ do: "progress", update: { line: "" } });
  await until(() => lines(rows[1]).length === 4, "every line");
  for (const row of rows) {
    assert.ok(row instanceof ExtensionTaskRow);
    assert.deepEqual(lines(row), ["a", "b", "c", ""]);
    assert.equal(row.label, "new");
    assert.deepEqual(Object.entries(row.counts ?? {}), [
      ["z", 1],
      ["a", 2],
    ]);
  }
  const nullProto = Object.assign(Object.create(null) as object, { n: 1 });
  remote.send({ do: "progress", update: { counts: nullProto } });
  await remote.next("progressed");
  remote.send({ do: "progress", update: { counts: JSON.parse('{"__proto__": 5}') } });
  await remote.next("progressed");
  await until(() => (rows[0] as ExtensionTaskRow).counts?.__proto__ === 5, "the __proto__ count");
  remote.send({ do: "progress", update: { counts: {} } });
  await remote.next("progressed");
  await until(() => (rows[0] as ExtensionTaskRow).counts === undefined, "cleared counts");
  remote.send({ do: "settle", value: { status: "completed", result: "r" } });
  await settledRow(must(rows[1]));
  remote.close();
});

// specs/extension-task-api.md#progress: the checks, in the worker, in order.
test("progress throws a TypeError for the first failing check and sends nothing", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input() });
  await remote.next("ran");
  const cases: Array<[unknown, string]> = [
    [null, "progress update must carry line, counts or label"],
    [{ line: undefined }, "progress update must carry line, counts or label"],
    [{ line: 3, counts: [] }, "line must be a string"],
    [{ counts: [] }, "counts must map at most 32 names to finite numbers"],
    [{ counts: { a: Infinity } }, "counts must map at most 32 names to finite numbers"],
    [{ counts: { ["x".repeat(65)]: 1 } }, "counts must map at most 32 names to finite numbers"],
    [
      { counts: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`c${i}`, i])) },
      "counts must map at most 32 names to finite numbers",
    ],
    [{ counts: new Map() }, "counts must map at most 32 names to finite numbers"],
    [{ label: " " }, "label must be a string with a character that is not white space"],
  ];
  for (const [update, message] of cases) {
    remote.send({ do: "progress", update });
    assert.deepEqual(await remote.next("progress-error"), {
      event: "progress-error",
      name: "TypeError",
      message,
      code: "invalid-update",
      hasDetail: false,
    });
  }
  remote.send({ do: "settle", value: { status: "completed", result: "r" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.deepEqual(lines(row), []);
  remote.close();
});

// specs/task-registry.md#operations: the progress cap.
test("a row keeps only its latest entries up to the progress cap", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input() });
  await remote.next("ran");
  const line = Array.from({ length: PROGRESS_CAP + 1 }, (_, i) => `l${i}`).join("\n");
  remote.send({ do: "progress", update: { line } });
  remote.send({ do: "settle", value: { status: "completed", result: "r" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.equal(row.progress.length, PROGRESS_CAP);
  assert.equal(lines(row)[0], "l1");
  remote.close();
});

// specs/extension-task-api.md#worker: output capture and its lines.
test("the job's standard output and error become progress lines, split per stream, the unfinished lines at settlement", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input() });
  await remote.next("ran");
  // "€" is e2 82 ac: split across writes, it is kept whole.
  remote.send({
    do: "write",
    stream: "stdout",
    chunks: ["a", "b\r", [0xe2, 0x82], [0xac, 0x0a], "c\r"],
  });
  await remote.next("written");
  remote.send({ do: "write", stream: "stderr", chunks: ["e1\nunfinished-err"] });
  await remote.next("written");
  remote.send({ do: "log", text: "logged" });
  await remote.next("written");
  remote.send({ do: "write", stream: "stdout", chunks: ["rest"] });
  await remote.next("written");
  remote.send({ do: "progress", update: { line: "p" } });
  remote.send({ do: "settle", value: { status: "completed", result: "r" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.deepEqual(lines(row), [
    "ab",
    "€",
    "e1",
    "c",
    "logged",
    "unfinished-errlogged!",
    "p",
    "rest",
  ]);
  remote.close();
});

// specs/extension-task-api.md#register: output "discard".
test("a job whose output is discard appends none of its output", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const { taskId } = h.register({ input: remote.input(), output: "discard" });
  await remote.next("ran");
  remote.send({ do: "log", text: "hidden" });
  await remote.next("written");
  remote.send({ do: "progress", update: { line: "shown" } });
  remote.send({ do: "settle", value: { status: "completed", result: "r" } });
  const row = extensionRow(h, taskId);
  await settledRow(row);
  assert.deepEqual(lines(row), ["shown"]);
  remote.close();
});

// specs/extension-task-api.md#cancellation and specs/extension-task-api.md#job-end
test("a cancel aborts the signal with an AbortError naming its cause, and the rows settle with the job's outcome", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const ends: unknown[] = [];
  const { taskId } = h.register({
    input: remote.input({ stopOnAbort: true }),
    onEnd: (end: unknown) => ends.push(end),
  });
  await remote.next("ran");
  const row = extensionRow(h, taskId);
  h.registry.cancel(row);
  assert.deepEqual(await remote.next("aborted"), {
    event: "aborted",
    name: "AbortError",
    message: "killed with Task kill",
    code: "aborted",
    hasDetail: false,
    isError: true,
  });
  await settledRow(row);
  assert.deepEqual([row.status, row.result], ["cancelled", "stopped: killed with Task kill"]);
  await until(() => ends.length === 1, "onEnd");
  assert.deepEqual(ends, [
    {
      status: "cancelled",
      result: "stopped: killed with Task kill",
      started: true,
      terminated: false,
    },
  ]);
  remote.close();
});

// specs/extension-task-api.md#cancellation: the stop grace ends a job in a synchronous loop.
test("a job that does not stop within the stop grace settles cancelled, is terminated, and then ends", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const ends: unknown[] = [];
  const { taskId } = h.register({ input: remote.input(), onEnd: (end: unknown) => ends.push(end) });
  await remote.next("ran");
  remote.send({ do: "write", stream: "stdout", chunks: ["last words"] });
  await remote.next("written");
  remote.send({ do: "spin" });
  const row = extensionRow(h, taskId);
  const cancelledAt = Date.now();
  h.registry.cancel(row, true);
  await settledRow(row);
  assert.ok(Date.now() - cancelledAt >= 990, "the stop grace passed");
  assert.deepEqual(
    [row.status, row.result],
    [
      "cancelled",
      "Extension task did not stop within 1000 ms of cancellation: killed by the user from the task browser",
    ],
  );
  assert.deepEqual(lines(row), ["last words"]);
  await until(() => ends.length === 1, "onEnd");
  assert.deepEqual(ends[0], {
    status: "cancelled",
    result: row.result,
    code: "stop-timeout",
    started: true,
    terminated: true,
  });
  remote.close();
});

// specs/extension-task-api.md#job, specs/extension-task-api.md#joining, specs/extension-task-api.md#job-end
test("a request whose job is stopping creates a queued job, started once that job has left and its onEnd returned", async () => {
  const h = await readyHarness();
  const first = new Remote();
  const second = new Remote();
  const order: string[] = [];
  const a = h.register({
    key: "k",
    input: first.input({ stopOnAbort: true }),
    onEnd: () => order.push("first onEnd"),
  });
  await first.next("ran");
  h.emit({ action: "cancel", extension: "web-fetch", key: "k" });
  const b = h.register({ key: "k", input: second.input() });
  assert.equal(b.joined, false);
  assert.notEqual(b.taskId, a.taskId);
  await second.next("ran");
  order.push("second ran");
  assert.deepEqual(order, ["first onEnd", "second ran"]);
  second.send({ do: "settle", value: { status: "completed", result: "r" } });
  await settledRow(extensionRow(h, b.taskId));
  first.close();
  second.close();
});

// specs/extension-task-api.md#cancellation and specs/extension-task-api.md#job-end
test("a queued job cancelled before it started leaves at once, never runs, and settles in a microtask before its onEnd", async () => {
  const h = await readyHarness();
  const first = new Remote();
  const second = new Remote();
  h.register({ key: "k", input: first.input() });
  await first.next("ran");
  h.emit({ action: "cancel", extension: "web-fetch", key: "k" });
  const order: string[] = [];
  const queued = h.register({
    key: "k",
    input: second.input(),
    onEnd: (end: {
      status: string;
      result: string;
      code?: string;
      started: boolean;
      terminated: boolean;
    }) => {
      order.push(
        `onEnd ${row.status} ${String(end.code)} ${String(end.started)} ${String(end.terminated)}`,
      );
    },
  });
  const row = extensionRow(h, queued.taskId);
  h.registry.cancel(row);
  assert.equal(row.status, "running", "the rows settle in a microtask");
  await settled();
  assert.deepEqual(
    [row.status, row.result],
    ["cancelled", "Extension task cancelled before it started: killed with Task kill"],
  );
  assert.deepEqual(order, ["onEnd cancelled cancelled-before-start false false"]);
  first.send({ do: "settle", value: { status: "cancelled", result: "stopped" } });
  await h.tasks.sessionEnded();
  assert.equal(second.events.length, 0, "the queued job never ran");
  first.close();
  second.close();
});

// specs/extension-task-api.md#session-end
test("the session's end cancels every job and resolves once each has left, its onEnd called", async () => {
  const h = await readyHarness();
  const stops = new Remote();
  const spins = new Remote();
  const ends: string[] = [];
  h.register({ input: stops.input({ stopOnAbort: true }), onEnd: () => ends.push("stops") });
  h.register({ input: spins.input(), onEnd: () => ends.push("spins") });
  await Promise.all([stops.next("ran"), spins.next("ran")]);
  spins.send({ do: "spin" });
  await h.tasks.sessionEnded();
  assert.deepEqual(ends.toSorted(), ["spins", "stops"]);
  assert.deepEqual(
    h.registry.list().map((row) => row.result),
    [
      "stopped: its task registry ended",
      "Extension task did not stop within 1000 ms of cancellation: its task registry ended",
    ],
  );
  stops.close();
  spins.close();
});

// specs/extension-task-api.md#job-end: a failing onEnd is reported, nothing else changes.
test("an onEnd that throws or rejects is reported as one diagnostic", async () => {
  const h = await readyHarness();
  const a = h.register({
    onEnd: () => {
      throw new Error("sync");
    },
  });
  const b = h.register({ onEnd: () => Promise.reject(new Error("async")) });
  await h.tasks.sessionEnded();
  await settled();
  assert.deepEqual(
    h.reports.toSorted(),
    [
      `extension web-fetch: onEnd of job ${String(a.taskId)} failed: sync`,
      `extension web-fetch: onEnd of job ${String(b.taskId)} failed: async`,
    ].toSorted(),
  );
});

// specs/extension-task-api.md#settlement: the result spill.
test("a result longer than the spill length is written to the row's result file, a shorter one is not", async () => {
  const h = await readyHarness();
  const long = "x".repeat(8001);
  const remote = new Remote();
  const first = h.register({ key: "k", input: remote.input() });
  await remote.next("ran");
  const other = registryWithHost([]);
  h.start(other);
  const joined = h.register({ key: "k" });
  remote.send({ do: "settle", value: { status: "completed", result: long } });
  const rows = [extensionRow(h, first.taskId), must(other.get(String(joined.taskId)))];
  await settledRow(must(rows[1]));
  for (const row of rows) {
    assert.equal(row.result, long, "the result is not cut");
    assert.equal(row.resultPath, join(h.agentDir, `${row.taskId}.result.md`));
    assert.equal(readFileSync(must(row.resultPath), "utf8"), long);
  }
  const short = new Remote();
  const shortRow = h.register({ input: short.input() });
  await short.next("ran");
  short.send({ do: "settle", value: { status: "completed", result: "x".repeat(8000) } });
  const row = must(other.get(String(shortRow.taskId)));
  await settledRow(row);
  assert.equal(row.resultPath, undefined);
  remote.close();
  short.close();
});

// specs/extension-task-api.md#settlement: a spill that cannot be written.
test("a result file that cannot be written leaves the row without a resultPath and is reported", async () => {
  const h = await readyHarness();
  // The agent directory is a file.
  h.agentDir = join(h.agentDir, "file");
  writeFileSync(h.agentDir, "");
  const long = "y".repeat(9000);
  const late = new Remote();
  const lateRow = h.register({ input: late.input() });
  await late.next("ran");
  late.send({ do: "settle", value: { status: "completed", result: long } });
  const row = extensionRow(h, lateRow.taskId);
  await settledRow(row);
  assert.equal(row.result, long);
  assert.equal(row.resultPath, undefined);
  const path = join(h.agentDir, `${row.taskId}.result.md`);
  assert.equal(h.reports.length, 1);
  assert.match(
    must(h.reports[0]),
    new RegExp(
      `^extension task ${row.taskId}: cannot write the result file ${path.replaceAll("/", "\\/")}`,
    ),
  );
  late.close();
});
