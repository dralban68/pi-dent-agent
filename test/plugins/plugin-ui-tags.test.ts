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
import { makeFixture } from "../bash-tool/support.ts";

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
  const host: HostSession = {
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
    notify: () => {},
  };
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
