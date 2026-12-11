import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { DispatchEngine, type BootSnapshot } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { readBashSettings } from "../../lib/bash-tool.ts";
import { at, must } from "../support/must.ts";

/**
 * specs/bash-tool.md#execution-model: a settings file that cannot be read is reported once per boot
 * window per file, whichever session calls `Bash`. The extension instance passes its reporter
 * to the engine, so a child session's call reports it too.
 */

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-child-bash-settings-")));
process.env.TMPDIR = join(root, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

const agentDir = join(root, "pi-agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "k" } }));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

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

function makeHost(): HostSession {
  return {
    cwd: () => root,
    sessionId: () => "main-id",
    sessionFile: () => join(root, "main.jsonl"),
    sessionDir: () => root,
    model: () => ({ provider: model.provider, id: model.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent", "Bash"],
    inventory: () => [model as never],
    configuredModels: () => [model as never],
    contextWindow: () => 100000,
    compaction: () => undefined,
    notify: () => {},
  };
}

/** A child that calls `Bash` on its first turn and then answers. */
function scriptBash(): void {
  let turn = 0;
  const step: FauxResponseStep = () =>
    turn++ === 0
      ? fauxAssistantMessage([fauxToolCall("Bash", { command: "true" } as never)], {
          stopReason: "toolUse",
        })
      : fauxAssistantMessage("done");
  faux.setResponses([step, step, step, step]);
}

/** A directory whose `.pi/settings.json` cannot be parsed; returns the file's path. */
function brokenProject(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".pi"), { recursive: true });
  const file = join(dir, ".pi", "settings.json");
  writeFileSync(file, "{ not json");
  return file;
}

async function dispatchChild(engine: DispatchEngine, cwd: string): Promise<void> {
  const result = await engine.dispatch({
    toolCallId: `call-${Math.random().toString(36).slice(2)}`,
    params: { prompt: "P", task: "go", background: false, cwd },
    // The dispatcher's own directory, so the child keeps its trust (specs/agent-tool.md#child-session).
    host: { ...makeHost(), cwd: () => cwd },
    cohortId: "cohort-1",
  });
  assert.equal(result.isError, undefined);
}

test("a child session's Bash reports a settings file it cannot read, once per boot window", async () => {
  const cwd = join(root, "child-project");
  const settingsPath = brokenProject("child-project");
  const reported: string[] = [];
  const warned = new Set<string>();
  // The project is trusted, so its own settings file is read (specs/bash-tool.md#execution-model).
  const engine = new DispatchEngine(boot(), () => undefined, undefined, undefined, undefined, {
    bashSettings: (path, trusted) =>
      readBashSettings(path, (message) => reported.push(message), warned, trusted),
    projectTrusted: () => true,
  });

  scriptBash();
  await dispatchChild(engine, cwd);
  assert.equal(reported.length, 1, JSON.stringify(reported));
  assert.ok(at(reported, 0).startsWith(`${settingsPath}: `), at(reported, 0));

  // The same file of the same boot window is not reported by the next child session.
  scriptBash();
  await dispatchChild(engine, cwd);
  assert.equal(reported.length, 1, JSON.stringify(reported));
});

// --- specs/bash-tool.md#execution-model and specs/agent-tool.md#child-session: whose prefix applies ---

const globalPrefix = "echo GLOBAL-PREFIX";
const projectPrefix = "echo PROJECT-PREFIX";
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({ shellCommandPrefix: globalPrefix }),
);

/** A directory whose `.pi/settings.json` sets the project prefix. */
function prefixedProject(name: string): string {
  const dir = realpathSync(mkdtempSync(join(root, `${name}-`)));
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(
    join(dir, ".pi", "settings.json"),
    JSON.stringify({ shellCommandPrefix: projectPrefix }),
  );
  return dir;
}

/** Dispatch a child in `cwd` that calls `Bash` once; returns the text of that call's result. */
async function childBashOutput(
  engine: DispatchEngine,
  host: HostSession,
  cwd: string,
): Promise<string> {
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
  faux.setResponses([step, step]);
  const result = await engine.dispatch({
    toolCallId: `call-${Math.random().toString(36).slice(2)}`,
    params: { prompt: "P", task: "go", background: false, cwd },
    host,
    cohortId: "cohort-1",
  });
  assert.equal(result.isError, undefined);
  return output;
}

/** An engine wired as the extension instance wires it: the reader takes the trust it is given. */
function prefixEngine(trusted: boolean): DispatchEngine {
  return new DispatchEngine(boot(), () => undefined, undefined, undefined, undefined, {
    bashSettings: (path, projectTrusted) =>
      readBashSettings(path, () => {}, new Set(), projectTrusted),
    projectTrusted: () => trusted,
  });
}

test("an untrusted session's child Bash runs the global prefix, not its project's", async () => {
  const cwd = prefixedProject("untrusted");
  const host = { ...makeHost(), cwd: () => cwd };
  const output = await childBashOutput(prefixEngine(false), host, cwd);
  assert.match(output, /GLOBAL-PREFIX/);
  assert.doesNotMatch(output, /PROJECT-PREFIX/);
});

test("a trusted session's child Bash in its own directory runs the project's prefix", async () => {
  const cwd = prefixedProject("trusted");
  const host = { ...makeHost(), cwd: () => cwd };
  const output = await childBashOutput(prefixEngine(true), host, cwd);
  assert.match(output, /PROJECT-PREFIX/);
});

test("a trusted session's child Bash in an untrusted directory runs the global prefix", async () => {
  const cwd = prefixedProject("elsewhere");
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: false }));
  try {
    const output = await childBashOutput(prefixEngine(true), makeHost(), cwd);
    assert.match(output, /GLOBAL-PREFIX/);
    assert.doesNotMatch(output, /PROJECT-PREFIX/);
  } finally {
    rmSync(join(agentDir, "trust.json"), { force: true });
  }
});
