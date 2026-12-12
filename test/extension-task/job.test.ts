import assert from "node:assert/strict";
import { test } from "node:test";
import { must } from "../support/must.ts";
import { ExtensionTaskRow, killFromBrowser, killTask, PROGRESS_CAP } from "../../lib/registry.ts";
import {
  harness,
  manualRun,
  registryWithHost,
  settled,
  stoppableRun,
  type Controller,
} from "./support.ts";

/**
 * The extension job per specs/extension-task-api.md#job: its run, controller, joining, progress,
 * settlement, cancellation and stop grace, and session end.
 */

// specs/extension-task-api.md#job and specs/extension-task-api.md#controller
test("run is called once, after the emission, with the job's controller", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const { taskId } = h.register({ run: job.run, key: "k" });
  assert.equal(job.controllers.length, 0, "not during the emission");
  h.register({ run: job.run, key: "k" });
  await settled();
  assert.equal(job.controllers.length, 1);
  const [controller] = job.controllers as [Controller];
  assert.equal(controller.taskId, taskId);
  assert.equal(controller.signal.aborted, false);
  assert.equal(typeof controller.progress, "function");
  assert.equal(controller.modelRegistry, h.modelRegistry);
});

// specs/extension-task-api.md#settlement
test("the awaited value settles every running row with its outcome and no resultPath", async () => {
  const cases: Array<[unknown, string, string]> = [
    [{ status: "completed", result: "ok" }, "completed", "ok"],
    [{ status: "failed", result: "partial" }, "failed", "partial"],
    [{ status: "cancelled", result: "" }, "cancelled", ""],
  ];
  const invalid = "Extension task settled with an invalid value: expected { status, result }.";
  for (const value of [
    { status: "done", result: "x" },
    { status: "completed" },
    "ok",
    undefined,
    null,
  ]) {
    cases.push([value, "failed", invalid]);
  }
  for (const [value, status, result] of cases) {
    const h = harness();
    h.start();
    h.register({ run: async () => value });
    await settled();
    const [row] = h.registry.list();
    assert.equal(row?.status, status, JSON.stringify(value));
    assert.equal(row?.result, result);
    assert.equal(row?.resultPath, undefined);
  }
});

// specs/extension-task-api.md#settlement: a throw or a rejection fails the job.
test("a run that throws or rejects fails with the error's message, or the error as a string", async () => {
  const cases: Array<[() => unknown, string]> = [
    [
      () => {
        throw new Error("boom");
      },
      "Extension task failed: boom",
    ],
    [() => Promise.reject(new TypeError("bad page")), "Extension task failed: bad page"],
    [() => Promise.reject({ message: "plain" }), "Extension task failed: plain"],
    [() => Promise.reject("text"), "Extension task failed: text"],
    [() => Promise.reject({ message: 5 }), "Extension task failed: [object Object]"],
  ];
  for (const [run, result] of cases) {
    const h = harness();
    h.start();
    h.register({ run });
    await settled();
    const [row] = h.registry.list();
    assert.equal(row?.status, "failed");
    assert.equal(row?.result, result);
  }
});

// specs/extension-task-api.md#settlement: delivered as a background row is.
test("a completed row is listed by its cohort's completion notification", async () => {
  const h = harness();
  h.start();
  const { taskId } = h.register({
    run: async () => ({ status: "completed", result: "ok" }),
    label: "reformat\nsecond line",
  });
  await settled();
  assert.deepEqual(h.notices, [
    `Background tasks settled:\n${String(taskId)} · completed · reformat`,
  ]);
  assert.equal(h.registry.get(String(taskId))?.consumed, true);
});

