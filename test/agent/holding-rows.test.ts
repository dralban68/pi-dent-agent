import { test, after } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { DispatchEngine, type BootSnapshot } from "../../lib/engine.ts";
import { sessionNotes } from "../../lib/agent/session-notes.ts";
import {
  AgentTaskRow,
  type ExtensionTaskRow,
  TaskRegistry,
  type TaskRow,
} from "../../lib/registry.ts";
import type { CancelCause } from "../../lib/task-row.ts";
import { engineDeps } from "../support/engine-deps.ts";
import type { HostSession } from "../../lib/host.ts";
import { at, must } from "../support/must.ts";

/**
 * specs/agent-tool.md#child-session: a running extension row ends no attempt's wait unless it is a
 * holding row; specs/task-registry.md#registry-end adopts it, and specs/task-registry.md#cohorts
 * marks its line in the adopting registry's notification. Real child sessions run on a scripted
 * faux provider; the extension rows are registered straight into the child's task registry.
 */

const agentDir = mkdtempSync(join(tmpdir(), "pi-dent-holding-"));
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

const faux = registerFauxProvider({ models: [{ id: "m" }], tokensPerSecond: 60 });
after(() => faux.unregister());
const realCreate = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (options) => {
  const runtime = await realCreate(options);
  runtime.registerProvider(faux.models[0].provider, {
    apiKey: "k",
    baseUrl: "http://faux.invalid",
    api: faux.api as never,
    streamSimple: must(getApiProvider(faux.api as never)).streamSimple as never,
    models: [
      {
        id: "m",
        name: "m",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 4096,
      },
    ],
  });
  return runtime;
};

const boot = {
  cwd: "/tmp",
  config: {
    merged: {},
    layers: {},
    projectRoot: "/tmp",
    diagnostics: [],
    liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
  },
  agents: [],
  agentIndex: new Map(),
  skills: [],
  skillIndex: new Map(),
  plugins: [],
  pluginIndex: new Map(),
  diagnostics: [],
  maxRecoveryRetries: 0,
  sessionTtlDays: 30,
} as unknown as BootSnapshot;

const model = faux.getModel();
function makeHost(notifications: string[] = []): HostSession {
  return {
    cwd: () => "/tmp",
    sessionId: () => `sess-${Math.random().toString(36).slice(2)}`,
    sessionFile: () => undefined,
    sessionDir: () => "/tmp",
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent"],
    inventory: () => [model as never],
    configuredModels: () => [model as never],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: (m) => notifications.push(m),
  };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, tick(ms).then(() => "pending" as const)]);
const text = (r: { content: { type: string; text?: string }[] }) => r.content[0]?.text ?? "";
const turns = (r: { details?: unknown }) =>
  at((r.details as { results: { usage: { turns: number } }[] }).results, 0).usage.turns;

/** The longest the first model turn may take; the faux model paces it with a timer. */
const SIGNAL_BOUND_MS = 5000;

/**
 * Resolves once the attempt's first model turn has ended, as the dispatch's row counts it
 * (specs/agent-tool.md#usage), and the turns of the event loop after it have run, so an attempt
 * that waits is in its wait. The turn's end is the registry change that counts it
 * (specs/task-registry.md#registry-changes), bounded in time: the turn ends on a timer, which
 * no number of event loop turns outlasts. The entry into the wait has no signal of its own: it
 * follows that change within microtasks, which the event loop turns after it cover.
 */
async function firstTurnEnded(engine: DispatchEngine): Promise<void> {
  const counted = (): boolean => {
    const row = engine.registry.list()[0];
    return row instanceof AgentTaskRow && (row.usage?.turns ?? 0) >= 1;
  };
  let unsubscribe = (): void => {};
  let bound: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      unsubscribe = engine.registry.subscribe(() => {
        if (counted()) resolve();
      });
      bound = setTimeout(
        () => reject(new Error(`the first model turn did not end within ${SIGNAL_BOUND_MS} ms`)),
        SIGNAL_BOUND_MS,
      );
      if (counted()) resolve();
    });
  } finally {
    clearTimeout(bound);
    unsubscribe();
  }
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** The task registry of the dispatch's current attempt: the child session's. */
function childRegistry(engine: DispatchEngine): TaskRegistry {
  const row = must(engine.registry.list()[0]);
  assert.ok(row instanceof AgentTaskRow);
  return must(row.children);
}

