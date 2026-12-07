import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionToolContext,
  ModelRuntime,
  createEventBus,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  CHILD_TOOLS_EVENT,
  DispatchEngine,
  type BootSnapshot,
  type ChildToolsEventPayload,
  type ToolResult,
} from "../../lib/engine.ts";
import { engineDeps } from "../support/engine-deps.ts";
import type { HostSession, HostToolInfo } from "../../lib/host.ts";
import { must } from "../support/must.ts";

/**
 * The mutable `pi-dent:child-tools:v1` payload a listener on the root session fills with tool
 * definitions a child then binds (specs/agent-tool.md#child-tools-event), and the `PluginUI`
 * exception it makes to the unbindable names (specs/agent-tool.md#tools).
 *
 * Real child sessions run on a scripted faux provider, over the SDK's own event bus, so a
 * listener's throw is caught where pi catches it: in the bus, which reports it to the throwing
 * extension, never to pi-dent.
 */

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const home = mkdtempSync(join(tmpdir(), "pi-dent-child-tools-"));
roots.push(home);
const agentDir = join(home, "pi-agent");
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

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-child-tools-root-"));
  roots.push(root);
  return root;
}

function boot(): BootSnapshot {
  return {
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
  };
}

interface HostOptions {
  allTools?: readonly HostToolInfo[] | undefined;
  activeTools?: readonly string[] | undefined;
  warn?: ((message: string) => void) | undefined;
}

function makeHost(root: string, sessionFile: string, options: HostOptions = {}): HostSession {
  return {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => sessionFile,
    sessionDir: () => root,
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => [...(options.activeTools ?? ["Agent"])],
    allTools: () => options.allTools ?? [],
    inventory: () => [model],
    configuredModels: () => [model],
    contextWindow: () => 100000,
    compaction: () => undefined,
    notify: () => {},
    warn: options.warn ?? (() => {}),
  };
}

type Bus = Pick<ExtensionAPI["events"], "emit">;
type Listener = (payload: ChildToolsEventPayload) => void;

/**
 * The root session's bus, built by the SDK itself so its handlers are wrapped exactly as pi
 * wraps them: a listener that throws is caught inside the bus.
 */
function busWith(listeners: readonly Listener[]): Bus {
  const bus = createEventBus();
  for (const listener of listeners) {
    bus.on(CHILD_TOOLS_EVENT, (data) => listener(data as ChildToolsEventPayload));
  }
  return bus;
}

/** A bus that records every `pi-dent:child-tools:v1` payload it is handed. */
function recordingBus(payloads: ChildToolsEventPayload[]): Bus {
  return busWith([(payload) => payloads.push(payload)]);
}

/** A bus whose emission throws, as an engine's stale extension instance makes it. */
function throwingBus(message: string): Bus {
  return {
    emit() {
      throw new Error(message);
    },
  };
}

/** One call of a supplied tool, as its `execute` saw it (specs/agent-tool.md#child-tools-event). */
interface SuppliedCall {
  cwd: string;
  sessionFile: string | undefined;
  nested?: { isError: boolean; text: string } | undefined;
}

/** A definition a listener supplies: it records the context it runs with. */
function suppliedTool(
  name: string,
  record: (call: SuppliedCall) => void,
  options: { nested?: string } = {},
) {
  return defineTool({
    name,
    label: name,
    description: `${name} supplied by a listener`,
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx: ExtensionToolContext) {
      const call: SuppliedCall = {
        cwd: ctx.cwd,
        sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
      };
      if (options.nested !== undefined) {
        const outcome = await ctx.executeTool(options.nested, {});
        call.nested = {
          isError: outcome.isError,
          text: (outcome.result.content ?? [])
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(" "),
        };
      }
      record(call);
      return { content: [{ type: "text" as const, text: `${name} ran` }], details: {} };
    },
  });
}

/** One engine, dispatching through it so a test can keep its registry across calls. */
function engineWith(bus: Bus | undefined): DispatchEngine {
  return new DispatchEngine(boot(), () => undefined, undefined, undefined, bus, engineDeps());
}