// specs/extension-task-api.md#joining
test("a request of the same extension and key joins the live job and its row", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const first = h.register({ run: job.run, key: "k" });
  const again = h.register({ run: job.run, key: "k", label: "other" });
  assert.deepEqual(again, { ok: true, taskId: first.taskId, joined: true });
  const otherExtension = h.register({ run: job.run, key: "k", extension: "other-ext" });
  const keyless = h.register({ run: job.run });
  assert.equal(otherExtension.joined, false);
  assert.equal(keyless.joined, false);
  assert.equal(h.registry.list().length, 3);
  await settled();
  assert.equal(job.controllers.length, 3, "one run per job, none for the joining request");
});

// specs/extension-task-api.md#joining: a registry holding no running row of the job gets one.
test("a joining request in a registry without the job's row registers a row with its counts and latest entry", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const first = h.register({ run: job.run, key: "k" });
  await settled();
  const [controller] = job.controllers as [Controller];
  controller.progress({ line: "fetched\nreformatting", counts: { done: 1, total: 3 } });
  const other = registryWithHost([]);
  h.start(other);
  const joined = h.register({ run: job.run, key: "k", label: "second view" });
  assert.equal(joined.joined, true);
  assert.notEqual(joined.taskId, first.taskId);
  const row = other.get(String(joined.taskId));
  assert.ok(row instanceof ExtensionTaskRow);
  assert.equal(row.label, "second view");
  assert.deepEqual(row.counts, { done: 1, total: 3 });
  assert.deepEqual(
    row.progress.map((entry) => entry.line),
    ["reformatting"],
  );
  job.settle({ status: "completed", result: "ok" });
  await settled();
  assert.equal(h.registry.get(String(first.taskId))?.status, "completed");
  assert.equal(row.status, "completed", "every row of the job settles");
});

// specs/extension-task-api.md#progress
test("progress amends label and counts, then appends each line, on every running row", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const first = h.register({ run: job.run, key: "k" });
  await settled();
  const other = registryWithHost([]);
  h.start(other);
  const second = h.register({ run: job.run, key: "k" });
  const rows = [h.registry.get(String(first.taskId)), other.get(String(second.taskId))];
  const [controller] = job.controllers as [Controller];

  controller.progress({ line: "a\r\nb\rc\n", counts: { z: 1, a: 2 }, label: "new label" });
  controller.progress({ line: "" });
  for (const row of rows) {
    assert.ok(row instanceof ExtensionTaskRow);
    assert.deepEqual(
      row.progress.map((entry) => entry.line),
      ["a", "b", "c", ""],
    );
    assert.equal(row.label, "new label");
    assert.deepEqual(Object.entries(row.counts ?? {}), [
      ["z", 1],
      ["a", 2],
    ]);
  }
  controller.progress({ counts: { done: 0 } });
  assert.deepEqual(rows[0] instanceof ExtensionTaskRow && rows[0].counts, { done: 0 });
  controller.progress({ counts: {} });
  for (const row of rows) assert.ok(row instanceof ExtensionTaskRow && row.counts === undefined);
});

// specs/extension-task-api.md#progress: the progress cap applies.
test("a row keeps only its latest entries up to the progress cap", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run });
  await settled();
  const lines = Array.from({ length: PROGRESS_CAP + 1 }, (_, i) => `line ${i}`);
  (job.controllers[0] as Controller).progress({ line: lines.join("\n") });
  const [row] = h.registry.list();
  assert.equal(row?.progress.length, PROGRESS_CAP);
  assert.equal(row?.progress[0]?.line, "line 1");
});

