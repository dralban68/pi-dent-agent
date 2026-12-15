import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionTaskRow } from "../../lib/registry.ts";
import { harness, readyHarness, Remote, settled, until } from "./support.ts";

/**
 * The channel and its requests per specs/extension-task-api.md#channel,
 * specs/extension-task-api.md#probe, specs/extension-task-api.md#register,
 * specs/extension-task-api.md#find, and specs/extension-task-api.md#cancel, on a host event bus.
 */

const ACTION_ERROR = 'action must be "probe", "register", "find" or "cancel"';

// specs/extension-task-api.md#probe
test("probe answers api 2 before the main session has started, workers pending then true, and registers nothing", async () => {
  const h = harness();
  const first = h.emit({ action: "probe", extension: 5 }) as Record<string, unknown>;
  assert.deepEqual(Object.keys(first), ["ok", "api", "workers", "ready"]);
  assert.equal(first.ok, true);
  assert.equal(first.api, 2);
  assert.equal(first.workers, "pending");
  assert.equal(await first.ready, true);
  const later = h.emit({ action: "probe" }) as Record<string, unknown>;
  assert.equal(later.workers, true);
  assert.equal(await later.ready, true);
  assert.deepEqual(h.registry.list(), []);
  assert.deepEqual(h.reports, []);
});

// specs/extension-task-api.md#channel
test("a request that is not an extensible object gets no result", () => {
  const h = harness();
  const frozen = Object.freeze({ action: "probe" });
  assert.equal(h.emit(frozen), undefined);
  const sealed = Object.seal({ action: "probe", result: "before" });
  assert.equal(h.emit(sealed), "before");
});

// specs/extension-task-api.md#channel
test("an unknown action is refused, and the result replaces the value it held", () => {
  const h = harness();
  assert.deepEqual(h.emit({ action: "list", result: { ok: true } }), {
    ok: false,
    code: "unknown-action",
    error: ACTION_ERROR,
  });
  assert.deepEqual(h.emit({}), { ok: false, code: "unknown-action", error: ACTION_ERROR });
});

// specs/extension-task-api.md#channel: the version this one replaces gets no result.
test("a request on the v1 channel gets no result", async () => {
  const { createEventBus } = await import("@earendil-works/pi-coding-agent");
  const { ExtensionTasks } = await import("../../lib/extension/channel.ts");
  const bus = createEventBus();
  const tasks = new ExtensionTasks(
    { started: () => false, cohortFor: (id) => id, clear: () => {} },
    { report: () => {} },
  );
  tasks.subscribe(bus, () => {});
  const request: Record<string, unknown> = { action: "probe" };
  bus.emit("pi-dent:extension-task:v1", request);
  assert.equal(request.result, undefined);
});

// specs/extension-task-api.md#register: the checks, in order; a failed request changes nothing.
test("register answers the first failing check and registers nothing", async () => {
  const h = await readyHarness();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  cyclic.stopOnAbort = true;
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ extension: "Web", label: " " }, "invalid extension name"],
    [{ extension: "a".repeat(65) }, "invalid extension name"],
    [{ extension: "web--fetch" }, "invalid extension name"],
    [{ extension: 7 }, "invalid extension name"],
    [
      { label: " \n\t", key: "" },
      "label must be a string with a character that is not white space",
    ],
    [{ label: 3 }, "label must be a string with a character that is not white space"],
    [{ key: "", toolCallId: 4 }, "key must be a non-empty string"],
    [{ key: 9 }, "key must be a non-empty string"],
    [{ toolCallId: 4, module: "x" }, "toolCallId must be a string"],
    [{ module: "/abs/job.ts", input: () => 1 }, "module must be a file: URL"],
    [{ module: "https://a.example/job.ts" }, "module must be a file: URL"],
    [{ module: 5 }, "module must be a file: URL"],
    [{ input: () => 1, output: "x" }, "input must be a value that structured clone accepts"],
    [{ input: Symbol("s") }, "input must be a value that structured clone accepts"],
    [{ output: "stdout", onEnd: 1 }, 'output must be "progress" or "discard"'],
    [{ onEnd: "no" }, "onEnd must be a function"],
  ];
  for (const [fields, error] of cases) {
    assert.deepEqual(
      h.register(fields),
      { ok: false, code: "invalid-request", error },
      String(Object.keys(fields)),
    );
  }
  // A cyclic input is cloned, not refused.
  assert.equal(h.register({ input: cyclic, key: "cyclic" }).ok, true);
  await h.tasks.sessionEnded();
  assert.equal(h.registry.list().length, 1);
});