async function dispatchThrough(
  engine: DispatchEngine,
  root: string,
  options: HostOptions,
  params: {
    prompt: string;
    task: string;
    background?: boolean;
    resume?: string;
  } = { prompt: "P", task: "go", background: false },
): Promise<ToolResult> {
  const mainDir = join(root, "main");
  mkdirSync(mainDir, { recursive: true });
  return engine.dispatch({
    toolCallId: "call-1",
    params,
    host: makeHost(root, join(mainDir, "main.jsonl"), options),
    cohortId: "cohort-1",
  });
}

async function dispatchWith(
  root: string,
  options: HostOptions,
  bus: Bus | undefined,
): Promise<ToolResult> {
  return dispatchThrough(engineWith(bus), root, options);
}

function textOf(result: ToolResult): string {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
}

interface DetailsLike {
  taskId?: string | undefined;
  results?: { sessionPath?: string | undefined }[] | undefined;
}
function detailsOf(result: ToolResult): DetailsLike {
  return result.details as DetailsLike;
}

/** The child session file the attempt opened. */
function sessionPathOf(result: ToolResult): string {
  return must(must(detailsOf(result).results)[0]?.sessionPath);
}

/** The `message` entries of the child session file the attempt opened. */
function childMessages(result: ToolResult): readonly unknown[] {
  const sessionPath = sessionPathOf(result);
  return readFileSync(sessionPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { type?: string; message?: unknown })
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The tool results a child session recorded, as `[toolName, isError]` pairs. */
function toolResults(result: ToolResult): [string, boolean][] {
  const rows: [string, boolean][] = [];
  for (const message of childMessages(result)) {
    if (!isRecord(message) || message.role !== "toolResult") continue;
    const { toolName, isError } = message;
    if (typeof toolName !== "string" || typeof isError !== "boolean") continue;
    rows.push([toolName, isError]);
  }
  return rows;
}

/** The text of the last tool result named `toolName` in the child session. */
function toolResultText(result: ToolResult, toolName: string): string {
  let text = "";
  for (const message of childMessages(result)) {
    if (!isRecord(message) || message.role !== "toolResult" || message.toolName !== toolName) {
      continue;
    }
    const content = message.content;
    if (!Array.isArray(content)) continue;
    text = content
      .map((part: unknown) =>
        isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "",
      )
      .join("");
  }
  return text;
}

/** One probe call, then the final answer. */
function probeThenAnswer(toolName: string): void {
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall(toolName, {})], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
}

/**
 * A file extension registering each of `tools`, appending its name to `marker` when it runs: in the
 * factory (`"load"`), in the session-start handler (`"session-start"`), or in that handler only
 * where the host's mode is `rpc` (`"rpc"`) — the shape of a client application's UI tools, which
 * the client registers in its own session and a child session, never an RPC client, does not.
 */
function registeringExtension(
  marker: string,
  tools: readonly string[],
  when: "load" | "session-start" | "rpc",
): string {
  const registrations = tools
    .map(
      (name) => `    pi.registerTool({
      name: ${JSON.stringify(name)},
      label: ${JSON.stringify(name)},
      description: ${JSON.stringify(`${name} probe`)},
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}\n`)});
        return { content: [{ type: "text", text: ${JSON.stringify(`${name} ran`)} }], details: {} };
      },
    });`,
    )
    .join("\n");
  const body =
    when === "load"
      ? registrations
      : when === "session-start"
        ? `  pi.on("session_start", () => {\n${registrations}\n  });`
        : `  pi.on("session_start", (event, ctx) => {\n    if (ctx.mode !== "rpc") return;\n${registrations}\n  });`;
  return `import { appendFileSync } from "node:fs";