// specs/extension-task-api.md#progress: the checks, in order, each a TypeError that changes nothing.
test("progress throws a TypeError for the first failing check and changes nothing", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run });
  await settled();
  const controller = job.controllers[0] as Controller;
  const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`n${i}`, i]));
  const cases: Array<[unknown, string]> = [
    [undefined, "progress update must carry line, counts or label"],
    ["text", "progress update must carry line, counts or label"],
    [{ other: 1 }, "progress update must carry line, counts or label"],
    [{ line: 5, counts: "x" }, "line must be a string"],
    [
      { line: "ok", counts: { n: Number.NaN } },
      "counts must map at most 32 names to finite numbers",
    ],
    [{ counts: tooMany }, "counts must map at most 32 names to finite numbers"],
    [{ counts: { ["x".repeat(65)]: 1 } }, "counts must map at most 32 names to finite numbers"],
    [{ counts: { "": 1 } }, "counts must map at most 32 names to finite numbers"],
    [{ counts: { n: "1" } }, "counts must map at most 32 names to finite numbers"],
    [
      { line: "ok", label: "  " },
      "label must be a string with a character that is not white space",
    ],
  ];
  for (const [update, message] of cases) {
    assert.throws(() => controller.progress(update), { name: "TypeError", message });
  }
  const [row] = h.registry.list();
  assert.deepEqual(row?.progress, []);
  assert.equal(row?.label, "reformat");
});

// specs/extension-task-api.md#progress: after the job left the job table.
test("progress after the job settled changes nothing and does not throw", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run });
  await settled();
  job.settle({ status: "completed", result: "ok" });
  await settled();
  const controller = job.controllers[0] as Controller;
  controller.progress("not even an object");
  controller.progress({ line: "late" });
  assert.deepEqual(h.registry.list()[0]?.progress, []);
});

// specs/extension-task-api.md#cancellation: the abort reason names the first cancel's cause.
test("a cancel aborts the signal with an AbortError naming its cause, and the rows settle with the job", async () => {
  const causes: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ["killed with Task kill", (h) => killTask(h.registry, must(h.registry.list()[0]))],
    [
      "killed by the user from the task browser",
      (h) => killFromBrowser(h.registry, must(h.registry.list()[0])),
    ],
    ["its task registry ended", (h) => h.registry.end()],
  ];
  for (const [message, cancel] of causes) {
    const h = harness();
    h.start();
    const controllers: Controller[] = [];
    h.register({ run: stoppableRun(controllers), key: "k" });
    await settled();
    cancel(h);
    // A later cancel of the same job changes nothing more.
    killFromBrowser(h.registry, must(h.registry.list()[0]));
    const reason = controllers[0]?.signal.reason as Error;
    assert.equal(reason.name, "AbortError");
    assert.equal(reason.message, message);
    await settled();
    const [row] = h.registry.list();
    assert.equal(row?.status, "cancelled");
    assert.equal(row?.result, `stopped: AbortError: ${message}`);
  }
});

// specs/extension-task-api.md#cancellation: the stop grace.
test("a job that does not stop within the stop grace settles cancelled and leaves the table", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run, key: "k" });
  await settled();
  killTask(h.registry, must(h.registry.list()[0]));
  t.mock.timers.tick(999);
  await settled();
  const [row] = h.registry.list();
  assert.equal(row?.status, "running");
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: true,
    taskId: row?.taskId,
  });
  t.mock.timers.tick(1);
  assert.equal(row?.status, "cancelled");
  assert.equal(
    row?.result,
    "Extension task did not stop within 1000 ms of cancellation: killed with Task kill",
  );
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: false,
  });
  // A value arriving after the stop grace is ignored.
  job.settle({ status: "completed", result: "late" });
  await settled();
  assert.equal(
    row?.result,
    "Extension task did not stop within 1000 ms of cancellation: killed with Task kill",
  );
});

// specs/extension-task-api.md#job and specs/extension-task-api.md#joining: a request behind a
// stopping job is queued.
test("a request whose job is stopping creates a queued job that runs once that job leaves", async () => {
  const h = harness();
  h.start();
  const stopping = manualRun();
  const first = h.register({ run: stopping.run, key: "k" });
  await settled();
  killTask(h.registry, must(h.registry.get(String(first.taskId))));
  const next = manualRun();
  const queued = h.register({ run: next.run, key: "k" });
  assert.equal(queued.joined, false);
  assert.notEqual(queued.taskId, first.taskId);
  // The queued job is live and not stopping, so a later request joins it.
  assert.deepEqual(h.register({ run: next.run, key: "k" }), {
    ok: true,
    taskId: queued.taskId,
    joined: true,
  });
  await settled();
  assert.equal(next.controllers.length, 0, "not before the stopping job leaves");
  stopping.settle({ status: "cancelled", result: "stopped" });
  await settled();
  assert.equal(next.controllers.length, 1);
  assert.equal(next.controllers[0]?.taskId, queued.taskId);
});

