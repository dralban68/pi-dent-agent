import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { isolateTaskLedger } from "../support/task-ledger-env.ts";
import { must } from "../support/must.ts";

/**
 * specs/bash-tool.md#execution-model and specs/agent-tool.md#child-session: the extension instance
 * hands the engine a Bash settings reader that takes the trust of the calling session, so a child
 * dispatched into another directory reads that directory's settings file only when the child is
 * trusted: an untrusted child's `Bash` runs the global `shellCommandPrefix`, not the project's,
 * even though the dispatching main session is trusted. index.ts is loaded through jiti, and the
 * `Agent` tool it registers is called as the host calls it.
 */

const entryDir = fileURLToPath(new URL(".", import.meta.url));
const jiti = createJiti(import.meta.url);
const factory = (
  await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> | void }>(
    join(entryDir, "..", "..", "index.ts"),
  )
).default;

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface Stub {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>;
  active: string[];
}

function makeStub(registered: readonly string[] = []): Stub {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const stub: Stub = { pi: undefined as unknown as ExtensionAPI, handlers, tools, active: [] };
  stub.pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) =>
      tools.set(tool.name, tool),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerShortcut: () => {},
    // The main session's active tools: `Agent` gives the dispatch its authority
    // (specs/agent-tool.md#tools), and `Bash` is the child's shell tool.
    getActiveTools: () => stub.active,
    setActiveTools: (names: string[]) => {
      stub.active = names;
    },
    getAllTools: () => [...registered, ...tools.keys()].map((name) => ({ name })),
    getThinkingLevel: () => "off",
    sendMessage: () => {},
    sendUserMessage: async () => {},
    appendEntry: () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  return stub;
}

interface Sandbox {
  /** The main session's directory, which the host reports as trusted. */
  project: string;
  /** Another directory, whose stored trust is the decision the trust store holds. */
  elsewhere: string;
  agentDir: string;
  restore: () => void;
}

