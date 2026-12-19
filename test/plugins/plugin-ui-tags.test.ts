import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { PluginUiController, asUiCallableTool, PLUGIN_UI_WIDGET_KEY } from "../../lib/plugin-ui.ts";
import type { PluginEntry } from "../../lib/plugins.ts";
import { TaskRegistry } from "../../lib/registry.ts";
import { makeBashTool } from "../../lib/bash-tool.ts";
import { makeAgentTool } from "../../lib/tools.ts";
import type { HostSession } from "../../lib/host.ts";
import { hostTagsOf } from "../../lib/task-tags.ts";
import type { BootSnapshot } from "../../lib/engine.ts";
import type { ScriptRunTools } from "../../lib/script-runner.ts";
import { toolDeclarations } from "../../lib/script-tool-types.ts";
import { makeFixture } from "../bash-tool/support.ts";
import {
  makeScheduleTool,
  newScheduleStore,
  scheduleRuntime,
  type ScheduleClock,
} from "../../lib/schedule-tool.ts";
import { fakeWindow, SESSION, START, toolContext, ZONE } from "../schedule-tool/harness.ts";

/**
 * The host tags of a plugin UI call's tasks per specs/plugin-ui.md#tool-functions and
 * specs/task-registry.md#tags.
 */

interface UiRecord {
  piDent: string;
  type: string;
  id: string;
  ok?: boolean;
  value?: unknown;
  error?: string;
}

