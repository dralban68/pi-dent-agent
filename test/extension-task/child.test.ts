import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  defineTool,
  type EventBus,
  type InlineExtension,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { DispatchEngine, type BootSnapshot, type ToolResult } from "../../lib/engine.ts";
import { EXTENSION_TASK_CHANNEL, ExtensionTasks } from "../../lib/extension/channel.ts";
import type { HostSession } from "../../lib/host.ts";
import { AgentTaskRow, type TaskRegistry } from "../../lib/registry.ts";
import type { TaskRow } from "../../lib/task-row.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { must } from "../support/must.ts";
import { manualRun, type ManualRun } from "./support.ts";

/**
 * The extension task API on a child session's bus (specs/extension-task-api.md#buses): a child's
 * extensions register into the running attempt's task registry, the attempt waits for their rows
 * (specs/extension-task-api.md#controller), an attempt that ends otherwise hands them to the
 * dispatching registry, and one job table serves the main session and the child
 * (specs/extension-task-api.md#joining, specs/extension-task-api.md#find). Real child sessions
 * run on a scripted faux provider and load an inline built-in extension, `builtin:jobs`.
 */

const root = mkdtempSync(join(tmpdir(), "pi-dent-extension-child-"));
after(() => rmSync(root, { recursive: true, force: true }));
const agentDir = join(root, "pi-agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
process.env.PI_CODING_AGENT_DIR = agentDir;

const faux = registerFauxProvider({ models: [{ id: "m" }], tokensPerSecond: 1000 });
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
const model = faux.getModel();

const boot = {
  cwd: root,
  config: {
    merged: {},
    layers: {},
    projectRoot: root,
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

type Result = Record<string, unknown>;

function emit(bus: EventBus, request: Result): Result | undefined {
  bus.emit(EXTENSION_TASK_CHANNEL, request);
  return request.result as Result | undefined;
}

/** What the child's `jobs` extension saw, and what its `StartJob` tool registers. */
interface Probe {
  /** The child's event bus, as the extension got it. */
  bus?: EventBus;
  /** Answers on the child's bus while the extension's factory ran, and at its session start. */
  early: Array<Result | undefined>;
  /** The `register` results of `StartJob` calls. */
  registered: Result[];
  /** Answers on the child's bus at its session shutdown, after its last attempt ended. */
  late: Array<Result | undefined>;
  key?: string;
  /** The `toolCallId` `StartJob` registers with instead of its own. */
  toolCallId?: string;
  run: ManualRun;
}

const register = (probe: Probe, extra: Result = {}): Result => ({
  action: "register",
  extension: "web-fetch",
  label: "reformat",
  ...(probe.key === undefined ? {} : { key: probe.key }),
  run: probe.run.run,
  ...extra,
});

/** A built-in extension for the `builtin:jobs` source: `StartJob` registers an extension task. */
function jobsExtension(probe: Probe): InlineExtension {
  return {
    name: "jobs",
    builtin: true,
    replaceable: true,
    factory: (pi) => {
      probe.bus = pi.events;
      probe.early.push(emit(pi.events, { action: "probe" }), emit(pi.events, register(probe)));
      pi.on("session_start", () => {
        probe.early.push(emit(pi.events, register(probe)));
      });
      pi.on("session_shutdown", () => {
        probe.late.push(emit(pi.events, register(probe)));
      });
      pi.registerTool(
        defineTool({
          name: "StartJob",
          label: "StartJob",
          description: "starts an extension task",
          parameters: Type.Object({}),
          async execute(toolCallId) {
            const result = must(
              emit(pi.events, register(probe, { toolCallId: probe.toolCallId ?? toolCallId })),
            );
            probe.registered.push(result);
            return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
          },
        }),
      );
    },
  };
}

/** The child calls `StartJob` as `call-job`, ends its turn, and answers the completion notification. */
function scriptChild(): void {
  faux.setResponses([
    () =>
      fauxAssistantMessage([fauxToolCall("StartJob", {}, { id: "call-job" })], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("started"),
    (context) =>
      fauxAssistantMessage(
        JSON.stringify(context.messages.at(-1)).includes("Background tasks settled")
          ? "notified"
          : "no notification",
      ),
  ]);
}

interface World {
  engine: DispatchEngine;
  tasks: ExtensionTasks;
  /** The main session's bus. */
  mainBus: EventBus;
  /** Messages the main session's host took. */
  mainNotices: string[];
  probe: Probe;
  /** Tool executions the main session has started. */
  mainStarted: Set<string>;
  /** The main session's model registry, as its extension context reads it. */
  modelRegistry: object;
  dispatch(signal?: AbortSignal): Promise<ToolResult>;
}

function world(): World {
  const mainNotices: string[] = [];
  const sessionDir = mkdtempSync(join(root, "session-"));
  const host: HostSession = {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => join(sessionDir, "main.jsonl"),
    sessionDir: () => sessionDir,
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent", "StartJob"],
    allTools: () => [{ name: "StartJob", sourceInfo: { path: "builtin:jobs" } }],
    inventory: () => [model],
    configuredModels: () => [model],
    contextWindow: () => 100000,
    compaction: () => undefined,
    notify: (message) => mainNotices.push(message),
    warn: () => {},
  };
  const probe: Probe = { early: [], registered: [], late: [], run: manualRun() };
  const mainStarted = new Set<string>();
  const modelRegistry = { name: "main model registry" };
  const tasks = new ExtensionTasks({
    started: (toolCallId) => mainStarted.has(toolCallId),
    cohortFor: (toolCallId) => `main-cohort-of-${toolCallId}`,
    clear: () => {},
  });
  const mainBus = createEventBus();
  tasks.subscribe(mainBus, (message) => {
    throw new Error(`unexpected report: ${message}`);
  });
  const engine = new DispatchEngine(
    boot,
    () => host,
    undefined,
    undefined,
    undefined,
    engineDeps({ builtinExtensions: [jobsExtension(probe)], extensionTasks: tasks }),
  );
  tasks.sessionStarted({
    registry: () => engine.registry,
    cwd: () => root,
    modelRegistry: () => modelRegistry,
  });
  return {
    engine,
    tasks,
    mainBus,
    mainNotices,
    probe,
    mainStarted,
    modelRegistry,
    dispatch: (signal) =>
      engine.dispatch({
        toolCallId: "call-1",
        params: { prompt: "P", task: "go", background: false },
        host,
        cohortId: "cohort-1",
        ...(signal === undefined ? {} : { signal }),
      }),
  };
}

/** Resolves once `check` holds; fails naming `what` after five seconds. */
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never reached ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const agentRowIn = (registry: TaskRegistry): AgentTaskRow =>
  must(registry.list().find((row) => row instanceof AgentTaskRow));
const agentRow = (engine: DispatchEngine): AgentTaskRow => agentRowIn(engine.registry);
/** The task registry of the dispatch's running attempt. */
const childRegistry = (engine: DispatchEngine): TaskRegistry => must(agentRow(engine).children);
const extensionRows = (registry: TaskRegistry): TaskRow[] =>
  registry.list().filter((row) => row.kind === "extension");
/** Whether `turns` model turns of the child have ended, as the dispatch's row counts them (specs/agent-tool.md#usage). */
const childTurnsEnded = (engine: DispatchEngine, turns: number) => () =>
  (agentRow(engine).usage?.turns ?? 0) >= turns;
const text = (result: ToolResult) => {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
};

// specs/extension-task-api.md#buses, specs/extension-task-api.md#register, specs/extension-task-api.md#controller
test("a child extension's register gets a row of the child tool call's cohort in the attempt's registry, and the attempt waits for it", async () => {
  scriptChild();
  const w = world();
  let done = false;
  const pending = w.dispatch().finally(() => {
    done = true;
  });
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const registered = must(w.probe.registered[0]);
  assert.deepEqual(Object.keys(registered).toSorted(), ["joined", "ok", "taskId"]);
  assert.equal(registered.ok, true);
  assert.equal(registered.joined, false);
  const child = childRegistry(w.engine);
  const row = must(extensionRows(child)[0]);
  assert.equal(row.taskId, registered.taskId);
  assert.equal(row.cohort, "call-job", "the row joins the cohort of the child's tool call");
  assert.equal(row.status, "running");
  assert.equal(extensionRows(w.engine.registry).length, 0, "the main registry holds no row");
  assert.equal(done, false, "the attempt waits while the job runs");

  w.probe.run.settle({ status: "completed", result: "reformatted" });
  const result = await pending;
  assert.equal(result.isError, undefined, text(result));
  assert.equal(text(result), "notified", "the completion notification gave the attempt a turn");
  assert.equal(row.status, "completed");
  assert.equal(row.result, "reformatted");
  assert.equal(w.probe.run.controllers.length, 1);
});

// specs/extension-task-api.md#buses and specs/extension-task-api.md#register: the child's bus
// answers from its first factory on, and refuses a register while no attempt of the child runs.
test("a child with no running attempt answers register with no attempt of the session runs", async () => {
  faux.setResponses([() => fauxAssistantMessage("plain")]);
  const w = world();
  const result = await w.dispatch();
  assert.equal(text(result), "plain");
  const refused = { ok: false, error: "task registry is not live: no attempt of the session runs" };
  // At the factory, then at the child's session start, both before its first attempt.
  assert.deepEqual(w.probe.early, [{ ok: true, api: 1 }, refused, refused]);
  assert.equal(w.probe.run.controllers.length, 0, "no refused request is run");
  assert.deepEqual(extensionRows(w.engine.registry), []);
});

// specs/extension-task-api.md#controller, specs/extension-task-api.md#session-end and
// specs/extension-task-api.md#find
test("an attempt that ends otherwise adopts the child's rows into the parent registry and the job goes on", async () => {
  scriptChild();
  const w = world();
  w.probe.key = "page-1";
  const find = { action: "find", extension: "web-fetch", key: "page-1" };
  const controller = new AbortController();
  const pending = w.dispatch(controller.signal);
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const taskId = must(w.probe.registered[0]).taskId;
  assert.deepEqual(emit(w.mainBus, { ...find }), { ok: true, live: true });
  assert.deepEqual(emit(must(w.probe.bus), { ...find }), { ok: true, live: true, taskId });

  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  const adopted = must(extensionRows(w.engine.registry)[0]);
  assert.equal(adopted.taskId, taskId);
  assert.equal(adopted.orphan, true);
  assert.equal(adopted.status, "running");
  const signal = must(w.probe.run.controllers[0]).signal;
  assert.equal(signal.aborted, false, "the attempt's end cancels no job");
  assert.deepEqual(emit(w.mainBus, { ...find }), { ok: true, live: true, taskId });

  w.probe.run.settle({ status: "completed", result: "reformatted" });
  await until(() => adopted.status !== "running", "the adopted row's settlement");
  assert.equal(adopted.status, "completed");
  assert.equal(adopted.result, "reformatted");
  assert.ok(
    w.mainNotices.some((notice) => notice.includes(`${taskId} · completed`)),
    `the main session is notified: ${w.mainNotices.join(" | ")}`,
  );
  assert.deepEqual(emit(w.mainBus, { ...find }), { ok: true, live: false });
});

// specs/extension-task-api.md#session-end: the main session's end cancels a job whose rows are a child's.
test("the main session's end cancels a job registered in a child", async () => {
  scriptChild();
  const w = world();
  const pending = w.dispatch();
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const row = must(extensionRows(childRegistry(w.engine))[0]);
  const ended = w.tasks.sessionEnded();
  const signal = must(w.probe.run.controllers[0]).signal;
  assert.equal(signal.aborted, true);
  assert.equal((signal.reason as Error).message, "its task registry ended");
  w.probe.run.settle({ status: "cancelled", result: "stopped" });
  await ended;
  const result = await pending;
  assert.equal(text(result), "notified");
  assert.equal(row.status, "cancelled");
  assert.equal(row.result, "stopped");
});

// specs/extension-task-api.md#joining, specs/extension-task-api.md#find and specs/extension-task-api.md#buses
test("the main session and a child join one job by key, each with a row of its own", async () => {
  scriptChild();
  const w = world();
  w.probe.key = "page-1";
  const main = must(emit(w.mainBus, register(w.probe)));
  assert.equal(main.ok, true);
  assert.equal(main.joined, false);
  const mainRow = must(w.engine.registry.get(String(main.taskId)));

  let done = false;
  const pending = w.dispatch().finally(() => {
    done = true;
  });
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const joined = must(w.probe.registered[0]);
  assert.equal(joined.ok, true);
  assert.equal(joined.joined, true);
  const childRow = must(extensionRows(childRegistry(w.engine))[0]);
  assert.equal(childRow.taskId, joined.taskId);
  assert.notEqual(childRow.taskId, mainRow.taskId);
  const find = { action: "find", extension: "web-fetch", key: "page-1" };
  assert.deepEqual(emit(w.mainBus, { ...find }), { ok: true, live: true, taskId: main.taskId });
  assert.deepEqual(emit(must(w.probe.bus), { ...find }), {
    ok: true,
    live: true,
    taskId: joined.taskId,
  });
  assert.equal(done, false, "the child's attempt waits for its row of the main session's job");

  w.probe.run.settle({ status: "completed", result: "reformatted" });
  const result = await pending;
  assert.equal(text(result), "notified");
  assert.equal(w.probe.run.controllers.length, 1, "the joined job runs once");
  assert.equal(mainRow.status, "completed");
  assert.equal(childRow.status, "completed");
  assert.equal(childRow.result, "reformatted");
});

// specs/extension-task-api.md#register (first cause row) and specs/extension-task-api.md#session-end:
// once the main session has ended, a child whose attempt is still live registers nothing, so no job
// escapes the session-end cancel.
test("a child's register after the main session ended is refused while its attempt is still live", async () => {
  scriptChild();
  const w = world();
  const pending = w.dispatch();
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const child = childRegistry(w.engine);
  const refused = { ok: false, error: "task registry is not live: the session has ended" };
  // pi-dent's main session_shutdown ends the main registry before the API's handler runs.
  w.engine.registry.end();
  assert.equal(child.live, true, "the child's attempt has not ended yet");
  assert.deepEqual(emit(must(w.probe.bus), register(w.probe)), refused);
  const ended = w.tasks.sessionEnded();
  assert.equal(child.live, true);
  assert.deepEqual(emit(must(w.probe.bus), register(w.probe)), refused);
  // The main registry's end cancelled the dispatch, which ends without waiting for the job.
  await pending;
  w.probe.run.settle({ status: "cancelled", result: "stopped" });
  await ended;
  assert.equal(w.probe.run.controllers.length, 1, "only the job registered before the end runs");
  assert.deepEqual(extensionRows(child).length, 1);
});

// specs/extension-task-api.md#controller
test("a child job's controller carries the main session's model registry", async () => {
  scriptChild();
  const w = world();
  const pending = w.dispatch();
  await until(() => w.probe.run.controllers.length > 0, "the job's run");
  assert.equal(must(w.probe.run.controllers[0]).modelRegistry, w.modelRegistry);
  w.probe.run.settle({ status: "completed", result: "done" });
  await pending;
});

// specs/extension-task-api.md#register: the child's own tool executions decide; a call ID only the
// main session started names none of the child's.
test("a child's register naming a tool call the child never started gets the warning and a fresh cohort", async () => {
  scriptChild();
  const w = world();
  w.mainStarted.add("main-call");
  w.probe.toolCallId = "main-call";
  const pending = w.dispatch();
  await until(childTurnsEnded(w.engine, 2), "the child's stop turn");
  const registered = must(w.probe.registered[0]);
  assert.equal(registered.ok, true);
  assert.equal(registered.warning, "toolCallId names no tool execution of the session");
  const row = must(extensionRows(childRegistry(w.engine))[0]);
  assert.equal(row.taskId, registered.taskId);
  assert.notEqual(row.cohort, "call-job", "not the cohort of the child's own call");
  assert.notEqual(row.cohort, "main-cohort-of-main-call", "not the main session's cohort");
  w.probe.run.settle({ status: "completed", result: "done" });
  await pending;
});

// specs/extension-task-api.md#register and specs/task-registry.md#nesting: once the child's attempt
// has ended, its task registry is no longer live.
test("a child whose attempt has ended answers register with no attempt of the session runs", async () => {
  faux.setResponses([() => fauxAssistantMessage("plain")]);
  const w = world();
  const result = await w.dispatch();
  assert.equal(text(result), "plain");
  // From the child extension's session_shutdown, which runs after its last attempt ended.
  assert.deepEqual(w.probe.late, [
    { ok: false, error: "task registry is not live: no attempt of the session runs" },
  ]);
  assert.equal(w.probe.run.controllers.length, 0);
});

// specs/extension-task-api.md#buses: the job table serves the bus of every child session at any
// depth; a grandchild's row goes into its own attempt's registry and joins the main session's job.
test("a grandchild's extension registers into its attempt's registry and joins the main session's job", async () => {
  let outerTurn = 0;
  let innerTurn = 0;
  faux.setResponses(
    Array.from({ length: 8 }, () => (context) => {
      const notified = JSON.stringify(context.messages.at(-1)).includes("Background tasks settled");
      if (JSON.stringify(context.messages[0]).includes("INNER-PROMPT")) {
        if (innerTurn++ === 0) {
          return fauxAssistantMessage([fauxToolCall("StartJob", {}, { id: "call-job" })], {
            stopReason: "toolUse",
          });
        }
        return fauxAssistantMessage(notified ? "inner notified" : "inner started");
      }
      if (outerTurn++ === 0) {
        return fauxAssistantMessage(
          [fauxToolCall("Agent", { prompt: "INNER-PROMPT", task: "job", background: false })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("outer done");
    }),
  );
  const w = world();
  w.probe.key = "page-1";
  const main = must(emit(w.mainBus, register(w.probe)));
  const pending = w.dispatch();
  await until(() => w.probe.registered.length > 0, "the grandchild's register");
  const joined = must(w.probe.registered[0]);
  assert.equal(joined.ok, true);
  assert.equal(joined.joined, true);
  const grandchild = must(agentRowIn(childRegistry(w.engine)).children);
  const row = must(extensionRows(grandchild)[0]);
  assert.equal(row.taskId, joined.taskId);
  assert.equal(row.cohort, "call-job");
  assert.equal(extensionRows(childRegistry(w.engine)).length, 0, "the child holds no row");
  const find = { action: "find", extension: "web-fetch", key: "page-1" };
  assert.deepEqual(emit(must(w.probe.bus), { ...find }), {
    ok: true,
    live: true,
    taskId: joined.taskId,
  });
  assert.deepEqual(emit(w.mainBus, { ...find }), { ok: true, live: true, taskId: main.taskId });

  w.probe.run.settle({ status: "completed", result: "reformatted" });
  const result = await pending;
  assert.equal(text(result), "outer done");
  assert.equal(w.probe.run.controllers.length, 1, "the joined job runs once");
  assert.equal(row.status, "completed");
  assert.equal(innerTurn, 3, "the grandchild's attempt took the completion notification's turn");
});
