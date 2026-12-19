import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { enforceDisabledTools, hidingDisabled } from "../../lib/disabled.ts";
import { must } from "../support/must.ts";

const home = mkdtempSync(join(tmpdir(), "pi-dent-disabled-session-"));
after(() => rmSync(home, { recursive: true, force: true }));
const agentDir = join(home, "pi-agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
process.env.PI_CODING_AGENT_DIR = agentDir;

const faux = registerFauxProvider({ models: [{ id: "m" }], tokensPerSecond: 1000 });
after(() => faux.unregister());

/** The tool names a request declares: its transcript's tool additions less its removals. */
function declaredTools(messages: readonly unknown[]): string[] {
  const names = new Set<string>();
  const namesOf = (tools: unknown): string[] =>
    Array.isArray(tools)
      ? tools.flatMap((tool: { name?: unknown }) =>
          typeof tool.name === "string" ? [tool.name] : [],
        )
      : [];
  for (const message of messages as { toolsAdded?: unknown; toolsRemoved?: unknown }[]) {
    for (const name of namesOf(message.toolsRemoved)) names.delete(name);
    for (const name of namesOf(message.toolsAdded)) names.add(name);
  }
  return [...names].toSorted();
}

const text = (value: string) => ({
  content: [{ type: "text" as const, text: value }],
  details: {},
});

// specs/config-file.md#disabled-tools: a tool another extension activates during a run, as the
// host's tool_search does, stays undeclared while a tool pi-dent registers is active, and its
// call is blocked.
for (const hook of [true, false]) {
  test(`a disabled tool activated mid-run is ${hook ? "hidden" : "declared without the loadout hook"}`, async () => {
    const cwd = mkdtempSync(join(home, "cwd-"));
    const disabled = new Set(["Secret", "write"]);
    let ran = false;
    let api: ExtensionAPI | undefined;
    const extension = (pi: ExtensionAPI): void => {
      api = pi;
      const owner = {
        name: "Owner",
        label: "Owner",
        description: "A tool pi-dent registers",
        parameters: Type.Object({}),
        execute: async () => text("owner"),
      };
      pi.registerTool(hook ? hidingDisabled(owner, disabled) : owner);
      pi.registerTool({
        name: "Secret",
        label: "Secret",
        description: "A disabled deferred tool",
        parameters: Type.Object({}),
        exposure: "deferred",
        execute: async () => {
          ran = true;
          return text("secret");
        },
      });
      pi.registerTool({
        name: "Activate",
        label: "Activate",
        description: "Activates tools during the run",
        parameters: Type.Object({}),
        execute: async () => {
          pi.setActiveTools([...pi.getActiveTools(), "Secret", "write"]);
          return text("activated");
        },
      });
      enforceDisabledTools(pi, disabled);
    };
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: getAgentDir(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [extension],
      systemPrompt: "x",
    });
    await loader.reload();
    const runtime = await ModelRuntime.create({ refreshOnCreate: false });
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
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: runtime,
      model: faux.getModel(),
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager,
    });
    try {
      await session.bindExtensions({});
      const declared: string[][] = [];
      faux.setResponses([
        (context) => {
          declared.push(declaredTools(context.messages));
          return fauxAssistantMessage([fauxToolCall("Activate", {})], { stopReason: "toolUse" });
        },
        (context) => {
          declared.push(declaredTools(context.messages));
          return fauxAssistantMessage([fauxToolCall("Secret", {})], { stopReason: "toolUse" });
        },
        () => fauxAssistantMessage("done"),
      ]);
      await session.prompt("go");
      assert.ok(must(api).getActiveTools().includes("Secret"), "Secret is active after the run");
      assert.equal(declared[0]?.includes("write"), false, "before_agent_start removed write");
      assert.equal(declared[0]?.includes("Secret"), false);
      assert.deepEqual(declared.length, 2);
      assert.ok(declared[1]?.includes("Owner") && declared[1].includes("Activate"));
      assert.equal(declared[1]?.includes("Secret"), !hook);
      assert.equal(declared[1]?.includes("write"), !hook);
      assert.equal(ran, false, "the call is blocked either way");
    } finally {
      session.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
