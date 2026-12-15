import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompletionRegistry } from "../../lib/extension/complete.ts";
import { ExtensionTaskRow } from "../../lib/registry.ts";
import { must } from "../support/must.ts";
import {
  jobModule,
  readyHarness,
  registryWithHost,
  Remote,
  until,
  type Harness,
} from "./support.ts";

/** Model completions of a job per specs/extension-task-api.md#complete. */

interface StreamCall {
  context: unknown;
  options: Record<string, unknown>;
  /** Ends the stream call with this final message, or with this thrown error. */
  end(message: unknown): void;
  fail(error: unknown): void;
}

/** A model registry holding `p/m`, whose stream calls the test ends by hand. */
function models(auth: () => Promise<unknown> = async () => ({ ok: true })) {
  const calls: StreamCall[] = [];
  const registry = {
    find: (provider: string, id: string) =>
      provider === "p" && id === "m" ? { provider, id } : undefined,
    getApiKeyAndHeaders: auth,
    streamSimple: (_model: object, context: unknown, options: Record<string, unknown>) => {
      let end: (message: unknown) => void = () => {};
      let fail: (error: unknown) => void = () => {};
      const result = new Promise((resolve, reject) => {
        end = resolve;
        fail = reject;
      });
      calls.push({ context, options, end: (m) => end(m), fail: (e) => fail(e) });
      return { result: () => result };
    },
  } as unknown as CompletionRegistry;
  return { registry, calls };
}

const usage = {
  input: 1,
  output: 2,
  cacheRead: 3,
  cacheWrite: 4,
  totalTokens: 10,
  cost: { total: 0.5 },
};
const message = (stopReason: string, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: [
    { type: "text", text: "a" },
    { type: "thinking", thinking: "t" },
    { type: "text", text: "b" },
  ],
  stopReason,
  usage,
  ...extra,
});
const request = { provider: "p", id: "m", context: { messages: [] }, options: { maxTokens: 9 } };

/**
 * A job module that answers each completion's rejection with its `code`, its `detail` when the
 * Error has one, and its `message`; support.ts's module keeps the message alone.
 */
const CODED_SOURCE = `
export async function run(input, controller) {
  const channel = new BroadcastChannel(input.channel);
  const send = (event) => channel.postMessage(event);
  const aborters = new Map();
  return new Promise((resolve) => {
    controller.signal.addEventListener("abort", () => {
      const reason = controller.signal.reason;
      send({ event: "aborted", name: reason.name, message: reason.message, isError: reason instanceof Error });
      if (input.stopOnAbort) resolve({ status: "cancelled", result: "stopped: " + reason.message });
    });
    channel.onmessage = (message) => {
      const command = message.data;
      if (command.do === "abort") {
        aborters.get(command.id)?.abort();
        return;
      }
      if (command.do !== "complete") return;
      const aborter = new AbortController();
      aborters.set(command.id, aborter);
      if (command.preAbort) aborter.abort();
      const options = command.abortable ? { ...command.options, signal: aborter.signal } : command.options;
      controller.complete(command.request, options).then(
        (value) => send({ event: "answer", id: command.id, ok: true, value }),
        (error) => send({
          event: "answer",
          id: command.id,
          ok: false,
          code: error.code,
          message: error.message,
          ...("detail" in error ? { detail: error.detail } : {}),
          isError: error instanceof Error,
        }),
      );
    };
    send({ event: "ran", input, keys: Object.keys(controller) });
  });
}`;
const codedModule = jobModule("remote/coded.ts", CODED_SOURCE);

async function started(h: Harness, remote: Remote, fields: Record<string, unknown> = {}) {
  const result = h.register({
    module: codedModule,
    input: remote.input({ stopOnAbort: true }),
    ...fields,
  });
  await remote.next("ran");
  const row = h.registry.get(String(result.taskId)) ?? h.registry.list().at(-1);
  assert.ok(row instanceof ExtensionTaskRow);
  return row;
}

/** A rejection's code and message; its detail when given, and none as a property when not (specs/extension-task-api.md#complete). */
function assertFailure(
  event: Record<string, unknown>,
  code: string,
  text: string,
  detail?: string,
) {
  assert.equal(event.ok, false);
  assert.equal(event.code, code);
  assert.equal(event.message, text);
  if (detail === undefined) assert.equal("detail" in event, false, "no detail property");
  else assert.equal(event.detail, detail);
}

