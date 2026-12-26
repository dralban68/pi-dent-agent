import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { FleetCoordinator } from "../../lib/fleet.ts";
import { must } from "../support/must.ts";
import {
  declareGlobalPlugins,
  emptyBootSnapshot,
  loadIndexFactory,
  sandbox,
  type Sandbox,
} from "../support/index-host.ts";

/**
 * specs/fleet-tool.md#plugin-caller through the real host path: index.ts is loaded through jiti, a
 * real session runs with a faux model, and a plugin's `Script` run makes its Fleet calls through
 * the host's nested-call chain (specs/script-tool.md). Each test reads the sender the store kept.
 */

const SCRIPT = `
const out = [];
for (const call of input.calls) {
  if (call.sleep) { await new Promise((r) => setTimeout(r, call.sleep)); continue; }
  const r = await tools.Fleet(call.args);
  out.push(r.text);
}
return out;
`;

const factory = await loadIndexFactory();
const faux = registerFauxProvider({ models: [{ id: "m" }], tokensPerSecond: 100000 });
after(() => faux.unregister());

/** A model runtime that serves the faux provider (the host's own runtime is not under test). */
async function fauxRuntime(): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ refreshOnCreate: false } as never);
  runtime.registerProvider(faux.models[0]?.provider ?? "", {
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
  } as never);
  return runtime;
}

interface Run {
  box: Sandbox;
  session: AgentSession;
  /** The target session `sess-b`, registered on the same store by another boot window. */
  target: FleetCoordinator;
  dbPath: string;
}

/** Starts a real session in the sandbox with `acme` declared; `hookDelayMs` slows each Fleet result. */
async function startRun(box: Sandbox, hookDelayMs: number): Promise<Run> {
  const pluginRoot = join(box.root, "acme");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(
    join(pluginRoot, "plugin.json"),
    JSON.stringify({ name: "acme", description: "acme", version: "1.0.0" }),
  );
  writeFileSync(join(pluginRoot, "scripts", "run.ts"), SCRIPT);
  declareGlobalPlugins(box, { acme: { path: pluginRoot } });

  const dbPath = must(process.env.PI_DENT_FLEET_DB);
  const target = new FleetCoordinator(emptyBootSnapshot(box.project), {
    dbPath,
    bootId: "boot-target",
  });
  target.registerEndpoint(
    {
      sessionId: "sess-b",
      cwd: () => box.project,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {},
    },
    "idle",
  );

  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: box.project,
    agentDir: box.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "x",
    extensionFactories: [
      factory,
      (pi: ExtensionAPI) => {
        // Why: a slow result keeps a plugin's nested call open while the session's own turn runs.
        pi.on("tool_result", async (event) => {
          if (event.toolName === "Fleet" && hookDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, hookDelayMs));
          }
        });
      },
    ],
  } as never);
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: box.project,
    modelRuntime: await fauxRuntime(),
    model: faux.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(box.project),
    settingsManager,
  } as never);
  await session.bindExtensions({});
  return { box, session, target, dbPath };
}

async function finish(run: Run): Promise<void> {
  run.session.dispose();
  run.target.close();
  run.box.restore();
}

let shared: Promise<Run> | undefined;

/**
 * The file's one session (specs/fleet-tool.md#plugin-caller): index.ts keeps its boot window in
 * module state, so a second session in this process would reuse the first session's store.
 */
function sharedRun(): Promise<Run> {
  // Why: the hook delay gives the slow-hook case its open plugin call; it also slows the other cases' results.
  shared ??= startRun(sandbox(), 1500);
  return shared;
}

after(async () => {
  if (shared !== undefined) await finish(await shared);
});

/** The model's step that issues one tool call, then the steps that answer after it. */
function toolCallThenDone(name: string, args: Record<string, unknown>): FauxResponseStep[] {
  return [
    () => fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage("done"),
  ];
}

function pluginScript(
  calls: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { plugin: "acme", path: "scripts/run.ts", input: { calls }, ...extra };
}

function sendCall(body: string, target = "sess-b"): Record<string, unknown> {
  return { args: { action: "send", target, body } };
}

/** The sender the store kept for the row with `body`, once that row exists. */
async function senderOf(dbPath: string, body: string): Promise<string> {
  for (let i = 0; i < 500; i += 1) {
    const db = new DatabaseSync(dbPath);
    try {
      const row = db
        .prepare("SELECT sender_session_id FROM fleet_messages WHERE body = ?")
        .get(body);
      if (row !== undefined) return String(row.sender_session_id);
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no stored row with body ${body}`);
}

test("a foreground plugin Script run's send is stored as plugin:acme", async () => {
  const run = await sharedRun();
  faux.setResponses(toolCallThenDone("Script", pluginScript([sendCall("FG-1")])));
  await run.session.prompt("foreground");
  assert.equal(await senderOf(run.dbPath, "FG-1"), "plugin:acme");
});

test("a background plugin Script run that sends after its tool call returned is stored as plugin:acme", async () => {
  const run = await sharedRun();
  faux.setResponses(
    toolCallThenDone(
      "Script",
      pluginScript([{ sleep: 300 }, sendCall("BG-1")], { background: true }),
    ),
  );
  await run.session.prompt("background");
  assert.equal(await senderOf(run.dbPath, "BG-1"), "plugin:acme");
});

test("an inline Script run's send is stored as the session", async () => {
  const run = await sharedRun();
  faux.setResponses(
    toolCallThenDone("Script", { code: SCRIPT, input: { calls: [sendCall("IN-1")] } }),
  );
  await run.session.prompt("inline");
  assert.equal(await senderOf(run.dbPath, "IN-1"), run.session.sessionId);
});

test("a turn that a plugin's send starts, while that send is still open, sends as the session", async () => {
  const run = await sharedRun();
  const sessionId = run.session.sessionId;
  faux.setResponses([
    // The plugin's background run wakes the session itself, after its tool call has returned.
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall(
            "Script",
            pluginScript(
              [
                { sleep: 800 },
                {
                  args: {
                    action: "send",
                    target: sessionId,
                    body: "SLOW-wake",
                    deliver: "steer",
                  },
                },
              ],
              { background: true },
            ) as never,
          ),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("done"),
    // The woken turn's own Fleet call, made while the plugin's delayed send is still open.
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("Fleet", {
            action: "send",
            target: "sess-b",
            body: "SLOW-session-turn",
          } as never),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage("done"),
  ]);
  await run.session.prompt("slow hook");
  assert.equal(await senderOf(run.dbPath, "SLOW-wake"), "plugin:acme");
  assert.equal(await senderOf(run.dbPath, "SLOW-session-turn"), sessionId);
});