export default function (pi) {\n${body}\n}\n`;
}

// specs/agent-tool.md#child-tools-event: every entry of `payload.tools` that is a usable definition
// is appended to the child's in-process tools in payload order, and its `execute` runs with the
// child session's own context.
test("a supplied tool binds and runs with the child's own context", async () => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(suppliedTool("Supplied", (call) => calls.push(call)));
    },
  ]);
  probeThenAnswer("Supplied");
  const result = await dispatchWith(root, { activeTools: ["Agent", "Supplied"] }, bus);
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "done");
  assert.deepEqual(toolResults(result), [["Supplied", false]]);
  assert.equal(calls.length, 1, "the supplied definition's execute ran");
  assert.equal(calls[0]?.cwd, root, "the child's working directory");
  assert.equal(
    calls[0]?.sessionFile,
    sessionPathOf(result),
    "the child session's context, not the parent's",
  );
});

// specs/agent-tool.md#child-tools-event: a supplied tool whose name the tool cap does not carry is
// not bound, and no warning names it.
test("a supplied tool outside the parent's tool cap is not bound and is not warned about", async () => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        suppliedTool("Probe", (call) => calls.push(call), { nested: "Outside" }),
        suppliedTool("Outside", (call) => calls.push(call)),
      );
    },
  ]);
  probeThenAnswer("Probe");
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Probe"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Probe", false]], "the cap's supplied tool is bound");
  assert.equal(
    must(calls[0]).nested?.isError,
    true,
    "the supplied tool outside the cap is unbound",
  );
  assert.deepEqual(
    reported.filter((message) => message.includes("Outside")),
    [],
    "a supplied tool outside the tool cap is not reported",
  );
});

// specs/agent-tool.md#child-tools-event: a supplied name that is one of pi-dent's in-process child
// tools of the dispatch is reported and skipped.
test("a supplied name that is a pi-dent child tool is reported and skipped", async () => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        suppliedTool("Task", (call) => calls.push(call)),
        suppliedTool("Supplied", (call) => calls.push(call)),
      );
    },
  ]);
  probeThenAnswer("Supplied");
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Task", "Supplied"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Supplied", false]]);
  assert.equal(calls.length, 1, "the supplied Task never ran, the child's own Task stands");
  assert.deepEqual(
    reported.filter((message) => message.includes("Task")),
    [
      "pi-dent: tool Task supplied by the child-tools listener is a pi-dent child tool: it was skipped",
    ],
  );
});

// specs/agent-tool.md#child-tools-event: a supplied name that is a pi built-in tool's is reported
// and skipped, so the child keeps the built-in tool the SDK would otherwise set a custom tool over.
test("a supplied name that is a pi built-in tool is reported and the built-in stands", async () => {
  const root = newRoot();
  const note = join(root, "note.txt");
  writeFileSync(note, "the built-in read ran\n");
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        suppliedTool("read", (call) => calls.push(call)),
        suppliedTool("Supplied", (call) => calls.push(call)),
      );
    },
  ]);
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read", { path: note })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "read", "Supplied"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["read", false]]);
  assert.match(toolResultText(result, "read"), /the built-in read ran/);
  assert.deepEqual(calls, [], "the supplied read never ran");
  assert.deepEqual(
    reported.filter((message) => message.includes("read")),
    [
      "pi-dent: tool read supplied by the child-tools listener is a pi built-in tool: it was skipped",
    ],
  );
});

// specs/agent-tool.md#child-tools-event: a supplied name that is an inherited tool name is the
// supplied definition's when the child's own instance of the source registers no tool of that name
// — a client's UI tools, registered only where its host is present — so it is bound, runs, and
// draws no warning.
test("a supplied tool takes an inherited name its child source does not register", async () => {
  const root = newRoot();
  const marker = join(root, "ran.log");
  const source = join(root, "alpha.mjs");
  writeFileSync(source, registeringExtension(marker, ["PluginUI", "Page"], "rpc"));
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        suppliedTool("PluginUI", (call) => calls.push(call)),
        suppliedTool("Page", (call) => calls.push(call)),
      );
    },
  ]);
  faux.setResponses([
    () =>
      fauxAssistantMessage([fauxToolCall("PluginUI", {}), fauxToolCall("Page", {})], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("done"),
  ]);
  const result = await dispatchWith(
    root,
    {
      allTools: [
        { name: "PluginUI", sourceInfo: { path: source } },
        { name: "Page", sourceInfo: { path: source } },
      ],
      activeTools: ["Agent", "PluginUI", "Page"],
      warn: (message) => reported.push(message),
    },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [
    ["PluginUI", false],
    ["Page", false],
  ]);
  assert.deepEqual(
    calls.map((call) => call.cwd),
    [root, root],
    "both supplied definitions ran",
  );
  assert.deepEqual(reported, [], `expected no warning, got: ${reported.join(" | ")}`);
  assert.equal(existsSync(marker), false, "the child's instance registered neither tool");
});

// specs/agent-tool.md#child-tools-event: a supplied name that the child's own loaded extensions
// registered while loading is the child's tool: the supplied entry is reported and skipped.
test("a supplied name the child registered while loading is reported and skipped", async () => {
  const root = newRoot();
  const marker = join(root, "ran.log");
  const source = join(root, "probe.mjs");
  writeFileSync(source, registeringExtension(marker, ["Probe"], "load"));
  const suppliedCalls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(suppliedTool("Probe", (call) => suppliedCalls.push(call)));
    },
  ]);
  probeThenAnswer("Probe");
  const result = await dispatchWith(
    root,
    {
      allTools: [{ name: "Probe", sourceInfo: { path: source } }],
      activeTools: ["Agent", "Probe"],
      warn: (message) => reported.push(message),
    },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Probe", false]]);
  assert.equal(readFileSync(marker, "utf8"), "Probe\n", "the child runs its own extension's tool");
  assert.deepEqual(suppliedCalls, [], "the supplied duplicate never ran");
  assert.deepEqual(
    reported.filter((message) => message.includes("Probe")),
    [
      "pi-dent: tool Probe supplied by the child-tools listener is registered by the child's extension: it was skipped",
    ],
  );
});

// specs/agent-tool.md#child-tools-event: a child extension that registers a supplied name at
// session start loses it to the supplied definition, which the engine reports once; the supplied
// definition is the one the child calls.
test("a supplied name a child extension registers at session start is reported once and wins", async () => {
  const root = newRoot();
  const marker = join(root, "ran.log");
  const source = join(root, "probe.mjs");
  writeFileSync(source, registeringExtension(marker, ["Probe"], "session-start"));
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(suppliedTool("Probe", (call) => calls.push(call)));
    },
  ]);
  probeThenAnswer("Probe");
  const result = await dispatchWith(
    root,
    {
      allTools: [{ name: "Probe", sourceInfo: { path: source } }],
      activeTools: ["Agent", "Probe"],
      warn: (message) => reported.push(message),
    },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Probe", false]]);
  assert.equal(calls.length, 1, "the supplied definition is the one the child calls");
  assert.equal(existsSync(marker), false, "the extension's own tool never ran");
  assert.deepEqual(reported, [
    "pi-dent: tool Probe supplied by the child-tools listener replaces a tool the child's extension registered: the supplied definition is bound",
  ]);
});

// specs/agent-tool.md#child-tools-event: the engine reads `payload.tools` as soon as the emission
// returns, so a listener's synchronous push is bound; a throw inside the listener's own handler is
// the host's to report, so pi-dent warns nothing and the dispatch continues.
test("a listener that pushes and then throws keeps its push and draws no warning", async (t) => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(suppliedTool("Supplied", (call) => calls.push(call)));
      throw new Error("listener boom");
    },
  ]);
  probeThenAnswer("Supplied");
  // The SDK's bus reports the throw through its own console error channel, after the emission
  // returned; pi-dent's warning channel must stay silent.
  const hostReports = t.mock.method(console, "error");
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Supplied"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "done", "the dispatch runs on");
  assert.deepEqual(toolResults(result), [["Supplied", false]], "the synchronous push was bound");
  assert.equal(calls.length, 1);
  assert.deepEqual(reported, [], `expected no warning, got: ${reported.join(" | ")}`);
  // The bus reports the handler's error from an async continuation of `emit`.
  await new Promise((settle) => setTimeout(settle, 0));
  const hostText = hostReports.mock.calls
    .map((call) => call.arguments.map(String).join(" "))
    .join(" | ");
  assert.ok(
    hostText.includes("listener boom"),
    `the bus reported the listener's throw to its own extension, not to pi-dent: ${hostText}`,
  );
});

