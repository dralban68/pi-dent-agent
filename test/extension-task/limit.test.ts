import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CompletionAnswer,
  type CompletionJob,
  type CompletionRegistry,
  Completions,
} from "../../lib/extension/complete.ts";
import { settled } from "./support.ts";

/** Resolves once `check` holds, letting pending callbacks run; needs no timer, so a fake clock does not stop it. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let turn = 0; !check(); turn++) {
    if (turn > 1000) throw new Error(`never reached ${what}`);
    await settled();
  }
}

/**
 * The main thread's side of model completions per specs/extension-task-api.md#complete: the
 * completion limit, the wait, the time limit, and what reaches the model registry. The job is a
 * fake that records the answers its worker would receive.
 */

interface FakeJob extends CompletionJob {
  stopping: boolean;
  answers: Map<number, CompletionAnswer>;
}

function job(extension = "web-fetch"): FakeJob {
  const answers = new Map<number, CompletionAnswer>();
  return {
    extension,
    stopping: false,
    answers,
    answer: (id, answer) => answers.set(id, answer),
    addUsage: () => {},
  };
}

interface Pending<T> {
  resolve(value: T): void;
}

/**
 * A model registry whose model ID names what the call does: `m` resolves its credentials at once,
 * `slow` waits for the test; every stream call waits for the test. It records each lookup.
 */
function models() {
  const lookups: string[] = [];
  const credentials: Array<Pending<unknown>> = [];
  const streams: Array<{ id: string; signal: AbortSignal; end: Pending<unknown> }> = [];
  const registry = {
    find: (provider: string, id: string) => {
      lookups.push(id);
      return { provider, id };
    },
    getApiKeyAndHeaders: (model: { id: string }) => {
      if (model.id !== "slow") return Promise.resolve({ ok: true });
      return new Promise((resolve) => credentials.push({ resolve }));
    },
    streamSimple: (model: { id: string }, _context: unknown, options: { signal: AbortSignal }) => {
      let end: Pending<unknown> = { resolve: () => {} };
      const result = new Promise((resolve) => {
        end = { resolve };
      });
      streams.push({ id: model.id, signal: options.signal, end });
      return { result: () => result };
    },
  } as unknown as CompletionRegistry;
  return { registry, lookups, credentials, streams };
}

const request = (id: number, modelId = "m", timeout?: number) => ({
  id,
  provider: "p",
  modelId,
  context: { messages: [] },
  options: {},
  timeout,
});

const stopMessage = { role: "assistant", content: [], stopReason: "stop" };

// specs/extension-task-api.md#complete: a completion aborted past its wait, before its stream
// call, stops counting at once, even while its credentials are still being resolved.
test("aborting a completion stuck in its credentials frees its slot for the next one at once", async () => {
  const fake = models();
  const completions = new Completions(() => fake.registry);
  const one = job();
  completions.request(one, request(1, "slow"));
  for (const id of [2, 3, 4]) completions.request(one, request(id));
  await until(() => fake.streams.length === 3, "three stream calls");
  completions.request(one, request(5));
  await settled();
  assert.deepEqual(fake.lookups, ["slow", "m", "m", "m"], "the fifth waits");
  completions.abortOne(one, 1);
  assert.deepEqual(one.answers.get(1), { ok: false, code: "aborted", message: "aborted" });
  await until(() => fake.lookups.length === 5, "the fifth completion's lookup");
  assert.equal(fake.credentials.length, 1, "the aborted completion's credentials never returned");
});

// specs/extension-task-api.md#complete: a request reaching the main thread after the job's first
// cancel or its outcome is answered `aborted` without a model lookup.
test("a completion request of a stopping job is answered aborted without a lookup", async () => {
  const fake = models();
  const completions = new Completions(() => fake.registry);
  const stopping = job();
  stopping.stopping = true;
  completions.request(stopping, request(1));
  assert.deepEqual(stopping.answers.get(1), { ok: false, code: "aborted", message: "aborted" });
  await settled();
  assert.deepEqual(fake.lookups, []);
});

// specs/extension-task-api.md#complete: a waiting completion that is aborted leaves the queue.
test("a waiting completion that is aborted leaves the queue and is never looked up", async () => {
  const fake = models();
  const completions = new Completions(() => fake.registry);
  const one = job();
  const other = job();
  for (const id of [1, 2, 3, 4]) completions.request(one, request(id));
  await until(() => fake.streams.length === 4, "four stream calls");
  completions.request(one, request(5, "fifth"));
  completions.request(other, request(6, "sixth"));
  completions.request(one, request(7, "seventh"));
  completions.abortOne(one, 5);
  completions.abortJob(other);
  assert.deepEqual(one.answers.get(5), { ok: false, code: "aborted", message: "aborted" });
  assert.deepEqual(other.answers.get(6), { ok: false, code: "aborted", message: "aborted" });
  fake.streams[0]?.end.resolve(stopMessage);
  await until(() => fake.lookups.length === 5, "the next lookup");
  assert.deepEqual(fake.lookups, ["m", "m", "m", "m", "seventh"]);
});

// specs/extension-task-api.md#complete: the time limit counts from the end of the wait.
test("a completion's time limit does not run while it waits for the completion limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = models();
  const completions = new Completions(() => fake.registry);
  const one = job();
  for (const id of [1, 2, 3, 4]) completions.request(one, request(id));
  await until(() => fake.streams.length === 4, "four stream calls");
  completions.request(one, request(5, "m", 20));
  t.mock.timers.tick(1000);
  await settled();
  assert.equal(one.answers.has(5), false, "no time limit while it waits");
  fake.streams[0]?.end.resolve(stopMessage);
  await until(() => fake.streams.length === 5, "the fifth stream call");
  t.mock.timers.tick(19);
  await settled();
  assert.equal(one.answers.has(5), false);
  t.mock.timers.tick(1);
  assert.deepEqual(one.answers.get(5), {
    ok: false,
    code: "timed-out",
    message: "timed out after 20 ms",
  });
  assert.equal(fake.streams[4]?.signal.aborted, true);
});

// specs/extension-task-api.md#complete: a completion that times out before its stream call has
// failed before one, so it stops counting at once.
test("a completion that times out while resolving its credentials frees its slot at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = models();
  const completions = new Completions(() => fake.registry);
  const one = job();
  completions.request(one, request(1, "slow", 20));
  for (const id of [2, 3, 4]) completions.request(one, request(id));
  await until(() => fake.streams.length === 3, "three stream calls");
  completions.request(one, request(5, "fifth"));
  await settled();
  assert.equal(fake.lookups.includes("fifth"), false, "the fifth waits");
  t.mock.timers.tick(20);
  assert.deepEqual(one.answers.get(1), {
    ok: false,
    code: "timed-out",
    message: "timed out after 20 ms",
  });
  await until(() => fake.lookups.includes("fifth"), "the fifth completion's lookup");
});

// specs/extension-task-api.md#complete: every failure answers the worker, never leaves it waiting.
test("a model registry that throws when read answers a provider error", async () => {
  const completions = new Completions(() => {
    throw new Error("stale context");
  });
  const one = job();
  completions.request(one, request(1));
  await until(() => one.answers.has(1), "the answer");
  assert.deepEqual(one.answers.get(1), {
    ok: false,
    code: "provider-error",
    message: "provider error: stale context",
    detail: "stale context",
  });
});
