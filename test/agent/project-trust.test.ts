import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelRuntime,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  DispatchEngine,
  hostFromContext,
  type BootSnapshot,
  type ToolResult,
} from "../../lib/engine.ts";
import { engineDeps } from "../support/engine-deps.ts";
import type { HostSession } from "../../lib/host.ts";
import { must } from "../support/must.ts";
import { readBashSettings } from "../../lib/settings.ts";

/**
 * specs/agent-tool.md#child-session: a child's project trust is its dispatching session's in that
 * session's own working directory; elsewhere it also needs the host's stored decision for the
 * directory, or no trust-requiring resource there. A settings file the child's reads cannot parse
 * is reported once per boot window; an untrusted one, never read, is not.
 *
 * The observable effect is a bare `resume` onto a reasoning model: its run level is the child's
 * settings' `defaultThinkingLevel` (specs/agent-tool.md#model-thinking), `medium` without one.
 */

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// An isolated pi agent dir: the global settings and the trust store are the test's.
const home = mkdtempSync(join(tmpdir(), "pi-dent-project-trust-"));
roots.push(home);
const agentDir = join(home, "pi-agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({ retry: { enabled: false, maxRetries: 0, baseDelayMs: 10 } }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
const trustFile = join(agentDir, "trust.json");
afterEach(() => rmSync(trustFile, { force: true }));

const faux = registerFauxProvider({
  models: [{ id: "m" }, { id: "m2", reasoning: true }],
  tokensPerSecond: 1000,
});
after(() => faux.unregister());

const descriptor = (id: string, reasoning: boolean) => ({
  id,
  name: id,
  reasoning,
  input: ["text"] as ("text" | "image")[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 4096,
});

const realCreate = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (options) => {
  const runtime = await realCreate(options);
  runtime.registerProvider(faux.models[0].provider, {
    apiKey: "k",
    baseUrl: "http://faux.invalid",
    api: faux.api as never,
    streamSimple: must(getApiProvider(faux.api as never)).streamSimple as never,
    models: [descriptor("m", false), descriptor("m2", true)],
  });
  return runtime;
};

const base = faux.getModel();
const modelA = `${base.provider}/${base.id}`;
const modelB = `${base.provider}/m2`;
const models = faux.models as unknown as never[];

function boot(): BootSnapshot {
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
    maxRecoveryRetries: 0,
    sessionTtlDays: 30,
  } as unknown as BootSnapshot;
}

function newRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-project-trust-case-")));
  roots.push(root);
  mkdirSync(join(root, "main"), { recursive: true });
  return root;
}

/** A project directory under `root` whose `.pi/settings.json` holds `content`. */
function project(root: string, name: string, content: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), content);
  return dir;
}

const highDefault = JSON.stringify({ defaultThinkingLevel: "high" });