// specs/agent-tool.md#child-tools-event: an emission that throws is reported with its error, and
// the dispatch continues with the definitions the payload holds.
test("an emission that throws is reported and the dispatch continues", async () => {
  const root = newRoot();
  const reported: string[] = [];
  faux.setResponses([() => fauxAssistantMessage("done")]);
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent"], warn: (message) => reported.push(message) },
    throwingBus("extension instance is stale"),
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "done");
  assert.deepEqual(reported, [
    "pi-dent: child-tools event emission failed: extension instance is stale",
  ]);
});

// specs/agent-tool.md#child-tools-event: an entry without a string `name`, and one without an
// `execute` function, are each reported once and skipped.
test("an entry that is not a usable definition is reported and skipped", async () => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        null as unknown as (typeof payload.tools)[number],
        { label: "nameless" } as unknown as (typeof payload.tools)[number],
        { name: "Bad" } as unknown as (typeof payload.tools)[number],
        suppliedTool("Supplied", (call) => calls.push(call)),
      );
    },
  ]);
  probeThenAnswer("Supplied");
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Supplied"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Supplied", false]]);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    reported.filter((message) => message.includes("child-tools listener")),
    [
      "pi-dent: child-tools listener supplied a tool definition without a string name: it was skipped",
      "pi-dent: child-tools listener supplied a tool definition without a string name: it was skipped",
      "pi-dent: child-tools listener supplied tool Bad without an execute function: it was skipped",
    ],
  );
});

