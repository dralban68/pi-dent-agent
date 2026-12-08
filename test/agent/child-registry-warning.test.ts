import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { DispatchEngine, type BootSnapshot, type EngineDeps } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { at, must } from "../support/must.ts";

/**
 * specs/task-registry.md#cohorts: a child session's task registry reports a notification it could
 * not deliver through the warning channel of the dispatching session, prefixed `pi-dent: `, not
 * through the boot window's reporter. The test reads the dependencies the engine hands its child
 * engine: a child registry and its child session end together, so no dispatch can make one refuse
 * a send.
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
    activeTools: () => ["Agent"],
    inventory: () => [model as never],
    configuredModels: () => [model as never],
    contextWindow: () => 100000,
    compaction: () => undefined,
    notify: (message: string) => {
      notices.push(message);
    },
  };
}

test("a child registry's refused notification reaches the dispatching session's warning channel", async () => {
  const notices: string[] = [];
  const reported: string[] = [];
  const childDeps: EngineDeps[] = [];
  const host = makeHost(notices);
  const engine = new DispatchEngine(boot(), () => host, undefined, undefined, undefined, {
    bashSettings: () => ({}),
    reportWarning: (message: string) => reported.push(message),
    captureChildDeps: (deps) => childDeps.push(deps),
  });
  faux.setResponses([() => fauxAssistantMessage("done")]);

  const result = await engine.dispatch({
    toolCallId: "call-registry",
    params: { prompt: "P", task: "go", background: false },
    host,
    cohortId: "cohort-registry",
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));

  const text = "task notification was not delivered: no live session for the notification";
  at(childDeps, 0).reportNotification?.(text);
  assert.deepEqual(notices, [`pi-dent: ${text}`], "the dispatching session's warning channel");
  assert.deepEqual(reported, [], "not the boot window's reporter");
});