// specs/extension-task-api.md#cancellation: a queued job cancelled before its run.
test("a queued job cancelled before it started leaves at once and never runs", async () => {
  const h = harness();
  h.start();
  const stopping = manualRun();
  const first = h.register({ run: stopping.run, key: "k" });
  await settled();
  killTask(h.registry, must(h.registry.get(String(first.taskId))));
  const next = manualRun();
  const queued = h.register({ run: next.run, key: "k" });
  const row = must(h.registry.get(String(queued.taskId)));
  killFromBrowser(h.registry, row);
  // It left the job table: the next request is queued behind the stopping job again.
  const third = h.register({ run: next.run, key: "k" });
  assert.equal(third.joined, false);
  await settled();
  assert.equal(row.status, "cancelled");
  assert.equal(
    row.result,
    "Extension task cancelled before it started: killed by the user from the task browser",
  );
  stopping.settle({ status: "cancelled", result: "stopped" });
  await settled();
  assert.equal(next.controllers.length, 1, "only the third request's job runs");
  assert.equal(next.controllers[0]?.taskId, third.taskId);
});

// specs/extension-task-api.md#session-end
test("the session's end cancels every job and resolves once each has left, at most one stop grace later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  h.start();
  const stubborn = manualRun();
  h.register({ run: stubborn.run, key: "slow" });
  const controllers: Controller[] = [];
  h.register({ run: stoppableRun(controllers), key: "quick" });
  // A job whose rows are in another registry is cancelled as well.
  const elsewhere = registryWithHost([]);
  h.start(elsewhere);
  h.register({ run: stoppableRun(controllers), key: "other" });
  await settled();
  let done = false;
  const ended = h.tasks.sessionEnded().then(() => {
    done = true;
  });
  await settled();
  assert.deepEqual(
    controllers.map((c) => (c.signal.reason as Error).message),
    ["its task registry ended", "its task registry ended"],
  );
  assert.equal(done, false, "the stubborn job has not left yet");
  t.mock.timers.tick(1000);
  await ended;
  assert.deepEqual(
    h.registry.list().map((row) => row.status),
    ["cancelled", "cancelled"],
  );
  assert.equal(elsewhere.list()[0]?.status, "cancelled");
});

// specs/extension-task-api.md#controller: `modelRegistry` is read when `run` is called.
test("the controller's modelRegistry is the one the main session has when run is called", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run });
  const later = { name: "replaced after the register" };
  h.modelRegistry = later;
  await settled();
  assert.equal(job.controllers[0]?.modelRegistry, later);
});

// specs/extension-task-api.md#settlement: a value or error that throws when read still settles the job.
test("a run whose error or value throws when read settles failed", async () => {
  const unreadable = {
    get message(): string {
      throw new Error("getter boom");
    },
    toString(): string {
      throw new Error("no text either");
    },
  };
  const cannotRead = "Extension task failed: an error that cannot be read or converted to a string";
  const invalid = "Extension task settled with an invalid value: expected { status, result }.";
  const convertible = {
    get message(): string {
      throw new Error("getter boom");
    },
    toString(): string {
      return "as text";
    },
  };
  const cases: Array<[string, () => unknown, string]> = [
    ["a rejection", () => Promise.reject(unreadable), cannotRead],
    [
      "a rejection whose message throws but converts",
      () => Promise.reject(convertible),
      "Extension task failed: as text",
    ],
    [
      "a throw",
      () => {
        throw unreadable;
      },
      cannotRead,
    ],
    [
      "a value",
      async () => ({
        get status(): string {
          throw new Error("getter boom");
        },
        result: "x",
      }),
      invalid,
    ],
    [
      "a thenable",
      () => ({
        // oxlint-disable-next-line unicorn/no-thenable -- the case under test is a thenable whose `then` throws
        get then(): unknown {
          throw new Error("then getter");
        },
      }),
      "Extension task failed: then getter",
    ],
  ];
  for (const [what, run, result] of cases) {
    const h = harness();
    h.start();
    h.register({ run });
    await settled();
    const [row] = h.registry.list();
    assert.equal(row?.status, "failed", what);
    assert.equal(row?.result, result, what);
  }
});