/** A running background extension row whose job records each cancel it gets. */
function registerExtension(registry: TaskRegistry, cohort: string, cancels: CancelCause[] = []) {
  const row = registry.register({
    kind: "extension",
    cohort,
    label: "crawl",
    background: true,
    extension: "web",
  });
  row.cancel = (cause) => {
    cancels.push(cause ?? "kill");
    registry.settle(row, { status: "cancelled", result: "stopped" });
  };
  return row;
}

/**
 * Scripts the child: its first model turn runs `onFirstTurn` against the child's registry, then
 * every turn answers `notified` once a completion notification reached it, else `idle`.
 */
function scriptChild(engine: () => DispatchEngine, onFirstTurn: (child: TaskRegistry) => void) {
  let turn = 0;
  const step: FauxResponseStep = async (context): Promise<AssistantMessage> => {
    if (turn++ === 0) onFirstTurn(childRegistry(engine()));
    const last = JSON.stringify(context.messages.at(-1));
    return fauxAssistantMessage(last.includes("Background tasks settled") ? "notified" : "idle");
  };
  faux.setResponses(Array.from({ length: 6 }, () => step));
}

function newEngine(notifications: string[] = []): DispatchEngine {
  const host = makeHost(notifications);
  return new DispatchEngine(boot, () => host, undefined, undefined, undefined, engineDeps());
}

const dispatch = (engine: DispatchEngine) =>
  engine.dispatch({
    toolCallId: "call-1",
    params: { prompt: "OUTER", task: "go", background: false },
    host: makeHost(),
    cohortId: "cohort-1",
  });

// specs/agent-tool.md#child-session, specs/task-registry.md#registry-end, specs/task-registry.md#cohorts
test("an attempt whose only running rows are extension rows ends; they are adopted and go on", async () => {
  const notifications: string[] = [];
  const engine = newEngine(notifications);
  const cancels: CancelCause[] = [];
  let child: TaskRegistry | undefined;
  let row: ExtensionTaskRow | undefined;
  scriptChild(
    () => engine,
    (registry) => {
      child = registry;
      row = registerExtension(registry, "ext-cohort", cancels);
    },
  );

  const result = await within(dispatch(engine), 5000);
  assert.notEqual(result, "pending", "the running extension row must not keep the attempt waiting");
  const settled = result as Awaited<ReturnType<typeof dispatch>>;
  assert.equal(settled.isError, undefined, text(settled));
  assert.equal(text(settled), "idle");
  assert.equal(turns(settled), 1, "no notification turn for the extension row");

  const adopted = must(row);
  assert.equal(engine.registry.get(adopted.taskId), adopted, "the parent registry adopted the row");
  assert.equal(adopted.orphan, true);
  assert.equal(adopted.status, "running", "the extension job goes on");
  assert.deepEqual(cancels, [], "the job was not cancelled");
  assert.equal(must(child).live, false);

  // The job settles through the registry it registered with; the adopting registry notifies.
  must(child).settle(adopted, { status: "completed", result: "pages" });
  assert.deepEqual(notifications, [
    `Background tasks settled:\n${engine.registry.listLine(adopted)} · adopted from a child session`,
  ]);
});

// specs/agent-tool.md#child-session: an extension row whose cohort's other-kind row waits on it holds.
test("an extension row whose cohort holds an unconsumed row of another kind keeps the attempt waiting", async () => {
  const engine = newEngine();
  let child: TaskRegistry | undefined;
  let row: ExtensionTaskRow | undefined;
  scriptChild(
    () => engine,
    (registry) => {
      child = registry;
      row = registerExtension(registry, "mixed");
      const script = registry.register({
        kind: "script",
        cohort: "mixed",
        label: "s",
        background: true,
      });
      registry.settle(script, { status: "completed", result: "ok" });
    },
  );

  let settledYet = false;
  const p = dispatch(engine).finally(() => {
    settledYet = true;
  });
  await firstTurnEnded(engine);
  assert.equal(settledYet, false, "the holding row keeps the attempt waiting");
  must(child).settle(must(row), { status: "completed", result: "pages" });
  const result = await within(p, 5000);
  assert.notEqual(result, "pending");
  const settled = result as Awaited<ReturnType<typeof dispatch>>;
  assert.equal(text(settled), "notified", "the notification turn belongs to the attempt");
  assert.equal(
    engine.registry.list().filter((r: TaskRow) => r.orphan).length,
    0,
    "nothing is adopted",
  );
});