// specs/extension-task-api.md#register: the cause of a registry that is not live, then the worker check.
test("register is refused before the main session started, while the check is pending, and after the session ended", async () => {
  const h = harness();
  assert.deepEqual(h.register({}), {
    ok: false,
    code: "registry-not-live",
    error: "task registry is not live: the session has not started",
    detail: "the session has not started",
  });
  h.start();
  assert.deepEqual(h.register({}), {
    ok: false,
    code: "workers-pending",
    error: "job workers are not checked yet",
  });
  await h.ready();
  await h.tasks.sessionEnded();
  assert.deepEqual(h.register({}), {
    ok: false,
    code: "registry-not-live",
    error: "task registry is not live: the session has ended",
    detail: "the session has ended",
  });
  assert.deepEqual(h.registry.list(), []);
});

// specs/extension-task-api.md#register and specs/task-registry.md#task-row
test("register adds one background extension row with the request's fields", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const result = h.register({
    key: "https://a.example/",
    label: "reformat a",
    extra: 1,
    input: remote.input({ stopOnAbort: true }),
  });
  assert.deepEqual(Object.keys(result), ["ok", "taskId", "joined"]);
  assert.equal(result.ok, true);
  assert.equal(result.joined, false);
  const [row] = h.registry.list();
  assert.ok(row instanceof ExtensionTaskRow);
  assert.equal(row.taskId, result.taskId);
  assert.equal(row.kind, "extension");
  assert.equal(row.status, "running");
  assert.equal(row.background, true);
  assert.equal(row.consumed, false);
  assert.equal(row.label, "reformat a");
  assert.equal(row.extension, "web-fetch");
  assert.equal(row.key, "https://a.example/");
  assert.equal(row.counts, undefined);
  assert.equal(row.usage, undefined);
  const keyless = h.register({ input: remote.input({ stopOnAbort: true }) });
  const second = h.registry.get(String(keyless.taskId));
  assert.ok(second instanceof ExtensionTaskRow);
  assert.equal(second.key, undefined);
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#register: the registering tool call gives the cohort; an unknown one a warning.
test("a toolCallId names the registering tool call, or draws the warning and a fresh cohort", async () => {
  const h = await readyHarness();
  h.started.add("call-1");
  const known = h.register({ toolCallId: "call-1" });
  assert.equal(known.warning, undefined);
  assert.equal(h.registry.get(String(known.taskId))?.cohort, "cohort-of-call-1");

  const unknown = h.register({ toolCallId: "call-9" });
  assert.equal(unknown.warning, "toolCallId names no tool execution of the session");
  const none = h.register({});
  const cohorts = [unknown, none].map((r) => h.registry.get(String(r.taskId))?.cohort);
  assert.notEqual(cohorts[0], "cohort-of-call-9");
  assert.notEqual(
    cohorts[0],
    cohorts[1],
    "each row without a registering tool call has its own cohort",
  );

  // The warning is given whether or not the request registers a row.
  h.register({ key: "k" });
  const joined = h.register({ key: "k", toolCallId: "call-9" });
  assert.equal(joined.joined, true);
  assert.equal(joined.warning, "toolCallId names no tool execution of the session");
  await h.tasks.sessionEnded();
});

// specs/extension-task-api.md#find
test("find checks extension then a required key", () => {
  const h = harness();
  assert.deepEqual(h.emit({ action: "find", extension: "X", key: 1 }), {
    ok: false,
    code: "invalid-request",
    error: "invalid extension name",
  });
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch" }), {
    ok: false,
    code: "invalid-request",
    error: "key must be a non-empty string",
  });
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: false,
    stopping: false,
  });
});

// specs/extension-task-api.md#find
test("find reports a live job, a clone of its input, and its first running row, and registers nothing", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  const input = remote.input({ nested: { n: 1 } });
  const { taskId } = h.register({ key: "k", input });
  const find = { action: "find", extension: "web-fetch", key: "k" };
  const found = h.emit({ ...find }) as Record<string, unknown>;
  assert.deepEqual(found, { ok: true, live: true, stopping: false, input, taskId });
  assert.notEqual(found.input, input, "the input is a clone made for this result");
  assert.deepEqual(h.emit({ ...find, extension: "other" }), {
    ok: true,
    live: false,
    stopping: false,
  });
  assert.equal(h.registry.list().length, 1);
  await remote.next("ran");
  remote.send({ do: "settle", value: { status: "completed", result: "done" } });
  await until(() => !(h.emit({ ...find }) as { live: boolean }).live, "the job's end");
  assert.deepEqual(h.emit({ ...find }), { ok: true, live: false, stopping: false });
  remote.close();
});