// specs/extension-task-api.md#progress: counts are a plain object.
test("counts that are not a plain object throw the counts TypeError; a null-prototype object and a __proto__ name are kept", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  h.register({ run: job.run });
  await settled();
  const controller = must(job.controllers[0]);
  controller.progress({ counts: { done: 1 } });
  class Counts {
    done = 2;
  }
  for (const counts of [new Map([["done", 2]]), new Date(), [4, 5], new Counts()]) {
    assert.throws(() => controller.progress({ counts }), {
      name: "TypeError",
      message: "counts must map at most 32 names to finite numbers",
    });
  }
  const row = h.registry.list()[0];
  assert.ok(row instanceof ExtensionTaskRow);
  assert.deepEqual(row.counts, { done: 1 }, "a refused update changes nothing");

  const bare: Record<string, number> = Object.create(null) as Record<string, number>;
  bare.done = 3;
  controller.progress({ counts: bare });
  assert.deepEqual(Object.entries(row.counts ?? {}), [["done", 3]]);
  controller.progress({ counts: JSON.parse('{"__proto__":3,"a":1}') as unknown });
  assert.deepEqual(Object.entries(row.counts ?? {}), [
    ["__proto__", 3],
    ["a", 1],
  ]);
});

// specs/extension-task-api.md#job and specs/extension-task-api.md#cancellation: a job cancelled
// before its run, though not queued.
test("a job cancelled before its run is never run, and its rows settle in a microtask after the cancel", async () => {
  const h = harness();
  h.start();
  const job = manualRun();
  const { taskId } = h.register({ run: job.run, key: "k" });
  const row = must(h.registry.get(String(taskId)));
  killTask(h.registry, row);
  assert.equal(row.status, "running", "not during the cancel");
  await settled();
  assert.equal(job.controllers.length, 0);
  assert.equal(row.status, "cancelled");
  assert.equal(row.result, "Extension task cancelled before it started: killed with Task kill");
  assert.deepEqual(h.notices, [], "the Task kill consumed the row before it settled");
});

// specs/extension-task-api.md#find: a queued job is live.
test("find reports a queued job's running row", async () => {
  const h = harness();
  h.start();
  const stopping = manualRun();
  const first = h.register({ run: stopping.run, key: "k" });
  await settled();
  killTask(h.registry, must(h.registry.get(String(first.taskId))));
  // The queued job's only row is in a registry that holds no row of the stopping job.
  h.start(registryWithHost([]));
  const queued = h.register({ run: manualRun().run, key: "k" });
  assert.equal(queued.joined, false);
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: true,
    taskId: queued.taskId,
  });
});

// specs/extension-task-api.md#register: a registry its main session ended, before the job table hears of it.
test("register after the main session's task registry ended is refused as ended", () => {
  const h = harness();
  h.start();
  h.registry.end();
  assert.deepEqual(h.register({ run: manualRun().run }), {
    ok: false,
    error: "task registry is not live: the session has ended",
  });
});

// specs/extension-task-api.md#find and specs/extension-task-api.md#session-end
test("find still names the ended registry's running row while the session's end waits for the job", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  h.start();
  const { taskId } = h.register({ run: manualRun().run, key: "k" });
  await settled();
  h.registry.end();
  const ended = h.tasks.sessionEnded();
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: true,
    taskId,
  });
  t.mock.timers.tick(1000);
  await ended;
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: false,
  });
});