// specs/agent-tool.md#child-session, specs/task-registry.md#registry-end: no live registry to adopt.
test("with no live registry to adopt them, the attempt's extension rows are cancelled", async () => {
  const engine = newEngine();
  const cancels: CancelCause[] = [];
  let row: ExtensionTaskRow | undefined;
  scriptChild(
    () => engine,
    (registry) => {
      row = registerExtension(registry, "ext-cohort", cancels);
      // The dispatching session ends while the child runs.
      engine.registry.end();
    },
  );

  const result = await within(dispatch(engine), 5000);
  assert.notEqual(result, "pending");
  assert.deepEqual(cancels, ["end"], "the extension job is cancelled by the registry end");
  assert.equal(must(row).status, "cancelled");
});

// specs/agent-tool.md#child-session: the attempt ends at the decision that no holding row is left,
// and its registry ends with it; a row settling right after that decision is the adopting
// registry's to notify, never the child session's.
test("a row that settles right after the attempt's end is notified in the parent, never in the child", async () => {
  const notifications: string[] = [];
  const engine = newEngine(notifications);
  let child: TaskRegistry | undefined;
  let row: ExtensionTaskRow | undefined;
  let script: TaskRow | undefined;
  const childNotices: string[] = [];
  let turn = 0;
  const step: FauxResponseStep = async (context): Promise<AssistantMessage> => {
    if (turn++ === 0) {
      child = childRegistry(engine);
      // The script row's unconsumed result makes the extension row of its cohort a holding row.
      row = registerExtension(child, "mixed");
      script = child.register({ kind: "script", cohort: "mixed", label: "s", background: true });
      child.settle(script, { status: "completed", result: "ok" });
    }
    const last = JSON.stringify(context.messages.at(-1));
    if (last.includes("Background tasks settled")) childNotices.push(last);
    return fauxAssistantMessage("idle");
  };
  faux.setResponses(Array.from({ length: 6 }, () => step));
  const p = dispatch(engine);
  await firstTurnEnded(engine);
  assert.equal(must(child).live, true, "the attempt waits for its holding row");
  // The waiting attempt's registry listener wakes it at this change, and the attempt decides in
  // the microtask that wake queues: consuming the script row leaves no holding row. The extension
  // row settles in the next microtask, after that decision.
  const settleAfterDecision = must(child).subscribe(() => {
    settleAfterDecision();
    queueMicrotask(() => must(child).settle(must(row), { status: "completed", result: "pages" }));
  });
  must(child).consume(must(script));
  const result = await p;
  assert.equal(text(result), "idle");
  assert.equal(must(row).status, "completed");
  assert.deepEqual(notifications, [
    `Background tasks settled:\n${engine.registry.listLine(must(row))} · adopted from a child session`,
  ]);
  assert.deepEqual(childNotices, [], "the child session gets no notification");
});

// specs/task-registry.md#cohorts: the adopted text comes before the browser-kill text.
test("an adopted row killed from the task browser carries both suffixes, adopted first", () => {
  const notifications: string[] = [];
  const root = new TaskRegistry(() => makeHost(notifications));
  const agent = root.register({ kind: "agent", cohort: "a", label: "agent", background: false });
  const child = new TaskRegistry(() => undefined);
  root.attach(agent, child);
  const row = registerExtension(child, "ext-cohort");
  child.end();
  root.cancel(row, true);
  assert.deepEqual(notifications, [
    `Background tasks settled:\n${root.listLine(row)} · adopted from a child session · killed by the user from the task browser`,
  ]);
});

// specs/agent-tool.md#child-session: the Task note and the final-message note.
test("session notes: the Task line with Task bound, then the final-message line", () => {
  const taskLine =
    "- A background task that a tool other than `Agent`, `Script` or `Bash` started can still be running when your session ends; its completion then goes to your caller. When you need its result, call `Task` `wait` with its task ID before your final message.";
  const finalLine =
    "- Your final message (after every background task your session waits for has settled) is the result returned to the caller: make it complete, and claim only what you verified.";
  const withTask = sessionNotes("/d", ["Task"]).split("\n");
  assert.deepEqual(withTask.slice(-2), [taskLine, finalLine]);
  const without = sessionNotes("/d", ["read"]).split("\n");
  assert.equal(without.includes(taskLine), false);
  assert.equal(without.at(-1), finalLine);
});
