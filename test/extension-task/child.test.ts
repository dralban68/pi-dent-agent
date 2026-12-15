import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { Remote, remoteModule, until } from "./support.ts";

/**
 * The extension task API on a child session's bus (specs/extension-task-api.md#buses): a child's
 * extensions register into the running attempt's task registry; an extension row that is not a
 * holding row does not keep the attempt from ending, and the attempt's end hands it to the
 * dispatching registry (specs/agent-tool.md#child-session); one job table serves the main session
 * and the child (specs/extension-task-api.md#joining, specs/extension-task-api.md#find). Real
 * child sessions run on a scripted faux provider and load an inline built-in extension,
 * `builtin:jobs`, whose jobs run in job workers driven over a Remote.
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
  /** The job's channel. */
  remote: Remote;
}

const register = (probe: Probe, extra: Result = {}): Result => ({
  action: "register",
  extension: "web-fetch",
  label: "reformat",
  ...(probe.key === undefined ? {} : { key: probe.key }),
  module: remoteModule,
  input: probe.remote.input({ stopOnAbort: true }),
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
  /** Wait for the worker check. */
  ready(): Promise<void>;
  dispatch(signal?: AbortSignal): Promise<ToolResult>;
}

/** Every world of the running test, whose main session ends after it, so no job outlives its test. */
const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.tasks.sessionEnded();
});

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
  const probe: Probe = { early: [], registered: [], late: [], remote: new Remote() };
  const mainStarted = new Set<string>();
  const tasks = new ExtensionTasks(
    {
      started: (toolCallId) => mainStarted.has(toolCallId),
      cohortFor: (toolCallId) => `main-cohort-of-${toolCallId}`,
      clear: () => {},
    },
    {
      report: (message) => {
        throw new Error(`unexpected report: ${message}`);
      },
    },
  );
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
    agentDir: () => join(sessionDir, "main.agents"),
    modelRegistry: () => undefined,
  });
  const w: World = {
    engine,
    tasks,
    mainBus,
    mainNotices,
    probe,
    mainStarted,
    ready: async () => {
      const ready = await (must(emit(mainBus, { action: "probe" })).ready as Promise<boolean>);
      assert.equal(ready, true);
    },
    dispatch: (signal) =>
      engine.dispatch({
        toolCallId: "call-1",
        params: { prompt: "P", task: "go", background: false },
        host,
        cohortId: "cohort-1",
        ...(signal === undefined ? {} : { signal }),
      }),
  };
  worlds.push(w);
  return w;
}

const agentRowIn = (registry: TaskRegistry): AgentTaskRow =>
  must(registry.list().find((row) => row instanceof AgentTaskRow));
const agentRow = (engine: DispatchEngine): AgentTaskRow => agentRowIn(engine.registry);
/** The task registry of the dispatch's running attempt. */
const childRegistry = (engine: DispatchEngine): TaskRegistry => must(agentRow(engine).children);
/**
 * The row of `taskId` that the main registry holds once the child's attempt has ended: an
 * attempt holding only extension rows that are not holding rows ends without waiting, and its
 * registry's end adopts them (specs/agent-tool.md#child-session).
 */
const adoptedRow = (engine: DispatchEngine, taskId: unknown): TaskRow => {
  const row = must(engine.registry.get(String(taskId)));
  assert.equal(row.orphan, true, "the row was adopted from the child's registry");
  return row;
};
const extensionRows = (registry: TaskRegistry): TaskRow[] =>
  registry.list().filter((row) => row.kind === "extension");
const text = (result: ToolResult) => {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
};

/** Starts a world whose worker check has succeeded. */
async function readyWorld(): Promise<World> {
  const w = world();
  await w.ready();
  return w;
}

const settle = (w: World, result = "reformatted"): void =>
  w.probe.remote.send({ do: "settle", value: { status: "completed", result } });

// specs/extension-task-api.md#buses, specs/extension-task-api.md#register and
// specs/agent-tool.md#child-session: a row that is not a holding row does not delay the attempt's
// end; the attempt's end adopts it, and its notification reaches the adopting session.
test("a child extension's register gets a row of the child tool call's cohort; the attempt ends without waiting and the main session takes the row", async () => {
  scriptChild();
  const w = await readyWorld();
  const result = await w.dispatch();
  assert.equal(text(result), "started", "no notification turn for the running extension row");
  const registered = must(w.probe.registered[0]);
  assert.deepEqual(Object.keys(registered).toSorted(), ["joined", "ok", "taskId"]);
  assert.equal(registered.ok, true);
  assert.equal(registered.joined, false);
  const row = must(extensionRows(w.engine.registry)[0]);
  assert.equal(row.taskId, registered.taskId);
  assert.equal(row.cohort, "call-job", "the row keeps the cohort of the child's tool call");
  assert.equal(row.orphan, true);
  assert.equal(row.status, "running", "the attempt's end cancels no job");
  await w.probe.remote.next("ran");
  settle(w);
  await until(() => row.status !== "running", "the adopted row's settlement");
  assert.equal(row.result, "reformatted");
  assert.ok(
    w.mainNotices.some((notice) => notice.includes(`${row.taskId} · completed`)),
    `the main session is notified: ${w.mainNotices.join(" | ")}`,
  );
  w.probe.remote.close();
});