// specs/extension-task-api.md#find: a job without input has no `input`; a stopping one is reported as such.
test("find reports stopping once every live job of the key is stopping, and the input of the job a register would join", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  h.register({ key: "k", input: remote.input({ stopOnAbort: false, first: true }) });
  await remote.next("ran");
  const find = { action: "find", extension: "web-fetch", key: "k" };
  h.emit({ action: "cancel", extension: "web-fetch", key: "k" });
  const stopping = h.emit({ ...find }) as Record<string, unknown>;
  assert.equal(stopping.live, true);
  assert.equal(stopping.stopping, true);
  assert.deepEqual(stopping.input, remote.input({ stopOnAbort: false, first: true }));
  // A register now creates a queued job, which a further register would join.
  const queued = h.register({ key: "k", input: undefined });
  assert.equal(queued.joined, false);
  const both = h.emit({ ...find }) as Record<string, unknown>;
  assert.equal(both.stopping, false);
  assert.equal("input" in both, false, "the queued job has no input");
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#cancel: the checks, in order.
test("cancel answers the first failing check", () => {
  const h = harness();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ extension: "X", key: "k" }, "invalid extension name"],
    [{ extension: "web-fetch" }, "cancel takes exactly one of key and taskId"],
    [
      { extension: "web-fetch", key: "k", taskId: "t" },
      "cancel takes exactly one of key and taskId",
    ],
    [{ extension: "web-fetch", key: "" }, "key must be a non-empty string"],
    [{ extension: "web-fetch", taskId: 3 }, "taskId must be a non-empty string"],
    [
      { extension: "web-fetch", key: "k", reason: "\u0007 \u009f" },
      "reason must be a string with a character that is not white space",
    ],
    [
      { extension: "web-fetch", key: "k", reason: 4 },
      "reason must be a string with a character that is not white space",
    ],
  ];
  for (const [fields, error] of cases) {
    assert.deepEqual(h.emit({ action: "cancel", ...fields }), {
      ok: false,
      code: "invalid-request",
      error,
    });
  }
  assert.deepEqual(h.emit({ action: "cancel", extension: "web-fetch", key: "k" }), {
    ok: true,
    cancelled: false,
  });
});

// specs/extension-task-api.md#cancel
test("cancel by key or by taskId cancels the job with its reason, control characters removed", async () => {
  const h = await readyHarness();
  const a = new Remote();
  const b = new Remote();
  h.register({ key: "a", input: a.input({ stopOnAbort: true }) });
  const second = h.register({ key: "b", input: b.input({ stopOnAbort: true }) });
  await Promise.all([a.next("ran"), b.next("ran")]);
  assert.deepEqual(
    h.emit({ action: "cancel", extension: "web-fetch", key: "a", reason: "user\u0007 quit" }),
    { ok: true, cancelled: true },
  );
  const firstAbort = await a.next("aborted");
  assert.equal(firstAbort.message, "user quit");
  assert.equal(firstAbort.code, "aborted");
  assert.equal(firstAbort.hasDetail, false);
  assert.deepEqual(h.emit({ action: "cancel", extension: "other", taskId: second.taskId }), {
    ok: true,
    cancelled: false,
  });
  assert.deepEqual(h.emit({ action: "cancel", extension: "web-fetch", taskId: second.taskId }), {
    ok: true,
    cancelled: true,
  });
  const secondAbort = await b.next("aborted");
  assert.equal(secondAbort.message, "cancelled by its extension");
  assert.equal(secondAbort.code, "aborted");
  assert.equal(secondAbort.hasDetail, false);
  await until(() => h.registry.list().every((row) => row.status !== "running"), "settled rows");
  assert.deepEqual(
    h.registry.list().map((row) => [row.status, row.result]),
    [
      ["cancelled", "stopped: user quit"],
      ["cancelled", "stopped: cancelled by its extension"],
    ],
  );
  await settled();
  await h.tasks.sessionEnded();
  a.close();
  b.close();
});