/** A throwaway home, project and other directory; the project is the process's own directory. */
function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-index-child-trust-")));
  const home = join(root, "home");
  const project = join(root, "project");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(elsewhere, ".pi"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const previous = {
    home: process.env.HOME,
    tmpdir: process.env.TMPDIR,
    agentDir: process.env.PI_CODING_AGENT_DIR,
    cwd: process.cwd(),
  };
  process.env.HOME = home;
  // pi's agent dir, so the global settings file and the trust store are the test's.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.TMPDIR = join(root, "tmp");
  const restoreLedger = isolateTaskLedger(root);
  process.chdir(project);
  return {
    project,
    elsewhere,
    agentDir,
    restore: () => {
      process.chdir(previous.cwd);
      restoreLedger();
      for (const [name, value] of [
        ["HOME", previous.home],
        ["TMPDIR", previous.tmpdir],
        ["PI_CODING_AGENT_DIR", previous.agentDir],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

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

function makeCtx(
  project: string,
  notify = (_message: string, _level: string) => {},
): ExtensionContext {
  return {
    cwd: project,
    mode: "print",
    hasUI: false,
    // The host reports its main session as trusted; the child's own trust is decided by
    // the engine (specs/agent-tool.md#child-session).
    isProjectTrusted: () => true,
    ui: {
      notify,
      setWidget: () => {},
      setStatus: () => {},
      custom: async () => undefined,
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => "child-trust-main",
      getEntries: () => [],
      getHeader: () => null,
      getSessionFile: () => join(project, "session.jsonl"),
      getSessionDir: () => project,
      getBranch: () => [],
      getLeafId: () => null,
      getSessionName: () => undefined,
    },
    model,
    thinkingLevel: undefined,
    modelRegistry: {
      getAll: () => [model],
      getAvailable: () => [model],
      getRegisteredProviderIds: () => [],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => undefined,
    },
    isIdle: () => true,
    abort: () => {},
    compact: () => {},
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
}

async function sessionStart(stub: Stub, ctx: ExtensionContext): Promise<void> {
  const handlers = stub.handlers.get("session_start") ?? [];
  assert.ok(handlers.length > 0, "a session_start handler is registered");
  for (const handler of handlers) await handler({ reason: "startup" }, ctx);
}

/** The boot window is cached on globalThis; a reload shutdown clears it for the next factory call. */
function clearBootWindow(stub: Stub): void {
  for (const handler of stub.handlers.get("session_shutdown") ?? []) handler({ reason: "reload" });
}

/** The `Bash` tool result text of a child that calls `Bash` once in `cwd` and then answers. */
async function childBash(
  stub: Stub,
  ctx: ExtensionContext,
  cwd: string,
): Promise<{ text: string; output: string }> {
  let output = "";
  let turn = 0;
  const step: FauxResponseStep = (context) => {
    if (turn++ === 0) {
      return fauxAssistantMessage([fauxToolCall("Bash", { command: "true" } as never)], {
        stopReason: "toolUse",
      });
    }
    output = JSON.stringify(context.messages.filter((message) => message.role === "toolResult"));
    return fauxAssistantMessage("done");
  };
  faux.setResponses([step, step, step, step]);
  const result = must(stub.tools.get("Agent")).execute(
    "agent-1",
    { prompt: "P", task: "go", cwd, background: false },
    undefined,
    undefined,
    ctx,
  ) as Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
  const settled = await result;
  assert.equal(settled.isError, undefined, settled.content[0]?.text ?? "");
  const first = settled.content[0];
  return { text: first?.type === "text" ? (first.text ?? "") : "", output };
}

// specs/config-file.md#disabled-tools
test("session start drops disabled tools, tool_call blocks them, and reload does not repeat the unknown-name warning", async () => {
  const box = sandbox();
  const registered = ["write", "Write", "codemode", "read", "Inactive"];
  const warnings: string[] = [];
  const ctx = makeCtx(box.project, (message, level) => {
    if (level === "warning" && message.includes("tools.disabled")) warnings.push(message);
  });
  const file = join(box.project, ".pi", "pi-dent", "pi-dent.conf");
  let stub = makeStub(registered);
  try {
    writeFileSync(
      file,
      '{"tools":{"disabled":["write","Fleet","codemode","Inactive","Future","Future","write*","*"]}}',
    );
    for (const reason of ["startup", "reload"] as const) {
      stub = makeStub(registered);
      stub.active = ["Fleet", "write", "Write", "read"];
      await factory(stub.pi);
      for (const handler of stub.handlers.get("session_start") ?? [])
        await handler({ reason }, ctx);
      assert.deepEqual(stub.active, ["Write", "read"]);
      const call = async (event: { toolName: string }) => {
        for (const handler of stub.handlers.get("tool_call") ?? []) {
          const result = await handler(event, ctx);
          if (result !== undefined) return result;
        }
      };
      assert.deepEqual(await call({ toolName: "write" }), {
        block: true,
        reason: 'Tool "write" is disabled by tools.disabled.',
      });
      assert.equal(await call({ toolName: "Write" }), undefined);
      assert.equal(await call({ toolName: "read" }), undefined, "* matches no other name");
      assert.deepEqual(await call({ toolName: "write*" }), {
        block: true,
        reason: 'Tool "write*" is disabled by tools.disabled.',
      });
      assert.deepEqual(await call({ toolName: "Future" }), {
        block: true,
        reason: 'Tool "Future" is disabled by tools.disabled.',
      });
      stub.active.push("write");
      const systemPromptOptions = { selectedTools: [...stub.active], sections: {} };
      for (const handler of stub.handlers.get("before_agent_start") ?? []) {
        await handler({ systemPromptOptions }, ctx);
      }
      assert.deepEqual(stub.active, ["Write", "read"]);
      assert.deepEqual(systemPromptOptions.selectedTools, ["Write", "read"]);
      for (const handler of stub.handlers.get("session_shutdown") ?? [])
        await handler({ reason: "reload" }, ctx);
    }
    assert.deepEqual(warnings, [
      `pi-dent: ${file}: tools.disabled: no registered tool named "Future", "write*", "*"`,
    ]);
  } finally {
    box.restore();
  }
});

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

type LoadoutHook = (loadout: unknown) => { hiddenDeclarations?: string[] } | undefined;

// specs/config-file.md#disabled-tools: every tool the extension registers carries the loadout
// hook, and the real host honours the one Script carries when Script is pi-dent's only tool.
test("every registered tool hides disabled declarations, and Script alone hides a mid-run activation", async () => {
  const box = sandbox();
  const file = join(box.project, ".pi", "pi-dent", "pi-dent.conf");
  try {
    writeFileSync(file, '{"tools":{"disabled":["Secret","write"]}}');
    const stub = makeStub();
    await factory(stub.pi);
    assert.ok(stub.tools.has("Script") && stub.tools.has("AskUserQuestion"));
    for (const [name, tool] of stub.tools) {
      const hook = (tool as { prepareLoadout?: LoadoutHook }).prepareLoadout;
      assert.ok(hook, `${name} carries the loadout hook`);
      assert.deepEqual(hook({ declared: [{ name }, { name: "write" }] })?.hiddenDeclarations, [
        "write",
      ]);
    }
    const script = must(stub.tools.get("Script")) as unknown as ToolDefinition;
    let ran = false;
    const text = (value: string) => ({
      content: [{ type: "text" as const, text: value }],
      details: {},
    });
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
        (pi) => {
          pi.registerTool(script);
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
        },
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: box.project,
      modelRuntime: await ModelRuntime.create({ refreshOnCreate: false }),
      model,
      tools: ["read", "Script", "Activate", "Secret", "write"],
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(box.project),
      settingsManager,
    });
    try {
      await session.bindExtensions({});
      session.setActiveToolsByName(["read", "Script", "Activate"]);
      const declared: string[][] = [];
      faux.setResponses([
        (context) => {
          declared.push(declaredTools(context.messages));
          return fauxAssistantMessage([fauxToolCall("Activate", {})], { stopReason: "toolUse" });
        },
        (context) => {
          declared.push(declaredTools(context.messages));
          return fauxAssistantMessage("done");
        },
      ]);
      await session.prompt("go");
      assert.ok(session.getActiveToolNames().includes("Secret"), "Secret was activated");
      assert.deepEqual(declared, [
        ["Activate", "Script", "read"],
        ["Activate", "Script", "read"],
      ]);
      assert.equal(ran, false);
    } finally {
      session.dispose();
    }
  } finally {
    box.restore();
  }
});

const GLOBAL_PREFIX = "echo GLOBAL-PREFIX";
const PROJECT_PREFIX = "echo PROJECT-PREFIX";

/**
 * A child dispatched into the other directory from the trusted main session; `decision` is the
 * host's stored trust for that directory. Returns the child's final text and its tool results.
 */
async function childInElsewhere(decision: boolean): Promise<{ text: string; output: string }> {
  const box = sandbox();
  const stub = makeStub();
  try {
    writeFileSync(
      join(box.agentDir, "settings.json"),
      JSON.stringify({
        shellCommandPrefix: GLOBAL_PREFIX,
        retry: { enabled: false, maxRetries: 0, baseDelayMs: 10 },
      }),
    );
    writeFileSync(
      join(box.elsewhere, ".pi", "settings.json"),
      JSON.stringify({ shellCommandPrefix: PROJECT_PREFIX }),
    );
    writeFileSync(join(box.agentDir, "trust.json"), JSON.stringify({ [box.elsewhere]: decision }));
    await factory(stub.pi);
    // `bash` is the built-in the extension deactivates; the main session's shell is `Bash`.
    stub.active = ["read", "Bash", "Agent"];
    const ctx = makeCtx(box.project);
    await sessionStart(stub, ctx);
    return await childBash(stub, ctx, box.elsewhere);
  } finally {
    clearBootWindow(stub);
    box.restore();
  }
}

// specs/bash-tool.md#execution-model: the child's trust decides whose prefix its `Bash` runs.
test("a trusted session's child in an untrusted directory runs the global prefix, not the directory's", async () => {
  const child = await childInElsewhere(false);
  assert.match(child.text, /done/, child.output);
  assert.match(child.output, /GLOBAL-PREFIX/);
  assert.doesNotMatch(child.output, /PROJECT-PREFIX/);
});

// The other side of the same wiring: the directory's own file applies once the child is trusted,
// so the assertion above reads a setting that has an effect (specs/agent-tool.md#child-session).
test("a trusted session's child in a trusted directory runs the directory's prefix", async () => {
  const child = await childInElsewhere(true);
  assert.match(child.text, /done/, child.output);
  assert.match(child.output, /PROJECT-PREFIX/);
  assert.doesNotMatch(child.output, /GLOBAL-PREFIX/);
});