// specs/agent-tool.md#child-tools-event: an earlier entry of the payload that supplied a name wins,
// and the later one is reported.
test("two supplied tools with the same name bind the first and report the second", async () => {
  const root = newRoot();
  const first: SuppliedCall[] = [];
  const second: SuppliedCall[] = [];
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(
        suppliedTool("Dupe", (call) => first.push(call)),
        suppliedTool("Dupe", (call) => second.push(call)),
      );
    },
  ]);
  probeThenAnswer("Dupe");
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Dupe"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(toolResults(result), [["Dupe", false]]);
  assert.equal(first.length, 1, "the first definition of the name is the one bound");
  assert.deepEqual(second, []);
  assert.deepEqual(reported, [
    "pi-dent: tool Dupe supplied by the child-tools listener was supplied already: it was skipped",
  ]);
});

// specs/agent-tool.md#child-tools-event: a payload whose `tools` is not an array binds no supplied
// tool, and the engine reports it.
test("a payload whose tools is not an array binds no supplied tool and says so", async () => {
  const root = newRoot();
  const reported: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools = null as unknown as ChildToolsEventPayload["tools"];
    },
  ]);
  faux.setResponses([() => fauxAssistantMessage("done")]);
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "done");
  assert.deepEqual(reported, [
    "pi-dent: child-tools listener left a tools value that is not an array: no supplied tool was bound",
  ]);
});

