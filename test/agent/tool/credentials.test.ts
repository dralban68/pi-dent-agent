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
} from "../../../lib/engine.ts";
import type { HostSession } from "../../../lib/host.ts";
import { AgentTaskRow } from "../../../lib/task-row.ts";
import { engineDeps } from "../../support/engine-deps.ts";
import { must } from "../../support/must.ts";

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
      "child-config": { ...configModel, apiKey: "child-runtime-key" },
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

async function hostFixture(
  t: TestContext,
  provider = "opencode-go",
  options: { providerConfig?: object; auth?: object } = {},
) {
  const { root, boot } = fixture(t);
  const authPath = join(root, "auth.json");
  if (options.auth) writeFileSync(authPath, JSON.stringify(options.auth));
  const parentModelsPath = options.providerConfig ? join(root, "models.json") : modelsPath;
  if (options.providerConfig)
    writeFileSync(
      parentModelsPath,
      JSON.stringify({ providers: { [provider]: options.providerConfig } }),
    );
  const runtime = await ModelRuntime.create({
    modelsPath: parentModelsPath,
    authPath,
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

function deferred<T>() {
  let resolve = (_value: T): void => {
    throw new Error("deferred promise was not initialized");
  };
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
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

// specs/agent-tool.md#model-thinking
test("a child runtime with credentials can answer even when the dispatching runtime has none", async (t) => {
  const { host, engine, runtime } = await hostFixture(t, "child-config", {
    providerConfig: configModel,
  });
  assert.equal(await runtime.checkAuth("child-config"), undefined);
  stream.setResponses([() => fauxAssistantMessage("child used its own key")]);
  const result = await engine.dispatch({
    host,
    params: { task: "answer" },
    toolCallId: "call",
    cohortId: "cohort",
  });
  assert.equal(textOf(result)?.split("\n")[0], "child used its own key");
});

// specs/agent-tool.md#model-thinking
test("expired but stored OAuth passes the pre-prompt credential check", async (t) => {
  const { host, engine, warnings } = await hostFixture(t, "openai-codex", {
    auth: { "openai-codex": { type: "oauth", access: "expired", refresh: "unused", expires: 1 } },
  });
  const result = await engine.dispatch({
    host,
    params: { task: "answer" },
    toolCallId: "call",
    cohortId: "cohort",
  });
  // The separate child fixture is unsigned-in, so its unchanged host prompt reports no key.
  assert.match(textOf(result) ?? "", /^Agent error: No API key found for openai-codex/);
  assert.deepEqual(warnings, []);
});

// specs/agent-tool.md#model-thinking
test("an extension-registered provider is not rejected by the credential check", async (t) => {
  setEnvironment(t, keyName);
  const { host, engine, runtime } = await hostFixture(t, "env-config");
  await runtime.registerProvider("env-config", { name: "Extension-managed provider" });
  const result = await engine.dispatch({
    host,
    params: { task: "answer" },
    toolCallId: "call",
    cohortId: "cohort",
  });
  assert.match(textOf(result) ?? "", /^Agent error: No API key found for env-config/);
});

// specs/agent-tool.md#model-thinking
test("credential checking does not reject a virtual model before its router can run", async (t) => {
  const { host, engine, runtime, model } = await hostFixture(t, "env-config");
  await runtime.registerVirtualModel({
    provider: "test-router",
    id: "virtual",
    name: "Virtual",
    route: () => ({ model, thinkingLevel: "off" }),
  });
  const result = await engine.dispatch({
    host,
    params: { task: "answer", model: "test-router/virtual" },
    toolCallId: "call",
    cohortId: "cohort",
  });
  assert.match(
    textOf(result) ?? "",
    /virtual model test-router\/virtual is not available to the child: virtual models are not inherited/,
  );
});

// specs/agent-tool.md#model-thinking
test("setting the key after a rejection allows the next call on the same engine", async (t) => {
  setEnvironment(t, keyName);
  const { host, engine } = await hostFixture(t, "env-config");
  const dispatch = (toolCallId: string) =>
    engine.dispatch({ host, params: { task: "answer" }, toolCallId, cohortId: toolCallId });
  assert.match(textOf(await dispatch("missing")) ?? "", /^Agent error: provider-not-configured: /);
  process.env[keyName] = "new-key";
  stream.setResponses([() => fauxAssistantMessage("answered after adding key")]);
  assert.equal(textOf(await dispatch("configured"))?.split("\n")[0], "answered after adding key");
});

// specs/agent-tool.md#resume
test("a waiting credential check revalidates a resume source another call claimed", async (t) => {
  setEnvironment(t, keyName, "fixture-key");
  const { host, engine, registry } = await hostFixture(t, "env-config");
  stream.setResponses([() => fauxAssistantMessage("original")]);
  await engine.dispatch({
    host,
    params: { task: "original" },
    toolCallId: "original",
    cohortId: "original",
  });
  const original = engine.registry.rows[0];
  assert.ok(original instanceof AgentTaskRow);
  const resume = must(original.sessionPath);
  const awaitCredential = deferred<void>();
  const checkStarted = deferred<void>();
  const live = registry.getAvailableOfType.bind(registry);
  let first = true;
  t.mock.method(
    registry,
    "getAvailableOfType",
    async (type: "chat", id: string, options?: { signal?: AbortSignal }) => {
      if (first) {
        first = false;
        checkStarted.resolve();
        await awaitCredential.promise;
      }
      return live(type, id, options);
    },
  );
  const started = deferred<void>();
  const reply = deferred<ReturnType<typeof fauxAssistantMessage>>();
  stream.setResponses([
    () => {
      started.resolve();
      return reply.promise;
    },
  ]);
  const continueSession = (toolCallId: string) =>
    engine.dispatch({
      host,
      params: { task: "continue", resume },
      toolCallId,
      cohortId: toolCallId,
    });
  const slow = continueSession("slow-check");
  await checkStarted.promise;
  const fast = continueSession("fast-check");
  await started.promise;
  awaitCredential.resolve();
  try {
    assert.match(
      textOf(await slow) ?? "",
      /^Agent error: session already has an in-flight dispatch: /,
    );
  } finally {
    reply.resolve(fauxAssistantMessage("continued"));
  }
  assert.equal(textOf(await fast)?.split("\n")[0], "continued");
});

// specs/agent-tool.md#resume
test("a waiting credential check consumes and continues from a resume another call settled meanwhile", async (t) => {
  setEnvironment(t, keyName, "fixture-key");
  const { host, engine, registry } = await hostFixture(t, "env-config");
  stream.setResponses([() => fauxAssistantMessage("original")]);
  await engine.dispatch({
    host,
    params: { task: "original" },
    toolCallId: "original",
    cohortId: "original",
  });
  const original = engine.registry.rows[0];
  assert.ok(original instanceof AgentTaskRow);
  const resume = must(original.sessionPath);
  const awaitCredential = deferred<void>();
  const checkStarted = deferred<void>();
  const live = registry.getAvailableOfType.bind(registry);
  let first = true;
  t.mock.method(
    registry,
    "getAvailableOfType",
    async (type: "chat", id: string, options?: { signal?: AbortSignal }) => {
      if (first) {
        first = false;
        checkStarted.resolve();
        await awaitCredential.promise;
      }
      return live(type, id, options);
    },
  );
  let otherConsumedAtStart: boolean | undefined;
  let systemPromptAtStart: string | undefined;
  stream.setResponses([
    () => fauxAssistantMessage("other"),
    (context) => {
      otherConsumedAtStart = must(engine.registry.rows[2]).consumed;
      systemPromptAtStart = context.messages
        .filter((message) => message.role === "system")
        .map((message) => JSON.stringify(message))
        .join("\n");
      return fauxAssistantMessage("continued");
    },
  ]);
  // Parallel calls of one turn share a cohort, so the settled call is not yet notified.
  const waiting = engine.dispatch({
    host,
    params: { task: "continue", resume },
    toolCallId: "waiting",
    cohortId: "turn",
  });
  await checkStarted.promise;
  const settled = deferred<void>();
  const unsubscribe = engine.registry.subscribe(() => {
    const other = engine.registry.rows[2];
    if (other !== undefined && other.status !== "running") settled.resolve();
  });
  t.after(unsubscribe);
  await engine.dispatch({
    host,
    params: { task: "other", resume, prompt: "OTHER AGENT PROMPT", background: true },
    toolCallId: "other",
    cohortId: "turn",
  });
  await settled.promise;
  assert.equal(must(engine.registry.rows[2]).status, "completed");
  awaitCredential.resolve();
  assert.equal(textOf(await waiting)?.split("\n")[0], "continued");
  assert.equal(otherConsumedAtStart, true);
  // The waiting call continues as the agent source the settled call recorded.
  assert.match(systemPromptAtStart ?? "", /OTHER AGENT PROMPT/);
});

// specs/agent-tool.md#model-thinking
test("a waiting credential check checks a resume's newly recorded model again", async (t) => {
  setEnvironment(t, keyName, "fixture-key");
  const { host, engine, registry, model } = await hostFixture(t, "env-config", {
    providerConfig: {
      ...configModel,
      apiKey: `$${keyName}`,
      models: [
        { id: "test-model", name: "Test model" },
        { id: "other-model", name: "Other model" },
      ],
    },
  });
  stream.setResponses([() => fauxAssistantMessage("original")]);
  await engine.dispatch({
    host,
    params: { task: "original" },
    toolCallId: "original",
    cohortId: "original",
  });
  const original = engine.registry.rows[0];
  assert.ok(original instanceof AgentTaskRow);
  const resume = must(original.sessionPath);
  // A continuation records a model other than the one the waiting call resolved.
  const other = must(
    registry
      .getAll()
      .find((candidate) => candidate.provider === model.provider && candidate.id !== model.id),
  );
  const awaitCredential = deferred<void>();
  const checkLanded = deferred<void>();
  const live = registry.getAvailableOfType.bind(registry);
  let heldFirst = true;
  t.mock.method(
    registry,
    "getAvailableOfType",
    async (type: "chat", id: string, options?: { signal?: AbortSignal }) => {
      const available = await live(type, id, options);
      if (heldFirst) {
        heldFirst = false;
        checkLanded.resolve();
        await awaitCredential.promise;
      }
      return available;
    },
  );
  const waiting = engine.dispatch({
    host,
    params: { task: "continue", resume },
    toolCallId: "waiting",
    cohortId: "waiting",
  });
  await checkLanded.promise;
  stream.setResponses([() => fauxAssistantMessage("competing")]);
  await engine.dispatch({
    host,
    params: { task: "competing", resume, model: `${other.provider}/${other.id}` },
    toolCallId: "competing",
    cohortId: "competing",
  });
  // The credentials the waiting call checked are gone by the time it looks again.
  delete process.env[keyName];
  awaitCredential.resolve();
  assert.equal(
    textOf(await waiting),
    `Agent error: provider-not-configured: no credentials for ${model.provider}; sign in with /login or set its API key`,
  );
});

for (const cause of ["kill", "registry end"]) {
  // specs/agent-tool.md#cancellation
  test(`${cause} during a background credential check cancels before any child starts`, async (t) => {
    const { engine, host, registry, warnings } = await hostFixture(t);
    const waiting = deferred<void>();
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
