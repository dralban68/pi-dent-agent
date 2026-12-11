import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  DispatchEngine,
  agentsDirFor,
  type BootSnapshot,
  type ToolResult,
} from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { must } from "../support/must.ts";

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
    modelsPath: null,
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
  return { root, host, engine, model, registry, warnings };
}

function textOf(result: ToolResult): string | undefined {
  const content = result.content[0];
  return content?.type === "text" ? content.text : undefined;
}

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