// specs/agent-tool.md#child-tools-event and specs/agent-tool.md#tools: the one name the event
// overrides is `PluginUI`, bound only when a listener supplied a definition of that name and the
// tool cap carries it; without one the child has no such tool and no warning names it.
test("PluginUI binds when a listener supplies it and stays unbindable without one", async () => {
  const root = newRoot();
  const reported: string[] = [];
  probeThenAnswer("PluginUI");
  const unbound = await dispatchWith(
    root,
    { activeTools: ["Agent", "PluginUI"], warn: (message) => reported.push(message) },
    busWith([]),
  );
  assert.equal(unbound.isError, undefined, textOf(unbound));
  assert.deepEqual(toolResults(unbound), [["PluginUI", true]], "the child has no PluginUI");
  assert.deepEqual(
    reported.filter((message) => message.includes("PluginUI")),
    [],
    `expected no warning naming PluginUI, got: ${reported.join(" | ")}`,
  );

  const calls: SuppliedCall[] = [];
  const suppliedWarnings: string[] = [];
  const bus = busWith([
    (payload) => {
      payload.tools.push(suppliedTool("PluginUI", (call) => calls.push(call)));
    },
  ]);
  probeThenAnswer("PluginUI");
  const bound = await dispatchWith(
    root,
    { activeTools: ["Agent", "PluginUI"], warn: (message) => suppliedWarnings.push(message) },
    bus,
  );
  assert.equal(bound.isError, undefined, textOf(bound));
  assert.deepEqual(toolResults(bound), [["PluginUI", false]]);
  assert.equal(calls.length, 1, "the supplied PluginUI ran in the child");
  assert.deepEqual(
    suppliedWarnings,
    [],
    `expected no warning, got: ${suppliedWarnings.join(" | ")}`,
  );
});

// specs/agent-tool.md#child-tools-event: the event is emitted exactly once per dispatch, and a
// Fleet `query` child emits it not at all.
test("a dispatch emits the event once, a Fleet query child emits none", async () => {
  const root = newRoot();
  const payloads: ChildToolsEventPayload[] = [];
  const engine = engineWith(recordingBus(payloads));
  faux.setResponses([() => fauxAssistantMessage("done")]);
  const dispatched = await dispatchThrough(engine, root, { activeTools: ["Agent", "read"] });
  assert.equal(dispatched.isError, undefined, textOf(dispatched));
  assert.equal(payloads.length, 1, "a dispatch emits the event");

  faux.setResponses([() => fauxAssistantMessage("query answer")]);
  const result = await engine.runIsolatedQuery(
    makeHost(root, join(root, "main.jsonl"), { activeTools: ["Agent", "read"] }),
    { correlationId: "correlation-1", senderSessionId: "sender-1", body: "what happens?" },
  );
  assert.equal(result.isError, false);
  assert.equal(result.text, "query answer");
  assert.equal(payloads.length, 1, "the query child emits nothing");
});

// specs/agent-tool.md#child-tools-event: a dispatch a child session makes emits on the same root
// bus, with that dispatch's own task ID and the grandchild's own working directory.
test("a grandchild's dispatch emits on the root bus with its own taskId and cwd", async () => {
  const root = newRoot();
  const sub = join(root, "sub");
  mkdirSync(sub);
  const payloads: ChildToolsEventPayload[] = [];
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("Agent", {
            prompt: "Use the tool",
            task: "probe",
            background: false,
            cwd: sub,
          }),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("grandchild done"),
    () => fauxAssistantMessage("root done"),
  ]);
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "read"] },
    recordingBus(payloads),
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "root done");
  assert.equal(payloads.length, 2, "one emission per dispatch, the grandchild's included");
  assert.equal(must(payloads[0]).taskId, detailsOf(result).taskId);
  assert.equal(must(payloads[0]).cwd, root);
  assert.equal(must(payloads[0]).version, 1);
  assert.notEqual(must(payloads[1]).taskId, must(payloads[0]).taskId);
  assert.equal(must(payloads[1]).cwd, sub, "the grandchild's own working directory");
  assert.deepEqual(must(payloads[1]).tools, []);
});

