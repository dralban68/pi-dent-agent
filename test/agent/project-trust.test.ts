import "../support/no-pi-dent-dir.ts";
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelRuntime,
  createEventBus,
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
  CHILD_TOOLS_EVENT,
  DispatchEngine,
  hostFromContext,
  type BootSnapshot,
  type ChildToolsEventPayload,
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
// An isolated home directory, so a recorded `~` names the test's directory.
const realHome = process.env.HOME;
mkdirSync(join(home, "home"));
const testHome = realpathSync(join(home, "home"));
process.env.HOME = testHome;
after(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
});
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

/** A resume source under `dir` holding `lines`, each a raw line. */
function sourceFile(dir: string, lines: readonly string[]): string {
  const file = join(dir, `s-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

const headerLine = (cwd: string, id = "abc") =>
  JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd });

const prefixed = JSON.stringify({ shellCommandPrefix: "echo E-PREFIX" });

/**
 * A trusted session's dispatch whose child runs `echo RAN` in Bash once, `beforeBash` running
 * first: the child's working directory as the child-tools payload reports it
 * (specs/agent-tool.md#child-tools-event), the Bash result, the child's session file and model
 * label. With `fails`, the dispatch is expected to fail with that text.
 */
async function observe(
  host: HostSession,
  params: Record<string, unknown>,
  { beforeBash = () => {}, fails }: { beforeBash?: () => void; fails?: RegExp } = {},
): Promise<{ cwd: string | undefined; bash: string; sessionPath?: string; model?: string }> {
  const payloads: ChildToolsEventPayload[] = [];
  const bus = createEventBus();
  bus.on(CHILD_TOOLS_EVENT, (data) => payloads.push(data as ChildToolsEventPayload));
  const target = new DispatchEngine(
    boot(),
    () => undefined,
    undefined,
    undefined,
    bus,
    engineDeps({
      projectTrusted: () => true,
      bashSettings: (cwd, trusted) => readBashSettings(cwd, () => {}, new Set(), trusted),
    }),
  );
  let bash = "";
  let turn = 0;
  const step: FauxResponseStep = (context) => {
    turn += 1;
    if (turn === 1) {
      beforeBash();
      const call = fauxToolCall("Bash", { command: "echo RAN" } as never);
      return fauxAssistantMessage([call], { stopReason: "toolUse" });
    }
    bash = JSON.stringify(context.messages.filter((message) => message.role === "toolResult"));
    return fauxAssistantMessage("ran");
  };
  faux.setResponses([step, step]);
  const result = await target.dispatch({
    toolCallId: `call-${Math.random().toString(36).slice(2)}`,
    params: { prompt: "P", task: "go", ...params },
    host: { ...host, activeTools: () => ["Agent", "Bash"] },
    cohortId: "cohort-1",
  });
  if (fails !== undefined) {
    assert.match(textOf(result), fails);
    return { cwd: payloads[0]?.cwd, bash, ...recordOf(result) };
  }
  assert.equal(textOf(result), "ran", textOf(result));
  assert.match(bash, /RAN/);
  return { cwd: payloads[0]?.cwd, bash, ...recordOf(result) };
}

// specs/agent-tool.md#child-session, specs/agent-tool.md#resume: a recorded `~/x` is the home
// directory's `x`, and trust is decided for it, not for a `~/x` under the process working directory.
test("a recorded ~/x runs in the home directory's x with that directory's trust", async () => {
  const root = newRoot();
  const name = `x-${Math.random().toString(36).slice(2)}`;
  const expanded = project(testHome, name, prefixed);
  const dispatcher = join(root, "~", name);
  mkdirSync(dispatcher, { recursive: true });
  const source = sourceFile(root, [headerLine(`~/${name}`)]);
  const previous = process.cwd();
  process.chdir(root);
  try {
    const seen = await observe({ ...makeHost(root), cwd: () => dispatcher }, { resume: source });
    assert.equal(seen.cwd, expanded);
    assert.doesNotMatch(seen.bash, /E-PREFIX/);
  } finally {
    process.chdir(previous);
  }
});

// specs/agent-tool.md#child-session: a symbolic link `cwd` is frozen as its real path, so
// retargeting the link after trust is decided changes neither the directory nor its settings.
test("a symbolic link cwd runs in its real path, whatever the link names later", async () => {
  const root = newRoot();
  const other = project(root, "other", prefixed);
  writeFileSync(trustFile, JSON.stringify({ [other]: false }));
  const link = join(root, "link");
  symlinkSync(root, link);
  const beforeBash = () => {
    rmSync(link);
    symlinkSync(other, link);
  };
  const seen = await observe(makeHost(root), { cwd: link }, { beforeBash });
  assert.equal(seen.cwd, root);
  assert.doesNotMatch(seen.bash, /E-PREFIX/);
  const header = JSON.parse(must(readFileSync(must(seen.sessionPath), "utf8").split("\n")[0]));
  assert.equal(header.cwd, root);
});

// specs/agent-tool.md#resume: the recorded working directory is the header's, the header being
// the first truthy JSON value when it is a session entry; the dispatcher runs in a third directory.
// The host refuses to open a source without a header, so there the plan's directory shows in the
// run level: the header's directory would apply its settings' `high`, the dispatcher's has none.
for (const [name, lines, expected] of [
  ["two session lines", (a: string, b: string) => [headerLine(a), headerLine(b, "def")], "a"],
  [
    "null, 0 and non-JSON lines before the header",
    (a: string) => ["null", "0", "not json", "", headerLine(a)],
    "a",
  ],
  [
    "a first truthy value that is no session header",
    (a: string) => [
      JSON.stringify({ type: "custom", customType: "other", data: {} }),
      headerLine(a),
    ],
    "dispatcher",
  ],
] as const) {
  test(`a resume source with ${name} runs in the ${expected === "a" ? "header's" : "dispatcher's"} directory`, async () => {
    const root = newRoot();
    const a = project(root, "a", highDefault);
    writeFileSync(trustFile, JSON.stringify({ [a]: true }));
    const b = join(root, "b");
    mkdirSync(b);
    const source = sourceFile(root, lines(a, b));
    if (expected === "a") {
      assert.equal((await observe(makeHost(root), { resume: source })).cwd, a);
      return;
    }
    const fails = /not a valid pi session/;
    const seen = await observe(makeHost(root), { resume: source, model: modelB }, { fails });
    assert.equal(seen.model, `${modelB}:medium`);
  });
}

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