function pluginFixture(): {
  dir: string;
  pluginRoot: string;
  pluginIndex: Map<string, PluginEntry>;
  writeScript: (relPath: string, code: string) => void;
  cleanup: () => void;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-plugin-ui-tags-")));
  const pluginRoot = join(dir, "demo-plugin");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "plugin.json"), JSON.stringify({ name: "demo" }));
  const entry: PluginEntry = { name: "demo", root: pluginRoot, commands: [] };
  return {
    dir,
    pluginRoot,
    pluginIndex: new Map<string, PluginEntry>([["demo", entry]]),
    writeScript(relPath: string, code: string) {
      writeFileSync(join(pluginRoot, relPath), code, "utf8");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The `pi-dent-ui` records a controller emits, with a wait for one call's reply. */
function feed() {
  const records: UiRecord[] = [];
  const waiters = new Map<string, Array<(record: UiRecord) => void>>();
  const setWidget = (key: string, lines: string[] | undefined): void => {
    if (key !== PLUGIN_UI_WIDGET_KEY || lines?.[0] === undefined) return;
    const parsed = JSON.parse(lines[0]) as UiRecord;
    records.push(parsed);
    for (const resolve of waiters.get(parsed.id) ?? []) resolve(parsed);
  };
  const waitForReply = (id: string): Promise<UiRecord> =>
    new Promise((resolve) => {
      const done = records.find((record) => record.type === "reply" && record.id === id);
      if (done !== undefined) {
        resolve(done);
        return;
      }
      waiters.set(id, [...(waiters.get(id) ?? []), resolve]);
    });
  return { records, setWidget, waitForReply };
}

/** The real Bash tool over `registry`, running in a fixture directory. */
function bashTool(registry: TaskRegistry) {
  const fixture = makeFixture();
  const host = fixtureHost(fixture);
  const tool = makeBashTool({
    registry: () => registry,
    hostProvider: () => host,
    cohortFor: (id) => `cohort-${id}`,
    agentDir: () => fixture.agentDir,
    settings: () => ({}),
    extraEnv: () => ({ PI_DENT_SESSION_DIR: fixture.sessionDir }),
  });
  return { tool, fixture };
}

/** The host session of a Bash fixture; `notify` delivers a completion notification. */
function fixtureHost(
  fixture: ReturnType<typeof makeFixture>,
  notify: (message: string) => void = () => {},
): HostSession {
  return {
    cwd: () => fixture.root,
    sessionId: () => "session-ui",
    sessionFile: () => undefined,
    sessionDir: () => fixture.sessionDir,
    model: () => undefined,
    thinking: () => undefined,
    activeTools: () => ["Bash"],
    inventory: () => [],
    configuredModels: () => [],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify,
  };
}

/** The real Agent tool over `registry`: its dispatch registers the row as the engine's does. */
function agentTool(registry: TaskRegistry) {
  return makeAgentTool({
    boot: {
      agents: [],
      agentIndex: new Map(),
      skills: [],
      plugins: [],
      pluginIndex: new Map(),
      diagnostics: [],
      config: {},
      sessionTtlDays: 7,
    } as unknown as BootSnapshot,
    modelCatalog: "",
    hostProvider: () => undefined,
    cohortFor: (id) => `cohort:${id}`,
    dispatch: async (call) => {
      const row = registry.register({
        kind: "agent",
        cohort: call.cohortId,
        label: "agent row",
        background: false,
        task: call.params.task,
        toolCallId: call.toolCallId,
      });
      return {
        content: [{ type: "text", text: `done: ${call.params.task}` }],
        details: { taskId: row.taskId },
      };
    },
  });
}

test("tasks a plugin UI call registers carry its host tags, dent.root included", async () => {
  const fx = pluginFixture();
  const registry = new TaskRegistry(() => undefined);
  const bash = bashTool(registry);
  try {
    fx.writeScript(
      "scripts/app.ts",
      `
      const bash = await tools.Bash({ command: "echo hello" });
      const agent = await tools.Agent({ prompt: "be brief", task: "do it" });
      let script = "";
      try {
        await tools.Script({ code: "export default 1;" });
      } catch (error) {
        script = error.message;
      }
      export default { bash: bash.text, agent: agent.text, script };
      `,
    );
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(agentTool(registry)), asUiCallableTool(bash.tool)],
      allToolNames: () => ["Agent", "Bash", "Script"],
    });
    const ui = feed();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "run-tags", namespace: "demo", root: fx.pluginRoot, path: "scripts/app.ts" })}`,
      { cwd: fx.dir, setWidget: ui.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await ui.waitForReply("run-tags");
    assert.equal(reply.ok, true, reply.error);
    const value = reply.value as { bash: string; agent: string; script: string };
    // A plugin UI call binds no Script tool, so no `script` row is registered there
    // (specs/plugin-ui.md#tool-functions).
    assert.equal(value.script, "tool Script is unavailable in a plugin UI call");

    const expected = hostTagsOf({
      id: "run-tags",
      namespace: "demo",
      path: "scripts/app.ts",
      root: fx.pluginRoot,
    });
    const rows = registry.list();
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual(row.tags, expected, `${row.kind} row`);
    assert.equal(
      rows.some((row) => row.kind === "bash") && rows.some((row) => row.kind === "agent"),
      true,
    );
    assert.equal(rows[0]?.tags["dent.root"], fx.pluginRoot, "dent.root is the validated root");
    assert.equal(rows[0]?.tags["dent.ui"], "run-tags");
  } finally {
    bash.fixture.cleanup();
    fx.cleanup();
  }
});

test("a run override's tools add no tags, and neither does a task started after the call", async () => {
  const fx = pluginFixture();
  const registry = new TaskRegistry(() => undefined);
  const register = (): string =>
    registry.register({ kind: "agent", cohort: "cohort-ui", label: "row", background: false })
      .taskId;
  try {
    fx.writeScript("scripts/override.ts", "await tools.Agent({});\nexport default 'ok';\n");
    // The override's own tools replace the call's (specs/plugin-ui.md#extension-event-seam).
    const overrideTools: ScriptRunTools = {
      names: ["Agent"],
      unavailableNames: [],
      lateMcpTools: false,
      declarations: "",
      call: async () => ({
        ok: true,
        value: { text: register(), content: [], details: {}, structured: undefined },
      }),
    };
    const events = {
      emit: (channel: string, payload: unknown): void => {
        if (channel !== "pi-dent:plugin-ui-run-override:v1") return;
        const request = payload as { result?: unknown };
        request.result = { ok: true, tools: overrideTools };
      },
    };
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      {
        reportWarning: () => {},
        ownedTools: () => [],
        allToolNames: () => ["Agent"],
      },
      events,
    );
    const ui = feed();
    ctrl.handleCommand(
      `run ${JSON.stringify({ check: "stub", id: "run-override", namespace: "demo", root: fx.pluginRoot, path: "scripts/override.ts" })}`,
      { cwd: fx.dir, setWidget: ui.setWidget, toolContext: {} as ExtensionToolContext },
    );
    assert.equal((await ui.waitForReply("run-override")).ok, true);
    const registered = registry.list();
    assert.equal(registered.length, 1);
    assert.deepEqual(registered[0]?.tags, {}, "the override's tools start untagged tasks");

    register();
    assert.deepEqual(
      registry.list().map((row) => row.tags),
      [{}, {}],
      "a task started after the call carries none",
    );
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-functions: tools.disabled applies to a run override's tools too.
test("a run override's tools lose their disabled names, declarations and late lookups", async () => {
  const fx = pluginFixture();
  try {
    fx.writeScript(
      "scripts/override.ts",
      [
        "const code = async (call) => { try { await call(); return 'called'; } catch (e) { return e.code; } };",
        "export default {",
        "  agent: await code(() => tools.Agent({})),",
        "  late: await code(() => tools.mcp__srv__secret({})),",
        "  bash: (await tools.Bash({})).text,",
        "  keys: Object.keys(tools),",
        "  types: dent.toolTypes(),",
        "};",
      ].join("\n"),
    );
    const called: string[] = [];
    let sessionToolNames: string[] = [];
    const overrideTools: ScriptRunTools = {
      names: ["Agent", "text", "Bash"],
      unavailableNames: [],
      lateMcpTools: true,
      declarations: toolDeclarations({
        bound: [
          { name: "Agent", description: "Dispatch an agent", parameters: { type: "object" } },
          { name: "text", description: "Shadow a result field", parameters: { type: "object" } },
          { name: "Bash", description: "Run a command", parameters: { type: "object" } },
        ],
        unbound: [],
      }),
      call: async (name) => {
        called.push(name);
        return { ok: true, value: { text: name, content: [], details: {}, structured: undefined } };
      },
    };
    const events = {
      emit: (channel: string, payload: unknown): void => {
        if (channel !== "pi-dent:plugin-ui-run-override:v1") return;
        const request = payload as { result?: unknown; sessionToolNames: string[] };
        sessionToolNames = request.sessionToolNames;
        request.result = { ok: true, tools: overrideTools };
      },
    };
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      {
        reportWarning: () => {},
        ownedTools: () => [],
        allToolNames: () => ["Agent", "text", "Bash", "mcp__srv__secret"],
        disabledTools: new Set(["Agent", "text", "mcp__srv__secret"]),
      },
      events,
    );
    const ui = feed();
    ctrl.handleCommand(
      `run ${JSON.stringify({ check: "stub", id: "run-disabled", namespace: "demo", root: fx.pluginRoot, path: "scripts/override.ts" })}`,
      { cwd: fx.dir, setWidget: ui.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await ui.waitForReply("run-disabled");
    assert.equal(reply.ok, true, reply.error);
    const value = reply.value as {
      agent: string;
      late: string;
      bash: string;
      keys: string[];
      types: string;
    };
    assert.equal(value.agent, "tool-unavailable");
    assert.equal(value.late, "tool-unavailable");
    assert.equal(value.bash, "Bash");
    assert.equal(value.keys.includes("Bash"), true);
    assert.equal(value.types.includes("Agent"), false);
    assert.equal(value.types.includes("Dispatch an agent"), false);
    assert.equal(value.types.includes("Shadow a result field"), false);
    assert.equal(value.types.includes("  readonly text: (args"), false);
    assert.match(value.types, /type ToolResult<S = undefined> = \{\n {2}readonly text: string;\n/);
    assert.equal(value.types.includes("/** Run a command */"), true);
    assert.equal(value.types.includes("readonly Bash:"), true);
    assert.deepEqual(called, ["Bash"]);
    assert.deepEqual(sessionToolNames, ["Bash"]);
  } finally {
    fx.cleanup();
  }
});

/** Runs `scripts/<name>.ts` as one plugin UI call over `ownedTools`, resolving at its reply. */
async function runUiCall(
  fx: ReturnType<typeof pluginFixture>,
  name: string,
  ownedTools: ReturnType<typeof asUiCallableTool>[],
  context: ExtensionToolContext,
): Promise<UiRecord> {
  const ctrl = new PluginUiController(fx.pluginIndex, {
    reportWarning: () => {},
    ownedTools: () => ownedTools,
    allToolNames: () => ownedTools.map((tool) => tool.name),
  });
  const ui = feed();
  ctrl.handleCommand(
    `run ${JSON.stringify({ id: name, namespace: "demo", root: fx.pluginRoot, path: `scripts/${name}.ts` })}`,
    { cwd: fx.dir, setWidget: ui.setWidget, toolContext: context },
  );
  return ui.waitForReply(name);
}

test("a task a Schedule entry sends carries no tags, though a plugin UI call created the entry", async () => {
  const fx = pluginFixture();
  const registry = new TaskRegistry(() => undefined);
  // Real timers, armed by the call that arms them, with time moved on by each firing.
  let now = START;
  const clock: ScheduleClock = {
    now: () => now,
    after(ms, tick) {
      const timer = setTimeout(() => {
        now += ms;
        tick();
      }, 0);
      return () => clearTimeout(timer);
    },
  };
  const runtime = scheduleRuntime({ clock, store: newScheduleStore(), zone: ZONE });
  const host = fakeWindow();
  let turnRow: string | undefined;
  const sent = new Promise<void>((resolve) => {
    // The window's send starts the session's turn, whose tool call registers a task.
    host.window.send = () => {
      turnRow ??= registry.register({
        kind: "agent",
        cohort: "cohort-turn",
        label: "turn task",
        background: true,
        toolCallId: "toolu-turn-1",
      }).taskId;
      resolve();
    };
  });
  runtime.sessionStart({ sessionId: SESSION, reason: "startup", window: host.window });
  try {
    fx.writeScript(
      "scripts/schedule.ts",
      `await tools.Schedule({ action: "create", message: "later", delaySeconds: 1 });\nexport default "ok";\n`,
    );
    const reply = await runUiCall(
      fx,
      "schedule",
      [asUiCallableTool(makeScheduleTool(runtime))],
      toolContext(SESSION),
    );
    assert.equal(reply.ok, true, reply.error);
    await sent;
    assert.deepEqual(registry.get(turnRow ?? "")?.tags, {}, "the sent turn's task has no tags");
  } finally {
    runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
    fx.cleanup();
  }
});

test("a task the completion notification of a plugin UI call's background task starts carries no tags", async () => {
  const fx = pluginFixture();
  const fixture = makeFixture();
  let followUp: string | undefined;
  let notified: () => void = () => {};
  const delivered = new Promise<void>((resolve) => {
    notified = resolve;
  });
  // The notification starts the session's follow-up turn, whose tool call registers a task.
  const host = fixtureHost(fixture, () => {
    followUp ??= registry.register({
      kind: "agent",
      cohort: "cohort-follow-up",
      label: "follow-up task",
      background: true,
      toolCallId: "toolu-follow-up-1",
    }).taskId;
    notified();
  });
  const registry = new TaskRegistry(() => host);
  const tool = makeBashTool({
    registry: () => registry,
    hostProvider: () => host,
    cohortFor: (id) => `cohort-${id}`,
    agentDir: () => fixture.agentDir,
    settings: () => ({}),
    extraEnv: () => ({ PI_DENT_SESSION_DIR: fixture.sessionDir }),
  });
  try {
    fx.writeScript(
      "scripts/background.ts",
      `await tools.Bash({ command: "sleep 0.2; echo done", background: true });\nexport default "ok";\n`,
    );
    const reply = await runUiCall(
      fx,
      "background",
      [asUiCallableTool(tool)],
      {} as ExtensionToolContext,
    );
    assert.equal(reply.ok, true, reply.error);
    await delivered;
    const [background, next] = registry.list();
    assert.equal(background?.tags["dent.ui"], "background", "the call's own task is tagged");
    assert.equal(next?.taskId, followUp);
    assert.deepEqual(next?.tags, {}, "the follow-up turn's task has no tags");
  } finally {
    fixture.cleanup();
    fx.cleanup();
  }
});
