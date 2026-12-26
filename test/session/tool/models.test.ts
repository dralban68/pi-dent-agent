import assert from "node:assert/strict";
import "../../support/isolate-agent-dir.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BootSnapshot, ToolResult } from "../../../lib/engine.ts";
import { makeSessionTool } from "../../../lib/tools.ts";
import { must } from "../../support/must.ts";

async function sessionFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-session-models-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modelsPath = join(root, "models.json");
  const provider = {
    api: "openai-completions",
    baseUrl: "http://local.invalid/v1",
    models: [{ id: "model", name: "Model" }],
  };
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: Object.fromEntries(
        ["z-self", "unused", "a-agent", "m-class"].map((id) => [id, provider]),
      ),
    }),
  );
  const registry = new ModelRegistry(
    await ModelRuntime.create({
      modelsPath,
      authPath: join(root, "auth.json"),
      refreshOnCreate: false,
    }),
  );
  const agents = [
    {
      name: "worker",
      description: "Worker",
      model: "a-agent/model",
      source: "test",
      prompt: "work",
    },
  ];
  const boot: BootSnapshot = {
    cwd: root,
    config: {
      merged: { modelClasses: { worker: "m-class/model" } },
      layers: {},
      projectRoot: root,
      diagnostics: [],
      liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
    },
    agents,
    agentIndex: new Map(agents.map((agent) => [agent.name, agent])),
    skills: [],
    skillIndex: new Map(),
    plugins: [],
    pluginIndex: new Map(),
    diagnostics: [],
    maxRecoveryRetries: 0,
    sessionTtlDays: 30,
  };
  const model = must(registry.find("z-self", "model"));
  const ctx = {
    modelRegistry: registry,
    cwd: root,
    model,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => undefined },
  };
  const tool = makeSessionTool({ boot, hostProvider: () => undefined });
  const run = (): Promise<ToolResult> =>
    Reflect.apply(tool.execute, tool, ["call", {}, undefined, undefined, ctx]);
  return { registry, run };
}

// specs/session-tool.md#result
test("without guidance, Session marks only providers named by the current model, classes, or agents", async (t) => {
  const { registry, run } = await sessionFixture(t);
  const live = registry.getAvailableOfType.bind(registry);
  t.mock.method(registry, "getAvailableOfType", (type: "chat", id: string) => {
    if (id === "unused") throw new Error("Session must not probe an unrelated provider");
    return live(type, id);
  });
  const result = await run();
  assert.deepEqual(result.details.unconfiguredProviders, ["a-agent", "m-class", "z-self"]);
  const first = result.content[0];
  assert.equal(first?.type, "text");
  assert.doesNotMatch(first.text, /unused/);
});

for (const hasMissing of [true, false]) {
  // specs/session-tool.md#result
  test(`Session places credential warnings after ${hasMissing ? "sorted provider markers" : "model lines"}`, async (t) => {
    const { registry, run } = await sessionFixture(t);
    const live = registry.getAvailableOfType.bind(registry);
    t.mock.method(registry, "getAvailableOfType", (type: "chat", id: string) => {
      if (!hasMissing || id === "m-class") throw new Error("credential lookup failed");
      return live(type, id);
    });
    const result = await run();
    const first = result.content[0];
    assert.equal(first?.type, "text");
    const lines = first.text.split("\n");
    assert.deepEqual(
      lines.slice(lines.indexOf("models:"), lines.indexOf("modelClasses:") + 1),
      hasMissing
        ? [
            "models:",
            "unconfiguredProviders:",
            "a-agent (provider-not-configured)",
            "z-self (provider-not-configured)",
            "Could not check credentials for m-class: credential lookup failed",
            "modelClasses:",
          ]
        : [
            "models:",
            "Could not check credentials for a-agent: credential lookup failed",
            "Could not check credentials for m-class: credential lookup failed",
            "Could not check credentials for z-self: credential lookup failed",
            "modelClasses:",
          ],
    );
  });
}
