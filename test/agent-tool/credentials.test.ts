import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  DispatchEngine,
  agentsDirFor,
  type BootSnapshot,
  type ToolResult,
} from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { must } from "../support/must.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-dent-credentials-host-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const stream = registerFauxProvider({ models: [{ id: "test-model" }], tokensPerSecond: 1000 });
const modelsPath = join(agentDir, "models.json");
const keyName = "PI_DENT_TEST_MODELS_KEY_MISSING_XYZ";
const configModel = {
  api: stream.api,
  baseUrl: "http://local.invalid/v1",
  models: [{ id: "test-model", name: "Test model" }],
};
writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      "env-config": { ...configModel, apiKey: `$${keyName}` },
      ollama: configModel,
      "opencode-go": { baseUrl: "http://local.invalid/v1" },
    },
  }),
);
after(() => {
  stream.unregister();
  rmSync(agentDir, { recursive: true, force: true });
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-dispatch-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const boot: BootSnapshot = {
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
  };
  return { root, boot };
}

async function hostFixture(t: TestContext, provider = "opencode-go") {
  const { root, boot } = fixture(t);
  const runtime = await ModelRuntime.create({
    modelsPath,
    authPath: join(root, "auth.json"),
    refreshOnCreate: false,
  });
  const registry = new ModelRegistry(runtime);
  const model = must(registry.getAll().find((candidate) => candidate.provider === provider));
  const warnings: string[] = [];
  const host: HostSession = {
    cwd: () => root,
    sessionId: () => "main",
    sessionFile: () => join(root, "main.jsonl"),
    sessionDir: () => root,
    model: () => model,
    inventory: () => registry.getAll(),
    configuredModels: () => registry.getAvailable(),
    modelRegistry: () => registry,
    thinking: () => undefined,
    activeTools: () => ["Agent"],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: () => {},
    warn: (message) => warnings.push(message),
  };
  const engine = new DispatchEngine(
    boot,
    () => host,
    undefined,
    undefined,
    undefined,
    engineDeps(),
  );
  return { root, host, engine, model, registry, runtime, warnings };
}

function textOf(result: ToolResult): string | undefined {
  const content = result.content[0];
  return content?.type === "text" ? content.text : undefined;
}

function setEnvironment(t: TestContext, name: string, value?: string) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  });
}

for (const provider of ["env-config", "ollama", "opencode-go"]) {
  // specs/agent-tool.md#model-thinking
  test(`models.json provider ${provider} fails the same pre-prompt auth check as Pi`, async (t) => {
    setEnvironment(t, keyName);
    setEnvironment(t, "OPENCODE_API_KEY");
    const { root, host, engine, runtime, model } = await hostFixture(t, provider);
    const { session } = await createAgentSession({
      cwd: root,
      model,
      modelRuntime: runtime,
      sessionManager: SessionManager.inMemory(root),
    });
    t.after(() => session.dispose());
    await assert.rejects(session.prompt("must not run"), /No API key found/);
    const result = await engine.dispatch({
      host,
      params: { task: "must not start" },
      toolCallId: "call",
      cohortId: "cohort",
    });
    assert.equal(
      textOf(result),
      `Agent error: provider-not-configured: no credentials for ${provider}; sign in with /login or set its API key`,
    );
    assert.equal(existsSync(agentsDirFor(host.sessionFile(), host.sessionId())), false);
  });
}

// specs/agent-tool.md#model-thinking
test("a models.json environment key lets the child answer", async (t) => {
  setEnvironment(t, keyName, "fixture-key");
  const { host, engine } = await hostFixture(t, "env-config");
  stream.setResponses([() => fauxAssistantMessage("answered using configured key")]);
  const result = await engine.dispatch({
    host,
    params: { task: "answer" },
    toolCallId: "call",
    cohortId: "cohort",
  });
  assert.equal(textOf(result)?.split("\n")[0], "answered using configured key");
});

for (const cause of ["kill", "registry end"]) {
  // specs/agent-tool.md#cancellation
  test(`${cause} during a background credential check cancels before any child starts`, async (t) => {
    const { engine, host, registry, warnings } = await hostFixture(t);
    const waiting = Promise.withResolvers<void>();
    t.mock.method(
      registry,
      "getAvailableOfType",
      async (_type: unknown, _id: unknown, options?: { signal?: AbortSignal }) => {
        const signal = must(options?.signal);
        waiting.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );
    const result = engine.dispatch({
      host,
      params: { task: "background", background: true },
      toolCallId: "call",
      cohortId: "cohort",
    });
    await waiting.promise;
    const row = must(engine.registry.rows[0]);
    if (cause === "kill") engine.registry.cancel(row);
    else engine.registry.end();
    assert.equal(textOf(await result), "Agent aborted: aborted");
    assert.equal(row.status, "cancelled");
    // specs/agent-tool.md#model-thinking
    assert.deepEqual(warnings, []);
    assert.equal(existsSync(agentsDirFor(host.sessionFile(), host.sessionId())), false);
  });
}