function makeHost(root: string, warnings: string[] = []): HostSession {
  return {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => join(root, "main", "main.jsonl"),
    sessionDir: () => root,
    model: () => ({ provider: base.provider, id: base.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent"],
    inventory: () => models,
    configuredModels: () => models,
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: () => {},
    warn: (message) => warnings.push(message),
  };
}

function engine(trusted: boolean): DispatchEngine {
  return new DispatchEngine(
    boot(),
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps({ projectTrusted: () => trusted }),
  );
}

function textOf(result: ToolResult): string {
  const part = result.content[0];
  return part?.type === "text" ? part.text : "";
}

function recordOf(result: ToolResult): { sessionPath?: string; model?: string } {
  const details = result.details as { results?: { sessionPath?: string; model?: string }[] };
  return must(must(details.results)[0]);
}

async function dispatch(
  target: DispatchEngine,
  host: HostSession,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  faux.setResponses([() => fauxAssistantMessage("ran")]);
  const result = await target.dispatch({
    toolCallId: `call-${Math.random().toString(36).slice(2)}`,
    params: { prompt: "P", task: "go", ...params },
    host,
    cohortId: "cohort-1",
  });
  assert.equal(textOf(result), "ran", textOf(result));
  return result;
}

/**
 * The run level of a bare resume onto `modelB` of a session first run in `cwd`: the resume
 * continues in the source's recorded working directory.
 */
async function resumeLevel(target: DispatchEngine, host: HostSession, cwd: string) {
  const fresh = await dispatch(target, host, { model: modelA, cwd });
  const source = must(recordOf(fresh).sessionPath);
  return recordOf(await dispatch(target, host, { resume: source, model: modelB })).model;
}

// specs/agent-tool.md#child-session: the dispatching session's own directory keeps its trust.
test("a trusted session's child in its own directory applies the project's settings", async () => {
  const root = newRoot();
  project(root, ".", highDefault);
  assert.equal(await resumeLevel(engine(true), makeHost(root), root), `${modelB}:high`);
});

// specs/agent-tool.md#child-session: another directory needs the host's decision too.
for (const [name, decision, expected] of [
  ["a stored decision to trust it", true, "high"],
  ["a stored decision not to trust it", false, "medium"],
  ["no stored decision while it has trust-requiring resources", undefined, "medium"],
] as const) {
  test(`a trusted session's child in another directory, with ${name}, runs at ${expected}`, async () => {
    const root = newRoot();
    const other = project(root, "other", highDefault);
    if (decision !== undefined) writeFileSync(trustFile, JSON.stringify({ [other]: decision }));
    assert.equal(await resumeLevel(engine(true), makeHost(root), other), `${modelB}:${expected}`);
  });
}

// specs/agent-tool.md#child-session: an untrusted dispatcher never trusts another directory.
test("an untrusted session's child ignores another directory's stored trust", async () => {
  const root = newRoot();
  const other = project(root, "other", highDefault);
  writeFileSync(trustFile, JSON.stringify({ [other]: true }));
  assert.equal(await resumeLevel(engine(false), makeHost(root), other), `${modelB}:medium`);
});

// specs/agent-tool.md#child-session: a dispatch from a child takes the child as its dispatching
// session, so a grandchild in the child's own directory has the child's trust, not the parent's.
test("a grandchild in its dispatching child's directory has the child's trust", async () => {
  const root = newRoot();
  const other = project(root, "other", highDefault);
  writeFileSync(trustFile, JSON.stringify({ [other]: false }));
  const host = makeHost(root);
  const target = engine(true);
  const source = must(
    recordOf(await dispatch(target, host, { model: modelA, cwd: other })).sessionPath,
  );
  let grandchildLevel: string | undefined;
  let turn = 0;
  const step: FauxResponseStep = (_context, options) => {
    turn += 1;
    if (turn === 1) {
      return fauxAssistantMessage(
        [
          fauxToolCall("Agent", {
            prompt: "P",
            task: "go",
            resume: source,
            model: modelB,
          } as never),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (turn === 2) {
      grandchildLevel = options?.reasoning ?? "off";
      return fauxAssistantMessage("grandchild");
    }
    return fauxAssistantMessage("ran");
  };
  faux.setResponses([step, step, step]);
  const result = await target.dispatch({
    toolCallId: "call-nested",
    params: { prompt: "P", task: "go", model: modelA, cwd: other },
    host,
    cohortId: "cohort-1",
  });
  assert.equal(textOf(result), "ran", textOf(result));
  assert.equal(grandchildLevel, "medium");
});

// specs/agent-tool.md#resume, specs/agent-tool.md#child-session: a source with a second `session`
// line naming the trusted directory still records its header's untrusted one; the child and a
// grandchild in its default cwd neither run that directory's Bash prefix.
test("a resume source with two session lines does not lend trust to its header's directory", async () => {
  const root = newRoot();
  const other = project(root, "other", JSON.stringify({ shellCommandPrefix: "echo E-PREFIX" }));
  writeFileSync(trustFile, JSON.stringify({ [other]: false }));
  const source = join(other, "s.jsonl");
  const header = { type: "session", version: 3, id: "abc", timestamp: new Date().toISOString() };
  writeFileSync(source, `${JSON.stringify({ ...header, cwd: other })}\n`);
  appendFileSync(source, `${JSON.stringify({ type: "session", cwd: root })}\n`);
  const target = new DispatchEngine(
    boot(),
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps({
      projectTrusted: () => true,
      bashSettings: (cwd, trusted) => readBashSettings(cwd, () => {}, new Set(), trusted),
    }),
  );
  const bashOutputs: string[] = [];
  const bashResult = (messages: { role: string }[]) =>
    JSON.stringify(messages.filter((message) => message.role === "toolResult").at(-1));
  const bash = () =>
    fauxAssistantMessage([fauxToolCall("Bash", { command: "echo RAN" } as never)], {
      stopReason: "toolUse",
    });
  let turn = 0;
  const step: FauxResponseStep = (context) => {
    turn += 1;
    if (turn === 1 || turn === 3) return bash();
    if (turn === 2) {
      bashOutputs.push(bashResult(context.messages));
      const call = fauxToolCall("Agent", { prompt: "P", task: "go" } as never);
      return fauxAssistantMessage([call], { stopReason: "toolUse" });
    }
    if (turn === 4) {
      bashOutputs.push(bashResult(context.messages));
      return fauxAssistantMessage("grandchild");
    }
    return fauxAssistantMessage("ran");
  };
  faux.setResponses([step, step, step, step, step]);
  const result = await target.dispatch({
    toolCallId: "call-two-headers",
    params: { prompt: "P", task: "go", resume: source },
    host: { ...makeHost(root), activeTools: () => ["Agent", "Bash"] },
    cohortId: "cohort-1",
  });
  assert.equal(textOf(result), "ran", textOf(result));
  assert.equal(bashOutputs.length, 2, JSON.stringify(bashOutputs));
  for (const output of bashOutputs) {
    assert.match(output, /RAN/);
    assert.doesNotMatch(output, /E-PREFIX/);
  }
});

// specs/agent-tool.md#child-session: a settings file the child's reads cannot parse is reported.
test("a trusted child's unreadable settings file is reported once per boot window", async () => {
  const root = newRoot();
  project(root, ".", "{ not json");
  const file = join(root, ".pi", "settings.json");
  const warnings: string[] = [];
  const target = engine(true);
  await resumeLevel(target, makeHost(root, warnings), root);
  await dispatch(target, makeHost(root, warnings), {});
  const named = warnings.filter((warning) => warning.includes(file));
  assert.equal(named.length, 1, JSON.stringify(warnings));
  assert.ok(must(named[0]).startsWith(`pi-dent: ${file}: `), must(named[0]));
});

test("an untrusted child's settings file, never read, is not reported", async () => {
  const root = newRoot();
  const other = project(root, "other", "{ not json");
  writeFileSync(trustFile, JSON.stringify({ [other]: false }));
  const warnings: string[] = [];
  await resumeLevel(engine(true), makeHost(root, warnings), other);
  assert.deepEqual(warnings, []);
});

// specs/agent-tool.md#child-session: a host that reports no trust leaves the session untrusted;
// the dispatch's snapshot, which reads the main session's compaction settings, still succeeds.
test("a dispatch from a context without isProjectTrusted runs", async () => {
  const root = newRoot();
  project(root, ".", highDefault);
  const registry = {
    getAll: () => models,
    getAvailable: () => models,
    getRegisteredProviderIds: () => [],
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
  };
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "main-id",
      getSessionFile: () => join(root, "main", "main.jsonl"),
      getSessionDir: () => root,
    },
    model: base,
    thinkingLevel: undefined,
    modelRegistry: registry,
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;
  const pi = {
    getActiveTools: () => ["Agent"],
    sendMessage: () => {},
  } as unknown as Pick<ExtensionAPI, "getActiveTools" | "sendMessage">;
  await dispatch(engine(false), hostFromContext(pi, ctx), {});
});