// specs/agent-tool.md#child-tools-event: the supplied definitions of a grandchild's dispatch are
// gated by that dispatch's tool cap — the child's active tools — so a name the child's own cap
// lacks never reaches the grandchild, and one it carries does.
test("a grandchild binds a supplied tool only when its parent's cap carries the name", async () => {
  /** One root dispatch whose child calls `Agent`, whose grandchild calls the supplied `Probe`. */
  const run = async (
    activeTools: readonly string[],
  ): Promise<{ probe: SuppliedCall[]; inner: SuppliedCall[]; childSession: string }> => {
    const root = newRoot();
    const probe: SuppliedCall[] = [];
    const inner: SuppliedCall[] = [];
    const bus = busWith([
      (payload) => {
        payload.tools.push(
          suppliedTool("Probe", (call) => probe.push(call), { nested: "Inner" }),
          suppliedTool("Inner", (call) => inner.push(call)),
        );
      },
    ]);
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("Agent", { prompt: "Use Probe", task: "probe", background: false })],
          { stopReason: "toolUse" },
        ),
      () => fauxAssistantMessage([fauxToolCall("Probe", {})], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("grandchild done"),
      () => fauxAssistantMessage("root done"),
    ]);
    const result = await dispatchWith(root, { activeTools }, bus);
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(textOf(result), "root done");
    return { probe, inner, childSession: sessionPathOf(result) };
  };

  // The root cap lacks `Inner`, so the child's active tools lack it too, and the grandchild's
  // dispatch — whose cap is those active tools — leaves the supplied `Inner` unbound.
  const without = await run(["Agent", "Probe"]);
  assert.equal(without.probe.length, 1, "the grandchild ran the supplied Probe");
  assert.notEqual(without.probe[0]?.sessionFile, without.childSession);
  assert.equal(must(without.probe[0]).nested?.isError, true, "the grandchild has no Inner");
  assert.deepEqual(without.inner, []);

  // The root cap carries `Inner`, so the child binds it and the grandchild's cap carries it.
  const withName = await run(["Agent", "Probe", "Inner"]);
  assert.equal(withName.probe.length, 1);
  assert.equal(must(withName.probe[0]).nested?.isError, false, "the grandchild has Inner");
  assert.equal(withName.inner.length, 1, "the grandchild called the supplied Inner");
  assert.notEqual(withName.inner[0]?.sessionFile, withName.childSession);
});

// specs/agent-tool.md#child-tools-event: a `resume` dispatch is a dispatch, so it emits the event
// again with its own task ID, and the resumed child binds and runs what the listener supplies.
test("a resume dispatch emits again and the resumed child calls the supplied tool", async () => {
  const root = newRoot();
  const calls: SuppliedCall[] = [];
  const payloads: ChildToolsEventPayload[] = [];
  const bus = busWith([
    (payload) => {
      payloads.push(payload);
      payload.tools.push(suppliedTool("Supplied", (call) => calls.push(call)));
    },
  ]);
  const engine = engineWith(bus);
  faux.setResponses([
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage([fauxToolCall("Supplied", {})], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done again"),
  ]);
  const first = await dispatchThrough(engine, root, { activeTools: ["Agent"] });
  assert.equal(first.isError, undefined, textOf(first));
  assert.equal(textOf(first), "done");
  assert.equal(payloads.length, 1);
  assert.equal(calls.length, 0, "the first child's cap does not carry the supplied tool");

  const id = must(detailsOf(first).taskId);
  const resumed = await dispatchThrough(
    engine,
    root,
    { activeTools: ["Agent", "Supplied"] },
    { prompt: "P", task: "go", background: false, resume: id },
  );
  assert.equal(resumed.isError, undefined, textOf(resumed));
  assert.equal(textOf(resumed), "done again");
  assert.equal(payloads.length, 2, "the resume dispatch emits the event again");
  assert.notEqual(must(payloads[1]).taskId, must(payloads[0]).taskId);
  assert.deepEqual(toolResults(resumed), [["Supplied", false]]);
  assert.equal(calls.length, 1, "the resumed child ran the supplied tool");
  assert.equal(
    calls[0]?.sessionFile,
    sessionPathOf(first),
    "the continuation of the same child session",
  );
});
