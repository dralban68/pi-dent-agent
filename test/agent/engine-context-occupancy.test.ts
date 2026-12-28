import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  contextOccupancy,
  DispatchEngine,
  hostFromSessionBox,
  type BootSnapshot,
  type ToolResult,
} from "../../lib/engine.ts";
import { AgentTaskRow } from "../../lib/registry.ts";
import { renderTaskTree } from "../../lib/task-widget.ts";
import { formatTokens } from "../../lib/usage.ts";
import type { HostSession } from "../../lib/host.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { at, must } from "../support/must.ts";

/**
 * The live figures of a running agent's widget row through a real dispatch (specs/task.md#task-tree-widget):
 * the latest child context occupancy against the child model's capacity, across turns, recovery
 * attempts and compaction. Child sessions run on a scripted faux provider whose model has a 128k
 * context window; the parent's host names another.
 */

const CHILD_CAPACITY = 128_000;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const home = mkdtempSync(join(tmpdir(), "pi-dent-context-occupancy-"));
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
        contextWindow: CHILD_CAPACITY,
        maxTokens: 4096,
      },
    ],
  });
  return runtime;
};
const model = faux.getModel();

function bootWith(maxRecoveryRetries = 0): BootSnapshot {
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false, maxRetries: 0, baseDelayMs: 10 } }),
  );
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
    maxRecoveryRetries,
    sessionTtlDays: 30,
  } as unknown as BootSnapshot;
}

function newRoot(): { root: string; sessionFile: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-context-occupancy-"));
  roots.push(root);
  const dir = join(root, "main");
  mkdirSync(dir, { recursive: true });
  return { root, sessionFile: join(dir, "main.jsonl") };
}

/** The parent session's host: a context window of its own, so a parent capacity would show. */
function makeHost(
  root: string,
  sessionFile: string,
  compaction?: HostSession["compaction"],
): HostSession {
  return {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => sessionFile,
    sessionDir: () => root,
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent", "read"],
    inventory: () => [model as never],
    configuredModels: () => [model as never],
    contextWindow: () => 7_000_000,
    compaction: compaction ?? (() => undefined),
    notify: () => {},
  };
}

interface Dispatched {
  engine: DispatchEngine;
  result: ToolResult;
  /** The widget line after each registry change, elapsed and task ID blanked, repeats dropped. */
  seen: string[];
}

async function dispatch(
  responses: Parameters<typeof faux.setResponses>[0],
  options: {
    maxRecoveryRetries?: number;
    compaction?: HostSession["compaction"];
    onEngine?: (engine: DispatchEngine) => void;
  } = {},
): Promise<Dispatched> {
  faux.setResponses(responses);
  const { root, sessionFile } = newRoot();
  const engine = new DispatchEngine(
    bootWith(options.maxRecoveryRetries),
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps(),
  );
  options.onEngine?.(engine);
  const seen: string[] = [];
  engine.registry.subscribe(() => {
    const line = renderTaskTree(
      engine.registry.rows.map((row) => ({ row, children: [] })),
      Date.now(),
      300,
    )?.[0];
    if (line === undefined) return;
    const blanked = line.replace(/^\w+ · /, "").replace(/ · \d+s · /, " · T · ");
    if (seen.at(-1) !== blanked) seen.push(blanked);
  });
  const result = await engine.dispatch({
    toolCallId: "call-1",
    params: { prompt: "P", task: "go" },
    host: makeHost(root, sessionFile, options.compaction),
    cohortId: "cohort-1",
  });
  return { engine, result, seen };
}

const textOf = (result: ToolResult): string => {
  const part = at(result.content, 0);
  return part.type === "text" ? part.text : "";
};
const agentRow = (engine: DispatchEngine): AgentTaskRow => {
  const row = at(engine.registry.rows, 0);
  assert.ok(row instanceof AgentTaskRow, "one agent row per invocation");
  return row;
};

