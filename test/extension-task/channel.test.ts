import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionTaskRow } from "../../lib/registry.ts";
import { harness, manualRun, settled } from "./support.ts";

/**
 * The channel and its requests per specs/extension-task-api.md#channel,
 * specs/extension-task-api.md#probe, specs/extension-task-api.md#register, and
 * specs/extension-task-api.md#find, on a host event bus.
 */

// specs/extension-task-api.md#probe
test("probe answers before the main session has started and registers nothing", () => {
  const h = harness();
  assert.deepEqual(h.emit({ action: "probe", extension: 5 }), { ok: true, api: 1 });
  assert.deepEqual(h.registry.list(), []);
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
    error: 'action must be "probe", "register" or "find"',
  });
  assert.deepEqual(h.emit({}), {
    ok: false,
    error: 'action must be "probe", "register" or "find"',
  });
});

// specs/extension-task-api.md#register: the checks, in order; a failed request changes nothing.
test("register answers the first failing check and registers nothing", async () => {
  const h = harness();
  h.start();
  const { run, controllers } = manualRun();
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
    [{ toolCallId: 4, run: "no" }, "toolCallId must be a string"],
    [{ run: "no" }, "run must be a function"],
  ];
  for (const [fields, error] of cases) {
    assert.deepEqual(h.register({ run, ...fields }), { ok: false, error }, JSON.stringify(fields));
  }
  await settled();
  assert.deepEqual(h.registry.list(), []);
  assert.equal(controllers.length, 0);
});

// specs/extension-task-api.md#register: the cause of a registry that is not live.
test("register before the main session started, and after it ended, is refused with the cause", async () => {
  const h = harness();
  const { run } = manualRun();
  assert.deepEqual(h.register({ run }), {
    ok: false,
    error: "task registry is not live: the session has not started",
  });
  h.start();
  await h.tasks.sessionEnded();
  assert.deepEqual(h.register({ run }), {
    ok: false,
    error: "task registry is not live: the session has ended",
  });
  assert.deepEqual(h.registry.list(), []);
});

// specs/extension-task-api.md#register and specs/task-registry.md#task-row
test("register adds one background extension row with the request's fields", () => {
  const h = harness();
  h.start();
  const { run } = manualRun();
  const result = h.register({ run, key: "https://a.example/", label: "reformat a", extra: 1 });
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
  const keyless = h.register({ run });
  const second = h.registry.get(String(keyless.taskId));
  assert.ok(second instanceof ExtensionTaskRow);
  assert.equal(second.key, undefined);
});

// specs/extension-task-api.md#register: the registering tool call gives the cohort; an unknown one a warning.
test("a toolCallId names the registering tool call, or draws the warning and a fresh cohort", () => {
  const h = harness();
  h.start();
  h.started.add("call-1");
  const { run } = manualRun();
  const known = h.register({ run, toolCallId: "call-1" });
  assert.equal(known.warning, undefined);
  assert.equal(h.registry.get(String(known.taskId))?.cohort, "cohort-of-call-1");

  const unknown = h.register({ run, toolCallId: "call-9" });
  assert.equal(unknown.warning, "toolCallId names no tool execution of the session");
  const none = h.register({ run });
  const cohorts = [unknown, none].map((r) => h.registry.get(String(r.taskId))?.cohort);
  assert.notEqual(cohorts[0], "cohort-of-call-9");
  assert.notEqual(
    cohorts[0],
    cohorts[1],
    "each row without a registering tool call has its own cohort",
  );

  // The warning is given whether or not the request registers a row.
  h.register({ run, key: "k" });
  const joined = h.register({ run, key: "k", toolCallId: "call-9" });
  assert.equal(joined.joined, true);
  assert.equal(joined.warning, "toolCallId names no tool execution of the session");
});

// specs/extension-task-api.md#find
test("find checks extension then a required key", () => {
  const h = harness();
  assert.deepEqual(h.emit({ action: "find", extension: "X", key: 1 }), {
    ok: false,
    error: "invalid extension name",
  });
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch" }), {
    ok: false,
    error: "key must be a non-empty string",
  });
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: false,
  });
});

// specs/extension-task-api.md#find
test("find reports a live job and its first running row, and registers nothing", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const { taskId } = h.register({ run: job.run, key: "k" });
  const find = { action: "find", extension: "web-fetch", key: "k" };
  assert.deepEqual(h.emit({ ...find }), { ok: true, live: true, taskId });
  assert.deepEqual(h.emit({ ...find, extension: "other" }), { ok: true, live: false });
  assert.equal(h.registry.list().length, 1);
  job.settle({ status: "completed", result: "done" });
  await settled();
  assert.deepEqual(h.emit({ ...find }), { ok: true, live: false });
});