// specs/extension-task-api.md#buses and specs/extension-task-api.md#register: the child's bus
// answers from its first factory on, and refuses a register while no attempt of the child runs.
test("a child with no running attempt answers register with no attempt of the session runs", async () => {
  faux.setResponses([() => fauxAssistantMessage("plain")]);
  const w = await readyWorld();
  const result = await w.dispatch();
  assert.equal(text(result), "plain");
  const refused = {
    ok: false,
    code: "registry-not-live",
    error: "task registry is not live: no attempt of the session runs",
    detail: "no attempt of the session runs",
  };
  // At the factory, then at the child's session start, both before its first attempt.
  const [probe, ...registers] = w.probe.early;
  assert.equal(must(probe).api, 2);
  assert.equal(must(probe).workers, true);
  assert.deepEqual(registers, [refused, refused]);
  assert.deepEqual(extensionRows(w.engine.registry), []);
  w.probe.remote.close();
});

// specs/extension-task-api.md#find and specs/agent-tool.md#child-session
test("an attempt that ends otherwise adopts the child's rows into the parent registry and the job goes on", async () => {
  scriptChild();
  const w = await readyWorld();
  w.probe.key = "page-1";
  const find = { action: "find", extension: "web-fetch", key: "page-1" };
  const controller = new AbortController();
  const pending = w.dispatch(controller.signal);
  await until(() => w.probe.registered.length > 0, "the child's register");
  const taskId = must(w.probe.registered[0]).taskId;
  assert.equal(must(emit(w.mainBus, { ...find })).taskId, undefined);
  assert.equal(must(emit(must(w.probe.bus), { ...find })).taskId, taskId);

  controller.abort();
  await pending;
  const adopted = must(extensionRows(w.engine.registry)[0]);
  assert.equal(adopted.taskId, taskId);
  assert.equal(adopted.orphan, true);
  assert.equal(adopted.status, "running");
  assert.equal(must(emit(w.mainBus, { ...find })).taskId, taskId);
  await w.probe.remote.next("ran");
  assert.equal(
    w.probe.remote.events.some((e) => e.event === "aborted"),
    false,
  );
  settle(w);
  await until(() => adopted.status !== "running", "the adopted row's settlement");
  assert.equal(adopted.result, "reformatted");
  await until(() => must(emit(w.mainBus, { ...find })).live === false, "the job's end");
  w.probe.remote.close();
});

// specs/extension-task-api.md#session-end: the main session's end cancels a job whose rows are a child's.
test("the main session's end cancels a job registered in a child", async () => {
  scriptChild();
  const w = await readyWorld();
  await w.dispatch();
  const row = adoptedRow(w.engine, must(w.probe.registered[0]).taskId);
  assert.equal(row.status, "running");
  await w.probe.remote.next("ran");
  await w.tasks.sessionEnded();
  const aborted = await w.probe.remote.next("aborted");
  assert.equal(aborted.message, "its task registry ended");
  assert.equal(aborted.code, "aborted");
  assert.equal(aborted.hasDetail, false);
  assert.equal(row.status, "cancelled");
  assert.equal(row.result, "stopped: its task registry ended");
  w.probe.remote.close();
});

// specs/extension-task-api.md#joining, specs/extension-task-api.md#find and specs/extension-task-api.md#buses
test("the main session and a child join one job by key, each with a row of its own", async () => {
  scriptChild();
  const w = await readyWorld();
  w.probe.key = "page-1";
  const main = must(emit(w.mainBus, register(w.probe)));
  assert.equal(main.ok, true);
  assert.equal(main.joined, false);
  const mainRow = must(w.engine.registry.get(String(main.taskId)));
  await w.probe.remote.next("ran");

  const pending = w.dispatch();
  await until(() => w.probe.registered.length > 0, "the child's register");
  const joined = must(w.probe.registered[0]);
  assert.equal(joined.ok, true);
  assert.equal(joined.joined, true);
  const childRow = must(extensionRows(childRegistry(w.engine))[0]);
  assert.equal(childRow.taskId, joined.taskId);
  assert.notEqual(childRow.taskId, mainRow.taskId);
  const find = { action: "find", extension: "web-fetch", key: "page-1" };
  assert.equal(must(emit(w.mainBus, { ...find })).taskId, main.taskId);
  assert.equal(must(emit(must(w.probe.bus), { ...find })).taskId, joined.taskId);

  settle(w);
  await pending;
  await until(() => childRow.status !== "running", "the rows' settlement");
  assert.equal(mainRow.status, "completed");
  assert.equal(childRow.result, "reformatted");
  assert.equal(w.probe.remote.events.filter((e) => e.event === "ran").length, 0, "one worker");
  w.probe.remote.close();
});

