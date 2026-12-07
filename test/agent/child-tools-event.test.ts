import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionToolContext,
  ModelRuntime,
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
 * specs/agent-tool.md#child-tools-event: a listener on the root session supplies a child's tools
 * through the mutable `pi-dent:child-tools:v1` payload. The effective tool cap still gates them, a
 * name a pi-dent child tool or an inherited tool already binds is reported and skipped, so is an
 * unusable entry and a repeated name, and a `PluginUI` definition supplied this way is the one way
 * that name binds in a child.
 *
 * Real child sessions run on a scripted faux provider; the bus is a listener list the test drives,
 * as the plugin UI seam's tests do.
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

/** The root session's event bus, as a listener list the test drives. */
function busWith(listeners: readonly Listener[]): Bus {
  return {
    emit(channel: string, data: unknown) {
      if (channel !== CHILD_TOOLS_EVENT) return;
      for (const listener of listeners) listener(data as ChildToolsEventPayload);
    },
  };
}

/** A bus that records every `pi-dent:child-tools:v1` payload it is handed. */
function recordingBus(payloads: ChildToolsEventPayload[]): Bus {
  return {
    emit(channel: string, data: unknown) {
      if (channel !== CHILD_TOOLS_EVENT) return;
      payloads.push(data as ChildToolsEventPayload);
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

async function dispatchWith(
  root: string,
  options: HostOptions,
  bus: Bus | undefined,
): Promise<ToolResult> {
  const mainDir = join(root, "main");
  mkdirSync(mainDir, { recursive: true });
  const engine = new DispatchEngine(
    boot(),
    () => undefined,
    undefined,
    undefined,
    bus,
    engineDeps(),
  );
  return engine.dispatch({
    toolCallId: "call-1",
    params: { prompt: "P", task: "go", background: false },
    host: makeHost(root, join(mainDir, "main.jsonl"), options),
    cohortId: "cohort-1",
  });
}

function textOf(result: ToolResult): string {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
}

interface DetailsLike {
  taskId?: string | undefined;
  results?: { taskId?: string | undefined; sessionPath?: string | undefined }[] | undefined;
}
function detailsOf(result: ToolResult): DetailsLike {
  return result.details as DetailsLike;
}

/** The tool results a child session recorded, as `[toolName, isError]` pairs. */
function toolResults(result: ToolResult): [string, boolean][] {
  const sessionPath = detailsOf(result).results?.[0]?.sessionPath;
  assert.ok(sessionPath !== undefined, "the attempt recorded its child session path");
  return readFileSync(sessionPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { type?: string; message?: unknown })
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message)
    .filter(
      (message): message is { role: string; toolName: string; isError: boolean } =>
        typeof message === "object" &&
        message !== null &&
        "role" in message &&
        message.role === "toolResult" &&
        "toolName" in message &&
        typeof message.toolName === "string" &&
        "isError" in message &&
        typeof message.isError === "boolean",
    )
    .map((message) => [message.toolName, message.isError]);
}

/** Every tool call the child made, then the final answer. */
function probeThenAnswer(toolName: string): void {
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall(toolName, {})], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
}

test("specs/agent-tool.md#child-tools-event: a supplied tool binds and runs with the child's own context", async () => {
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
  const sessionPath = detailsOf(result).results?.[0]?.sessionPath;
  assert.equal(calls[0]?.cwd, root, "the child's working directory");
  assert.equal(calls[0]?.sessionFile, sessionPath, "the child session's context, not the parent's");
});

test("specs/agent-tool.md#child-tools-event: a supplied tool outside the parent's tool cap is not bound and is not warned about", async () => {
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

test("specs/agent-tool.md#child-tools-event: a supplied name that is a pi-dent child tool is reported and skipped", async () => {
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

/** A file extension registering each of `tools`, appending its name to `marker` when it runs. */
function probeExtension(marker: string, tools: readonly string[]): string {
  const registrations = tools
    .map(
      (name) => `  pi.registerTool({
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
  return `import { appendFileSync } from "node:fs";
export default function (pi) {
${registrations}
}
`;
}

test("specs/agent-tool.md#child-tools-event: a supplied name an inherited tool has is reported and skipped", async () => {
  const root = newRoot();
  const inheritedMarker = join(root, "inherited.log");
  const source = join(root, "probe.mjs");
  writeFileSync(source, probeExtension(inheritedMarker, ["Probe"]));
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
  assert.equal(
    readFileSync(inheritedMarker, "utf8"),
    "Probe\n",
    "the child keeps the inherited extension's tool",
  );
  assert.deepEqual(suppliedCalls, [], "the supplied duplicate never ran");
  assert.deepEqual(
    reported.filter((message) => message.includes("Probe")),
    [
      "pi-dent: tool Probe supplied by the child-tools listener is an inherited tool: it was skipped",
    ],
  );
});

test("specs/agent-tool.md#child-tools-event: a listener that throws is reported and the dispatch keeps what the payload holds", async () => {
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
  const result = await dispatchWith(
    root,
    { activeTools: ["Agent", "Supplied"], warn: (message) => reported.push(message) },
    bus,
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "done", "the dispatch runs on");
  assert.deepEqual(toolResults(result), [["Supplied", false]]);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    reported.filter((message) => message.includes("child-tools listener")),
    ["pi-dent: child-tools listener failed: listener boom"],
  );
});

test("specs/agent-tool.md#child-tools-event: an entry that is not a usable definition is reported and skipped", async () => {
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

test("specs/agent-tool.md#child-tools-event: two supplied tools with the same name bind the first and report the second", async () => {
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

test("specs/agent-tool.md#child-tools-event: a payload whose tools is not an array binds no supplied tool and says so", async () => {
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

test("specs/agent-tool.md#child-tools-event: PluginUI binds when a listener supplies it and stays unbindable without one", async () => {
  const root = newRoot();
  // No listener supplies the name: it stays unbindable and unwarned (specs/agent-tool.md#tools).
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

test("specs/agent-tool.md#child-tools-event: a dispatch emits the event once, a Fleet query child emits none", async () => {
  const root = newRoot();
  const payloads: ChildToolsEventPayload[] = [];
  const bus = recordingBus(payloads);
  const engine = new DispatchEngine(
    boot(),
    () => undefined,
    undefined,
    undefined,
    bus,
    engineDeps(),
  );
  const mainDir = join(root, "main");
  mkdirSync(mainDir, { recursive: true });
  faux.setResponses([() => fauxAssistantMessage("done")]);
  const dispatched = await engine.dispatch({
    toolCallId: "call-1",
    params: { prompt: "P", task: "go", background: false },
    host: makeHost(root, join(mainDir, "main.jsonl"), { activeTools: ["Agent", "read"] }),
    cohortId: "cohort-1",
  });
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

test("specs/agent-tool.md#child-tools-event: a grandchild's dispatch emits on the root bus with its own taskId and cwd", async () => {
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