test("the widget line follows the latest child message's context against the child model's capacity", async () => {
  const { engine, result, seen } = await dispatch([
    () =>
      fauxAssistantMessage([fauxToolCall("read", { path: "/nonexistent/a" })], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("done"),
  ]);
  assert.equal(textOf(result), "done");
  const row = agentRow(engine);
  const usage = must(row.usage);
  const sum = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  const { used, capacity } = must(row.context);
  assert.ok(used > 0 && used < sum, "the shown context is the latest message's, not the sum");
  assert.equal(capacity, CHILD_CAPACITY, "the child model's capacity, not the parent's");
  const first = must(/ · 1 turn · (\S+)\/128k ctx · /.exec(at(seen, 2)))[1];
  assert.deepEqual(seen, [
    "agent · fg · T · 0 turns · go",
    "agent · fg · T · 0 turns · faux/m · go",
    `agent · fg · T · 1 turn · ${first}/128k ctx · faux/m · go`,
    `agent · fg · T · 2 turns · ${formatTokens(used)}/128k ctx · faux/m · go`,
    "agent · fg · T · faux/m · go",
  ]);
});

test("a failed last message leaves the context unknown; a recovered attempt measures again", async () => {
  // Attempt 1 ends in a model error: its last message is failed, so no context stands.
  const failed = await dispatch([
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit" }),
  ]);
  assert.match(textOf(failed.result), /^Agent error: 429 rate limit\n/, "the dispatch fails");
  assert.deepEqual(failed.seen, [
    "agent · fg · T · 0 turns · go",
    "agent · fg · T · 0 turns · faux/m · go",
    "agent · fg · T · 1 turn · faux/m · go",
    "agent · fg · T · faux/m · go",
  ]);
  assert.equal(
    must(agentRow(failed.engine).context).used,
    0,
    "a failed last message measures nothing",
  );

  const { engine, result, seen } = await dispatch(
    [
      () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit" }),
      () => fauxAssistantMessage("recovered"),
    ],
    { maxRecoveryRetries: 1 },
  );
  assert.equal(textOf(result), "recovered");
  const row = agentRow(engine);
  assert.equal(must(row.usage).turns, 2, "both attempts' messages count");
  const { used } = must(row.context);
  assert.ok(used > 0, "the recovered message is measured again");
  assert.match(at(seen, 3), / · 2 turns · \S+\/128k ctx · faux\/m · go$/);
});

test("a successful compaction hides the context until the next message measures it", async () => {
  // The reserve leaves a 10-token window, so the turn after the tool call compacts first; the
  // summary takes one faux response, the answer the next.
  const compaction = { enabled: true, reserveTokens: CHILD_CAPACITY - 10, keepRecentTokens: 1 };
  const { engine, result, seen } = await dispatch(
    [
      () =>
        fauxAssistantMessage([fauxToolCall("read", { path: "/nonexistent/a" })], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage("summary"),
      () => fauxAssistantMessage("done"),
    ],
    { compaction: () => compaction },
  );
  assert.equal(textOf(result), "done", textOf(result));
  const { used } = must(agentRow(engine).context);
  assert.ok(used > 0);
  assert.equal(seen.length, 6);
  assert.deepEqual(seen.slice(0, 2), [
    "agent · fg · T · 0 turns · go",
    "agent · fg · T · 0 turns · faux/m · go",
  ]);
  // Before the compaction: measured. After it: hidden, with the turn count unchanged. Then
  // measured again by the post-compaction message, whose prompt differs, so its count is its own.
  assert.match(at(seen, 2), /^agent · fg · T · 1 turn · [\d.]+[km]?\/128k ctx · faux\/m · go$/);
  assert.equal(at(seen, 3), "agent · fg · T · 1 turn · faux/m · go");
  assert.equal(
    at(seen, 4),
    `agent · fg · T · 2 turns · ${formatTokens(used)}/128k ctx · faux/m · go`,
  );
  assert.equal(at(seen, 5), "agent · fg · T · faux/m · go");
});

test("a message whose provider reports no positive token total is measured by its token counts", () => {
  const usage = {
    input: 1000,
    output: 20,
    cacheRead: 5000,
    cacheWrite: 300,
    totalTokens: 0,
    cost: {},
  };
  const message = { stopReason: "stop", usage } as never;
  assert.deepEqual(contextOccupancy(message, 128_000), { used: 6320, capacity: 128_000 });
  assert.deepEqual(contextOccupancy({ stopReason: "stop", usage: undefined } as never, 128_000), {
    used: 0,
    capacity: 128_000,
  });
  // A negative total is not positive, so the token counts are the measurement.
  assert.deepEqual(
    contextOccupancy(
      { stopReason: "stop", usage: { ...usage, totalTokens: -1 } } as never,
      128_000,
    ),
    { used: 6320, capacity: 128_000 },
  );
  // An aborted message measures nothing, as a failed one does not.
  assert.equal(contextOccupancy({ stopReason: "aborted", usage } as never, 128_000).used, 0);
});

test("a routed (virtual-selection) child measures against the physical model's window", () => {
  // specs/agent-tool.md#usage: the capacity is the child session's own context window, a routed
  // model's included. The session's model is the virtual selection, which carries no window.
  const virtual = { provider: "router", id: "auto", api: "pi-virtual", contextWindow: 0 };
  const physical = { provider: "faux", id: "m", api: "faux", contextWindow: CHILD_CAPACITY };
  const session = {
    model: virtual,
    routedModel: { model: physical, thinkingLevel: "off" },
    // The host's own reading of the same window, so the fake behaves like the real session.
    getContextUsage: () => ({ tokens: 10, contextWindow: CHILD_CAPACITY, percent: 1 }),
  };
  const host = hostFromSessionBox({ current: session as never });
  assert.equal(
    host.contextWindow(),
    CHILD_CAPACITY,
    "the routed model's window, not the virtual 0",
  );
  const message = { stopReason: "stop", usage: { input: 10, output: 1 } } as never;
  assert.deepEqual(contextOccupancy(message, host.contextWindow()), {
    used: 11,
    capacity: CHILD_CAPACITY,
  });
});

test("a failed compaction leaves the row's context as it was", async () => {
  // The reserve leaves a 10-token window, so the turn after the tool call compacts first; the
  // summary request fails, so the compaction fails and the turn runs on (specs/agent-tool.md#usage).
  const compaction = { enabled: true, reserveTokens: CHILD_CAPACITY - 10, keepRecentTokens: 1 };
  const { engine, result, seen } = await dispatch(
    [
      () =>
        fauxAssistantMessage([fauxToolCall("read", { path: "/nonexistent/a" })], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit" }),
      () => fauxAssistantMessage("done"),
    ],
    { compaction: () => compaction },
  );
  assert.equal(textOf(result), "done", textOf(result));
  assert.deepEqual(seen.slice(0, 2), [
    "agent · fg · T · 0 turns · go",
    "agent · fg · T · 0 turns · faux/m · go",
  ]);
  // The failed compaction changes no row, so no running widget line drops the measured context.
  assert.match(at(seen, 2), /^agent · fg · T · 1 turn · [\d.]+[km]?\/128k ctx · faux\/m · go$/);
  for (const line of seen.slice(2, -1)) {
    assert.match(line, /\/128k ctx · /, `a failed compaction keeps the measurement: ${line}`);
  }
  assert.equal(seen.at(-1), "agent · fg · T · faux/m · go", "the row settles without live figures");
  assert.ok(must(agentRow(engine).context).used > 0);
});

/** Every value `streamedChars` of the engine's first row takes, recorded as it is set. */
function recordStreamed(engine: DispatchEngine, values: number[]): void {
  const unsubscribe = engine.registry.subscribe(() => {
    const row = engine.registry.rows[0];
    if (!(row instanceof AgentTaskRow)) return;
    unsubscribe();
    let current = row.streamedChars;
    Object.defineProperty(row, "streamedChars", {
      get: () => current,
      set: (value: number) => {
        current = value;
        values.push(value);
      },
    });
  });
}

// specs/agent-tool.md#usage
test("the row counts the thinking, arguments and text of the reply in progress, from 0 for each reply", async () => {
  const thinking = "t".repeat(200);
  const args = { path: `/nonexistent/${"p".repeat(200)}` };
  const text = "é".repeat(150);
  const values: number[] = [];
  await dispatch(
    [
      () =>
        fauxAssistantMessage([{ type: "thinking", thinking }, fauxToolCall("read", args)], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage(text),
    ],
    { onEngine: (engine) => recordStreamed(engine, values) },
  );
  const replies: number[][] = [];
  for (const value of values) {
    if (value === 0) replies.push([]);
    else must(replies.at(-1)).push(value);
  }
  const [first, second, ...more] = replies.filter((reply) => reply.length > 0);
  assert.ok(must(first).includes(thinking.length), "the thinking alone, before the arguments");
  assert.equal(must(first).at(-1), thinking.length + JSON.stringify(args).length);
  assert.equal(must(second).at(-1), text.length, "the second reply starts from 0");
  assert.deepEqual(more, []);
  assert.equal(values.at(-1), 0, "nothing streams after the last reply");
});
