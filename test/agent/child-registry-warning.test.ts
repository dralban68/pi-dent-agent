import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { DispatchEngine, type BootSnapshot } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { AgentTaskRow } from "../../lib/task-row.ts";
import { must } from "../support/must.ts";

/**
 * specs/task-registry.md#registry-end: a child session's task registry that ends with no live
 * registry to adopt its rows reports the results no one takes over, through the warning channel of
 * the dispatching session, prefixed `pi-dent: `, not through the boot window's reporter
 * (specs/agent-tool.md#tools). Driven through a real dispatch: the session's registry is replaced
 * while the attempt still runs, so the attempt's registry has no live adopter when it ends.
 */

const root = mkdtempSync(join(tmpdir(), "pi-dent-child-registry-warning-"));
after(() => rmSync(root, { recursive: true, force: true }));

const agentDir = join(root, "pi-agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
process.env.PI_CODING_AGENT_DIR = agentDir;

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

const model = faux.getModel();

function boot(): BootSnapshot {
  return {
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
}

/** The dispatching session's host: it reports through `notify` only, as the host without a `warn` does. */
function makeHost(notices: string[]): HostSession {
  return {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => join(root, "main.jsonl"),
    sessionDir: () => root,
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent", "Bash"],
    inventory: () => [model as never],
    configuredModels: () => [model as never],
    contextWindow: () => 100000,
    compaction: () => undefined,
    notify: (message: string) => {
      notices.push(message);
    },
  };
}

/** Poll `probe` every few milliseconds until it returns a value. */
async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 5));
  }
}

test("a child registry's untaken results reach the dispatching session's warning channel", async () => {
  const notices: string[] = [];
  const reported: string[] = [];
  const host = makeHost(notices);
  const engine = new DispatchEngine(boot(), () => host, undefined, undefined, undefined, {
    bashSettings: () => ({}),
    reportWarning: (message: string) => reported.push(message),
  });
  // The child keeps a background row of its own open, so its registry holds a result when it ends.
  faux.setResponses([
    () =>
      fauxAssistantMessage([fauxToolCall("Bash", { command: "sleep 3", background: true })], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("done"),
  ]);

  const started = await engine.dispatch({
    toolCallId: "call-registry",
    params: { prompt: "P", task: "go", background: true },
    host,
    cohortId: "cohort-registry",
  });
  assert.equal(started.isError, undefined, JSON.stringify(started.content));

  const row = must(engine.registry.list().find((found) => found.kind === "agent")) as AgentTaskRow;
  const children = await waitFor(() => row.children, "the attempt's task registry");
  const bash = await waitFor(
    () => children.list().find((found) => found.status === "running"),
    "the child's running Bash row",
  );

  // The session restarts: the attempt's registry can no longer be adopted anywhere.
  engine.resetRegistry();
  await waitFor(
    () => (row.status === "running" ? undefined : row.status),
    "the cancelled dispatch",
  );

  assert.deepEqual(
    notices,
    [`pi-dent: task results were not delivered: no live session to take over ${bash.taskId}`],
    "the dispatching session's warning channel",
  );
  assert.deepEqual(reported, [], "not the boot window's reporter");
});