async function answer(remote: Remote, id: number): Promise<Record<string, unknown>> {
  await until(() => remote.events.some((e) => e.event === "answer" && e.id === id), `answer ${id}`);
  const at = remote.events.findIndex((e) => e.event === "answer" && e.id === id);
  return must(remote.events.splice(at, 1)[0]);
}

// specs/extension-task-api.md#complete: the argument checks, in the worker.
test("complete rejects bad arguments with the first failing check's message and sends nothing", async () => {
  const h = await readyHarness();
  const { registry, calls } = models();
  h.modelRegistry = registry;
  const remote = new Remote();
  await started(h, remote);
  const invalid =
    "invalid request: complete takes { provider, id, context, options? }, all cloneable";
  const invalidOptions = "invalid options: complete takes { signal?, timeout? }";
  const cases: Array<[unknown, unknown, string, string]> = [
    [null, undefined, "invalid-request", invalid],
    [{ provider: "p", id: "m" }, undefined, "invalid-request", invalid],
    [{ ...request, options: 3 }, undefined, "invalid-request", invalid],
    [
      { ...request, options: { signal: "s" } },
      1,
      "invalid-request",
      "invalid request: pass the signal as options.signal",
    ],
    [{ ...request, options: { signal: undefined } }, 1, "invalid-options", invalidOptions],
    [request, 1, "invalid-options", invalidOptions],
    [request, { timeout: 0 }, "invalid-options", invalidOptions],
    [request, { timeout: 1.5 }, "invalid-options", invalidOptions],
    [request, { timeout: 2147483648 }, "invalid-options", invalidOptions],
    [request, { signal: {} }, "invalid-options", invalidOptions],
  ];
  let id = 0;
  for (const [req, options, code, error] of cases) {
    id += 1;
    remote.send({ do: "complete", id, request: req, options });
    assert.deepEqual(
      await answer(remote, id),
      { event: "answer", id, ok: false, code, message: error, isError: true },
      String(id),
    );
  }
  // An options.signal already aborted rejects with `aborted` and sends nothing.
  remote.send({ do: "complete", id: 99, request, abortable: true, preAbort: true });
  assertFailure(await answer(remote, 99), "aborted", "aborted");
  assert.equal(calls.length, 0);
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#complete and specs/agent-tool.md#usage
test("a completion resolves with its text, stop reason and message, and its usage goes to the job's first row and the tally", async () => {
  const h = await readyHarness();
  const { registry, calls } = models();
  h.modelRegistry = registry;
  const remote = new Remote();
  const first = await started(h, remote, { key: "k" });
  const other = registryWithHost([]);
  h.start(other);
  const joined = must(other.get(String(h.register({ key: "k" }).taskId)));
  remote.send({ do: "complete", id: 1, request });
  await until(() => calls.length === 1, "the stream call");
  const call = must(calls[0]);
  assert.deepEqual(call.context, request.context);
  assert.equal(call.options.maxTokens, 9);
  assert.ok(call.options.signal instanceof AbortSignal);
  call.end(message("stop"));
  const answered = await answer(remote, 1);
  assert.deepEqual(answered, {
    event: "answer",
    id: 1,
    ok: true,
    value: { text: "ab", stopReason: "stop", message: message("stop") },
  });
  assert.deepEqual(first.usage, {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    cost: 0.5,
    turns: 1,
  });
  assert.equal((joined as ExtensionTaskRow).usage, undefined, "only the first row counts usage");
  assert.deepEqual(h.tallied, [
    { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } },
  ]);
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#complete: every other answer rejects.
test("a completion rejects for a missing model, failed credentials, a provider error, an aborted message, and an unsendable message", async () => {
  const h = await readyHarness();
  let auth: unknown = { ok: true };
  const { registry, calls } = models(async () => auth);
  h.modelRegistry = registry;
  const remote = new Remote();
  const row = await started(h, remote);
  remote.send({ do: "complete", id: 1, request: { ...request, id: "x" } });
  assertFailure(await answer(remote, 1), "model-not-found", "model not found: p/x");
  auth = { ok: false, error: "no key" };
  remote.send({ do: "complete", id: 2, request });
  assertFailure(
    await answer(remote, 2),
    "credentials-failed",
    "credentials failed: no key",
    "no key",
  );
  auth = { ok: true };
  const ends: Array<[(call: StreamCall) => void, string, string, string?]> = [
    [
      (call) => call.fail(new Error("socket")),
      "provider-error",
      "provider error: socket",
      "socket",
    ],
    [
      (call) => call.end(message("error", { errorMessage: "overloaded" })),
      "provider-error",
      "provider error: overloaded",
      "overloaded",
    ],
    [
      (call) => call.end(message("error", { errorMessage: "" })),
      "provider-error",
      "provider error: unknown error",
      "unknown error",
    ],
    [(call) => call.end(message("aborted")), "aborted", "aborted"],
  ];
  let id = 2;
  for (const [end, code, error, detail] of ends) {
    id += 1;
    remote.send({ do: "complete", id, request });
    await until(() => calls.length === id - 2, "the stream call");
    end(must(calls.at(-1)));
    assertFailure(await answer(remote, id), code, error, detail);
  }
  // Why: the structured clone refuses a function field of the final message, the answer's failure.
  id += 1;
  remote.send({ do: "complete", id, request });
  await until(() => calls.length === id - 2, "the stream call");
  must(calls.at(-1)).end(message("stop", { extra: () => 1 }));
  const unsendable = await answer(remote, id);
  assert.equal(unsendable.code, "unsendable-message");
  assert.match(String(unsendable.message), /^unsendable message: ./);
  assert.equal(unsendable.detail, String(unsendable.message).slice("unsendable message: ".length));
  assert.equal(row.usage?.turns, 4, "each final message counts, whatever its answer");
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#complete: the time limit, the worker's abort, and the job's cancel.
test("a completion times out, aborts through options.signal, and aborts with its job", async () => {
  const h = await readyHarness();
  const { registry, calls } = models();
  h.modelRegistry = registry;
  const remote = new Remote();
  const row = await started(h, remote);
  remote.send({ do: "complete", id: 1, request, options: { timeout: 30 } });
  assertFailure(await answer(remote, 1), "timed-out", "timed out after 30 ms");
  const timed = must(calls[0]);
  assert.equal((timed.options.signal as AbortSignal).aborted, true);
  timed.end(message("aborted"));

  remote.send({ do: "complete", id: 2, request, abortable: true });
  await until(() => calls.length === 2, "the second stream call");
  remote.send({ do: "abort", id: 2 });
  assertFailure(await answer(remote, 2), "aborted", "aborted");
  const aborted = must(calls[1]);
  await until(() => (aborted.options.signal as AbortSignal).aborted, "the stream's abort");

  remote.send({ do: "complete", id: 3, request });
  await until(() => calls.length === 3, "the third stream call");
  h.registry.cancel(row);
  assertFailure(await answer(remote, 3), "aborted", "aborted");
  assert.equal((must(calls[2]).options.signal as AbortSignal).aborted, true);
  await h.tasks.sessionEnded();
  remote.close();
});

// specs/extension-task-api.md#complete: the completion limit of one extension across its jobs.
test("at most four completions of one extension are past their wait, the rest proceed in arrival order", async () => {
  const h = await readyHarness();
  const { registry, calls } = models();
  h.modelRegistry = registry;
  const a = new Remote();
  const b = new Remote();
  const c = new Remote();
  await started(h, a);
  await started(h, b);
  await started(h, c, { extension: "other-ext" });
  for (const id of [1, 2, 3])
    a.send({ do: "complete", id, request: { ...request, context: { n: `a${id}` } } });
  await until(() => calls.length === 3, "three stream calls");
  for (const id of [4, 5, 6])
    b.send({ do: "complete", id, request: { ...request, context: { n: `b${id}` } } });
  await until(() => calls.length === 4, "the fourth stream call");
  c.send({ do: "complete", id: 7, request: { ...request, context: { n: "c7" } } });
  await until(
    () => calls.some((call) => (call.context as { n: string }).n === "c7"),
    "the other extension's call",
  );
  assert.deepEqual(
    calls.map((call) => (call.context as { n: string }).n),
    ["a1", "a2", "a3", "b4", "c7"],
  );
  must(calls[0]).end(message("stop"));
  await until(() => calls.length === 6, "the fifth completion of the extension");
  assert.equal((must(calls[5]).context as { n: string }).n, "b5");
  await h.tasks.sessionEnded();
  for (const remote of [a, b, c]) remote.close();
});