// specs/extension-task-api.md#register (first cause row) and specs/extension-task-api.md#session-end:
// once the main session has ended, a child whose attempt is still live registers nothing, so no job
// escapes the session-end cancel.
test("a child's register after the main session ended is refused while its attempt is still live", async () => {
  faux.setResponses([
    () =>
      fauxAssistantMessage([fauxToolCall("StartJob", {}, { id: "call-job" })], {
        stopReason: "toolUse",
      }),
    () =>
      fauxAssistantMessage([fauxToolCall("Missing", {}, { id: "call-2" })], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("done"),
  ]);
  const w = await readyWorld();
  const pending = w.dispatch();
  await until(() => w.probe.registered.length > 0, "the child's register");
  const child = childRegistry(w.engine);
  const refused = {
    ok: false,
    code: "registry-not-live",
    error: "task registry is not live: the session has ended",
    detail: "the session has ended",
  };
  // pi-dent's main session_shutdown ends the main registry before the API's handler runs.
  w.engine.registry.end();
  if (child.live) assert.deepEqual(emit(must(w.probe.bus), register(w.probe)), refused);
  const ended = w.tasks.sessionEnded();
  assert.deepEqual(emit(must(w.probe.bus), register(w.probe)), refused);
  await pending;
  await ended;
  assert.equal(extensionRows(child).length + extensionRows(w.engine.registry).length, 1);
  w.probe.remote.close();
});

// specs/extension-task-api.md#register: the child's own tool executions decide; a call ID only the
// main session started names none of the child's.
test("a child's register naming a tool call the child never started gets the warning and a fresh cohort", async () => {
  scriptChild();
  const w = await readyWorld();
  w.mainStarted.add("main-call");
  w.probe.toolCallId = "main-call";
  await w.dispatch();
  const registered = must(w.probe.registered[0]);
  assert.equal(registered.ok, true);
  assert.equal(registered.warning, "toolCallId names no tool execution of the session");
  // Adoption keeps the cohort the row was registered with.
  const row = adoptedRow(w.engine, registered.taskId);
  assert.notEqual(row.cohort, "call-job", "not the cohort of the child's own call");
  assert.notEqual(row.cohort, "main-cohort-of-main-call", "not the main session's cohort");
  assert.notEqual(row.cohort, "cohort-1", "not the dispatch's cohort");
  w.probe.remote.close();
});

// specs/extension-task-api.md#register and specs/task-registry.md#nesting: once the child's attempt
// has ended, its task registry is no longer live.
test("a child whose attempt has ended answers register with no attempt of the session runs", async () => {
  faux.setResponses([() => fauxAssistantMessage("plain")]);
  const w = await readyWorld();
  const result = await w.dispatch();
  assert.equal(text(result), "plain");
  // From the child extension's session_shutdown, which runs after its last attempt ended.
  assert.deepEqual(w.probe.late, [
    {
      ok: false,
      code: "registry-not-live",
      error: "task registry is not live: no attempt of the session runs",
      detail: "no attempt of the session runs",
    },
  ]);
  w.probe.remote.close();
});

// specs/extension-task-api.md#settlement: a child's row spills its long result into the child's
// own agent directory, whichever registry holds the row by then.
test("a child's row spills a long result into the child session's agent directory", async () => {
  scriptChild();
  const w = await readyWorld();
  await w.dispatch();
  // The row settles after its adoption into the main registry, whose session's agent directory
  // is another.
  const row = adoptedRow(w.engine, must(w.probe.registered[0]).taskId);
  const childSession = must(agentRow(w.engine).sessionPath);
  await w.probe.remote.next("ran");
  const long = "z".repeat(8001);
  settle(w, long);
  await until(() => row.status !== "running", "the row's settlement");
  const expected = join(childSession.replace(/\.jsonl$/, ".agents"), `${row.taskId}.result.md`);
  assert.equal(row.resultPath, expected);
  assert.ok(existsSync(expected));
  assert.equal(readFileSync(expected, "utf8"), long);
  w.probe.remote.close();
});

// specs/extension-task-api.md#buses: the job table serves the bus of every child session at any
// depth; a grandchild's row goes into its own attempt's registry and joins the main session's job.
test("a grandchild's extension registers into its attempt's registry and joins the main session's job", async () => {
  let innerTurn = 0;
  let outerTurn = 0;
  faux.setResponses(
    Array.from({ length: 8 }, () => (context) => {
      if (JSON.stringify(context.messages[0]).includes("INNER-PROMPT")) {
        if (innerTurn++ === 0) {
          return fauxAssistantMessage([fauxToolCall("StartJob", {}, { id: "call-job" })], {
            stopReason: "toolUse",
          });
        }
        return fauxAssistantMessage("inner started");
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
  const w = await readyWorld();
  w.probe.key = "page-1";
  const main = must(emit(w.mainBus, register(w.probe)));
  await w.probe.remote.next("ran");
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
  assert.equal(must(emit(must(w.probe.bus), { ...find })).taskId, joined.taskId);
  assert.equal(must(emit(w.mainBus, { ...find })).taskId, main.taskId);

  const result = await pending;
  assert.equal(text(result), "outer done", "no attempt waits for the extension row");
  settle(w);
  await until(() => row.status !== "running", "the grandchild row's settlement");
  assert.equal(row.result, "reformatted");
  w.probe.remote.close();
});
