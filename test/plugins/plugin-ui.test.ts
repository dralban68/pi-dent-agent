import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Type } from "typebox";
import { defineTool, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  asUiCallableTool,
  PLUGIN_CATALOG_EVENT,
  PLUGIN_UI_CANCEL_TAG_EVENT,
  PLUGIN_UI_PAYLOAD_CAP_BYTES,
  PLUGIN_UI_PROTOCOL,
  PLUGIN_UI_RUN_OVERRIDE_EVENT,
  PLUGIN_UI_WIDGET_KEY,
  PluginUiController,
  type PluginCatalogEventPayload,
  type PluginUiRunOverrideRequest,
} from "../../lib/plugin-ui.ts";
import { toolDeclarations } from "../../lib/script-tool-types.ts";
import { makeAgentTool } from "../../lib/tools.ts";
import type { BootSnapshot } from "../../lib/engine.ts";
import {
  type FreshPluginCatalog,
  type PluginEntry,
  type LivePluginCatalog,
  readFreshPluginCatalog,
} from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";
import { runScript } from "../../lib/script-runner.ts";
import { pluginStatePaths } from "../../lib/plugin-state.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";
import { must } from "../support/must.ts";
import piDentExtension from "../../index.ts";

interface WidgetEvent {
  key: string;
  lines: string[] | undefined;
}

interface ParsedUiRecord {
  piDent: string;
  type: "message" | "reply";
  id: string;
  data?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: string;
}

function makePluginFixture(): {
  dir: string;
  pluginRoot: string;
  pluginIndex: Map<string, PluginEntry>;
  writeScript: (relPath: string, code: string) => void;
  cleanup: () => void;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-plugin-ui-")));
  const pluginRoot = join(dir, "demo-plugin");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "plugin.json"), JSON.stringify({ name: "demo" }));
  const entry: PluginEntry = { name: "demo", root: pluginRoot, commands: [] };
  const pluginIndex = new Map<string, PluginEntry>([["demo", entry]]);
  return {
    dir,
    pluginRoot,
    pluginIndex,
    writeScript(relPath: string, code: string) {
      const full = join(pluginRoot, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, code, "utf8");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFeedCollector() {
  const events: WidgetEvent[] = [];
  const records: ParsedUiRecord[] = [];
  const replyWaiters = new Map<string, Array<(record: ParsedUiRecord) => void>>();
  const msgWaiters = new Map<string, Array<(record: ParsedUiRecord) => void>>();

  const setWidget = (key: string, lines: string[] | undefined): void => {
    events.push({ key, lines });
    if (key !== PLUGIN_UI_WIDGET_KEY || !lines || lines.length !== 1 || lines[0] === undefined) {
      return;
    }
    const parsed = JSON.parse(lines[0]) as ParsedUiRecord;
    records.push(parsed);
    const map = parsed.type === "reply" ? replyWaiters : msgWaiters;
    const pending = map.get(parsed.id);
    if (pending) {
      map.delete(parsed.id);
      for (const resolve of pending) resolve(parsed);
    }
  };

  const waitForReply = (id: string): Promise<ParsedUiRecord> => {
    const existing = records.find((r) => r.type === "reply" && r.id === id);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const list = replyWaiters.get(id) ?? [];
      list.push(resolve);
      replyWaiters.set(id, list);
    });
  };

  const waitForNextReply = (id: string): Promise<ParsedUiRecord> =>
    new Promise((resolve) => {
      const list = replyWaiters.get(id) ?? [];
      list.push(resolve);
      replyWaiters.set(id, list);
    });

  const waitForMessage = (id: string): Promise<ParsedUiRecord> => {
    const existing = records.find((r) => r.type === "message" && r.id === id);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const list = msgWaiters.get(id) ?? [];
      list.push(resolve);
      msgWaiters.set(id, list);
    });
  };

  return { events, records, setWidget, waitForReply, waitForNextReply, waitForMessage };
}

/**
 * The environment a boot or a configuration read consults (lib/config.ts, lib/engine.ts,
 * lib/feeds.ts): the layers' home, the `PI_DENT_*` overrides that produce diagnostics when
 * malformed, and the feeds switch.
 */
const CONFIG_ENV_KEYS = [
  "HOME",
  "PI_DENT_BUNDLED_CONF",
  "PI_DENT_AGENT_IDLE_TIMEOUT_MS",
  "PI_DENT_AGENT_ABSOLUTE_TIMEOUT_MS",
  "PI_DENT_AGENT_RECOVERY_MAX_RETRIES",
  "PI_DENT_SESSION_TTL_DAYS",
  "PI_DENT_FEEDS",
] as const;

/**
 * Runs `fn` with the configuration read's environment set to `home` and no `PI_DENT_*` override, so a
 * boot and a late read see the temporary layers only (specs/plugin.md#live-catalog), and
 * restores it afterwards.
 */
async function withConfigEnvironment<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const saved = CONFIG_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.HOME = home;
  for (const key of CONFIG_ENV_KEYS) {
    if (key !== "HOME") delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Runs `fn` in `dir` as the process working directory, so a boot window opened inside it reads the
 * layers of that directory, and restores the previous one afterwards.
 */
async function withProjectDirectory<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(saved);
  }
}

/** A temporary directory whose `home` holds an empty global layer and whose `project` is a boot cwd without layers. */
function makeEnvironmentRoot(prefix: string): { root: string; home: string; project: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project };
}

// The boot window the file's first extension-level test opens serves the later extension-level
// tests, so its project is removed by this file-level hook, not when that test ends.
const bootWindowRootHolder: {
  root: string | undefined;
  home: string | undefined;
  project: string | undefined;
} = { root: undefined, home: undefined, project: undefined };
after(() => {
  if (bootWindowRootHolder.root !== undefined) {
    rmSync(bootWindowRootHolder.root, { recursive: true, force: true });
  }
});

/** A plugin directory `dir` in `parent` declaring the namespace `name` (default: `dir`), with an empty `scripts` folder. */
function makePluginDir(parent: string, dir: string, name = dir): PluginEntry {
  const root = join(parent, dir);
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "plugin.json"), JSON.stringify({ name }));
  return { name, root, commands: [] };
}

interface LateReadStub {
  admission: LivePluginCatalog;
  /** How many times the controller asked for a late configuration read. */
  reads: number;
  /** The diagnostics the controller passed to the diagnostic reporter. */
  reported: Diagnostic[];
}

/**
 * A live catalog over `pluginIndex` whose late read answers `answer` with the read's 0-based index
 * (specs/plugin.md#live-catalog).
 */
function makeLateRead(
  pluginIndex: ReadonlyMap<string, PluginEntry>,
  answer: (index: number) => FreshPluginCatalog,
): LateReadStub {
  const stub: LateReadStub = {
    reads: 0,
    reported: [],
    admission: livePluginCatalog({
      pluginIndex,
      cwd: "/late-cwd",
      read: () => {
        const index = stub.reads;
        stub.reads += 1;
        return answer(index);
      },
      reportDiagnostic: (diagnostic) => stub.reported.push(diagnostic),
    }),
  };
  return stub;
}

// specs/plugin-ui.md#extension-event-seam: the catalog event answers the boot entries plus the
// plugins a fresh read resolves after boot, not the boot snapshot alone. A boot window is
// process-wide and the file's first boot opens it (specs/config-file.md#snapshot), so this test
// opens it in its own project and keeps that project until the file ends, for the later boots.
test("lists a plugin a configuration layer declares after boot on the catalog event", async () => {
  const env = makeEnvironmentRoot("pi-dent-plugin-catalog-late-");
  bootWindowRootHolder.root = env.root;
  bootWindowRootHolder.home = env.home;
  bootWindowRootHolder.project = env.project;
  await withConfigEnvironment(env.home, () =>
    withProjectDirectory(env.project, async () => {
      const listeners = new Map<string, Array<(data: unknown) => void>>();
      const piStub = {
        events: {
          on(channel: string, fn: (data: unknown) => void) {
            const list = listeners.get(channel) ?? [];
            list.push(fn);
            listeners.set(channel, list);
          },
          emit(channel: string, data: unknown) {
            for (const fn of listeners.get(channel) ?? []) fn(data);
          },
        },
        registerCommand() {},
        registerTool() {},
        registerShortcut() {},
        registerMessageRenderer() {},
        registerEntryRenderer() {},
        on() {},
        getActiveTools: () => [],
        getAllTools: () => [],
        setActiveTools() {},
        sendMessage() {},
        sendUserMessage() {},
        appendEntry() {},
      };

      // The boot window opens with no plugin declared.
      piDentExtension(piStub as never);

      const layerDir = join(env.project, ".pi", "pi-dent");
      mkdirSync(layerDir, { recursive: true });
      writeFileSync(
        join(layerDir, "pi-dent.conf"),
        JSON.stringify({ plugins: { late: { path: "../../late-plugin" } } }),
      );
      const late = makePluginDir(env.project, "late-plugin", "late");

      const payload: PluginCatalogEventPayload = {};
      piStub.events.emit(PLUGIN_CATALOG_EVENT, payload);
      assert.deepEqual(payload.plugins, [{ namespace: "late", root: late.root }]);
    }),
  );
});

/**
 * The extension context a booted extension's `session_start` receives, so its Script tool has a live
 * host session (lib/engine.ts `hostFromContext`).
 */
function makeExtensionContext(cwd: string): unknown {
  const sessionId = "live-catalog-session";
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      setFooter() {},
      theme: { fg: (text: string) => text },
      custom: async () => {},
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getHeader: () => ({ type: "session", id: sessionId, timestamp: "2026-03-01T10:00:00.000Z" }),
      getSessionFile: () => join(cwd, `${sessionId}.jsonl`),
      getSessionDir: () => join(cwd, sessionId),
      getBranch: () => [],
      getLeafId: () => null,
      getSessionName: () => undefined,
    },
    thinkingLevel: undefined,
    model: undefined,
    modelRegistry: { getAll: () => [], getAvailable: () => [] },
    isIdle: () => true,
    abort() {},
    compact() {},
    getContextUsage: () => undefined,
    isProjectTrusted: () => false,
  };
}

// specs/plugin.md#live-catalog: index.ts wires one live catalog into every plugin surface of
// an extension instance, so a plugin a layer declares after boot is served by its Script tool, its
// catalog event and its `run`, through the real constructor call sites.
test("one live catalog serves Script, the catalog event and run of one extension instance", async () => {
  // The boot window is process-wide (specs/config-file.md#snapshot): the project this file's first
  // extension-level test booted in when it ran, else this test's own, which it then boots in.
  const env = makeEnvironmentRoot("pi-dent-plugin-catalog-wiring-");
  const bootProject = bootWindowRootHolder.project ?? env.project;
  if (bootWindowRootHolder.project === undefined) bootWindowRootHolder.root = env.root;
  const handlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const piStub = {
    on(event: string, handler: (event?: unknown, ctx?: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, options);
    },
    events: {
      on(channel: string, fn: (data: unknown) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), fn]);
      },
      emit(channel: string, data: unknown) {
        for (const fn of listeners.get(channel) ?? []) fn(data);
      },
    },
    registerShortcut() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
  };

  await withConfigEnvironment(env.home, () =>
    withProjectDirectory(bootProject, async () => {
      piDentExtension(piStub as never);
      const ctx = makeExtensionContext(bootProject);
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ reason: "startup" }, ctx);
      }

      // A layer declares the plugin after boot, with a script of its own, beside what it declared
      // already.
      const plugin = makePluginDir(bootProject, "live-plugin", "live");
      writeFileSync(join(plugin.root, "scripts", "run.ts"), `export default "live";`);
      const layerDir = join(bootProject, ".pi", "pi-dent");
      mkdirSync(layerDir, { recursive: true });
      const existing = existsSync(join(layerDir, "pi-dent.conf"))
        ? (JSON.parse(readFileSync(join(layerDir, "pi-dent.conf"), "utf8")) as {
            plugins?: Record<string, unknown>;
          })
        : {};
      writeFileSync(
        join(layerDir, "pi-dent.conf"),
        JSON.stringify({
          ...existing,
          plugins: { ...existing.plugins, live: { path: "../../live-plugin" } },
        }),
      );

      // Script resolves it from a late read and runs the script.
      const script = (await must(tools.get("Script")).execute(
        "call-1",
        { plugin: "live", path: "scripts/run.ts" },
        undefined,
        undefined,
        ctx,
      )) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
        details?: { returnValue?: unknown };
      };
      assert.equal(script.isError, undefined, script.content[0]?.text);
      assert.equal(script.details?.returnValue, "live");

      // The catalog event lists the same plugin.
      const payload: PluginCatalogEventPayload = {};
      piStub.events.emit(PLUGIN_CATALOG_EVENT, payload);
      assert.ok(
        payload.plugins?.some((entry) => entry.namespace === "live" && entry.root === plugin.root),
        JSON.stringify(payload.plugins),
      );

      // The layer no longer declares the plugin, so each surface still resolving it can only do so
      // from the one entry the instance remembered (specs/plugin.md#live-catalog): a catalog of its
      // own would read again and find nothing.
      writeFileSync(join(layerDir, "pi-dent.conf"), JSON.stringify(existing));
      writeFileSync(join(plugin.root, "README.md"), "live readme\n");

      // `run` resolves it through the same store.
      const feed = makeFeedCollector();
      await must(commands.get("dent-ui")).handler(
        `run ${JSON.stringify({ id: "w1", namespace: "live", root: plugin.root, path: "scripts/run.ts" })}`,
        { mode: "rpc", cwd: bootProject, ui: { setWidget: feed.setWidget } },
      );
      const reply = await feed.waitForReply("w1");
      assert.equal(reply.ok, true, reply.error);
      assert.equal(reply.value, "live");

      // The Plugin tool resolves it from the entry Script's read remembered.
      const read = (await must(tools.get("Plugin")).execute(
        "call-2",
        { plugin: "live", path: "README.md" },
        undefined,
        undefined,
        ctx,
      )) as { isError?: boolean; content: Array<{ text?: string }> };
      assert.equal(read.isError, undefined, read.content[0]?.text);
      assert.equal(read.content[0]?.text, "live readme\n");
    }),
  );
});

test("validates run payloads, namespace, root, path, missing file, and duplicate active id", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript("scripts/hold.ts", "await new Promise((r) => setTimeout(r, 60_000));");
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };

    // Malformed payloads or missing id emit nothing.
    ctrl.handleCommand("run not-json", ctx);
    ctrl.handleCommand("run {}", ctx);
    ctrl.handleCommand('run {"id":""}', ctx);
    ctrl.handleCommand("unknown {}", ctx);
    assert.equal(feed.events.length, 0);

    // Unknown namespace
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r1", namespace: "missing", root: fx.pluginRoot, path: "scripts/hold.ts", data: null })}`,
      ctx,
    );
    const r1 = await feed.waitForReply("r1");
    assert.equal(r1.piDent, PLUGIN_UI_PROTOCOL);
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'Plugin "missing" not found in the configuration');

    // Root mismatch
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r2", namespace: "demo", root: `${fx.pluginRoot}-other`, path: "scripts/hold.ts", data: null })}`,
      ctx,
    );
    const r2 = await feed.waitForReply("r2");
    assert.equal(r2.ok, false);
    assert.match(r2.error ?? "", /root mismatch/i);

    // Invalid script path (outside scripts/ and traversal)
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r3", namespace: "demo", root: fx.pluginRoot, path: "other/x.ts", data: null })}`,
      ctx,
    );
    const r3 = await feed.waitForReply("r3");
    assert.equal(r3.ok, false);

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r4", namespace: "demo", root: fx.pluginRoot, path: "scripts/../plugin.json", data: null })}`,
      ctx,
    );
    const r4 = await feed.waitForReply("r4");
    assert.equal(r4.ok, false);

    // Missing script file
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r5", namespace: "demo", root: fx.pluginRoot, path: "scripts/nope.ts", data: null })}`,
      ctx,
    );
    const r5 = await feed.waitForReply("r5");
    assert.equal(r5.ok, false);
    assert.match(r5.error ?? "", /missing script/i);

    // Duplicate active id refuses the second run without disturbing the first
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r6", namespace: "demo", root: fx.pluginRoot, path: "scripts/hold.ts", data: null })}`,
      ctx,
    );
    assert.equal(ctrl.activeCount(), 1);
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r6", namespace: "demo", root: fx.pluginRoot, path: "scripts/hold.ts", data: null })}`,
      ctx,
    );
    const dupReply = await feed.waitForReply("r6");
    assert.equal(dupReply.ok, false);
    assert.match(dupReply.error ?? "", /already running/i);
    assert.equal(ctrl.activeCount(), 1);

    // Clean up the active run and wait for its cancellation reply via signal
    const cancelReply = feed.waitForNextReply("r6");
    ctrl.handleCommand(`cancel ${JSON.stringify({ ids: ["r6"] })}`, ctx);
    await cancelReply;
    assert.equal(ctrl.activeCount(), 0);
  } finally {
    fx.cleanup();
  }
});

test("executes plugin scripts with input.ui, no bound tools, no stdout/stderr leakage, and ordered dent.ui.send messages", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript(
      "scripts/echo.ts",
      `
      console.log("stdout should not appear");
      console.error("stderr should not appear");
      dent.ui.send({ step: 1, received: input.ui });
      dent.ui.send("step-2");
      export default {
        ok: true,
        toolKeys: Object.keys(tools),
        hasUiSend: typeof dent.ui?.send === "function",
        uiValue: input.ui,
      };
      `,
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r1", namespace: "demo", root: fx.pluginRoot, path: "scripts/echo.ts", data: { hello: "world" } })}`,
      ctx,
    );
    const reply = await feed.waitForReply("r1");
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.value, {
      ok: true,
      toolKeys: [],
      hasUiSend: true,
      uiValue: { hello: "world" },
    });

    const forR1 = feed.records.filter((r) => r.id === "r1");
    assert.equal(forR1.length, 3);
    assert.deepEqual(forR1[0], {
      piDent: PLUGIN_UI_PROTOCOL,
      type: "message",
      id: "r1",
      data: { step: 1, received: { hello: "world" } },
    });
    assert.deepEqual(forR1[1], {
      piDent: PLUGIN_UI_PROTOCOL,
      type: "message",
      id: "r1",
      data: "step-2",
    });
    assert.equal(forR1[2]?.type, "reply");
  } finally {
    fx.cleanup();
  }
});

test("handles undefined return, process.exit(0), non-zero exit, thrown errors, non-JSON returns, and payload cap", async () => {
  // specs/plugin-ui.md#dent-ui, specs/plugin-ui.md#ui-feed
  const fx = makePluginFixture();
  try {
    fx.writeScript("scripts/undef.ts", "const x = 1;");
    fx.writeScript("scripts/exit0.ts", "process.exit(0);");
    fx.writeScript("scripts/exit2.ts", "process.exit(2);");
    fx.writeScript("scripts/throw.ts", 'throw new TypeError("boom");');
    fx.writeScript("scripts/nonjson-fn.ts", "export default () => 42;");
    fx.writeScript("scripts/nonjson-nan.ts", "export default NaN;");
    fx.writeScript("scripts/nonjson-symbol.ts", 'export default Symbol("s");');
    fx.writeScript(
      "scripts/exact-cap.ts",
      `export default "a".repeat(${PLUGIN_UI_PAYLOAD_CAP_BYTES - 2});`,
    );
    fx.writeScript(
      "scripts/over-cap.ts",
      `export default "a".repeat(${PLUGIN_UI_PAYLOAD_CAP_BYTES - 1});`,
    );
    fx.writeScript(
      "scripts/send-guards.ts",
      `
      const errors: string[] = [];
      for (const bad of [undefined, Symbol("s"), NaN, () => {}, "x".repeat(${PLUGIN_UI_PAYLOAD_CAP_BYTES - 1})]) {
        try {
          dent.ui.send(bad);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      dent.ui.send("good");
      export default errors;
      `,
    );

    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };

    const run = (id: string, path: string) => {
      ctrl.handleCommand(
        `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path })}`,
        ctx,
      );
      return feed.waitForReply(id);
    };

    const [rUndef, rExit0, rExit2, rThrow, rFn, rNan, rSym, rExact, rOver, rSend] =
      await Promise.all([
        run("r-undef", "scripts/undef.ts"),
        run("r-exit0", "scripts/exit0.ts"),
        run("r-exit2", "scripts/exit2.ts"),
        run("r-throw", "scripts/throw.ts"),
        run("r-fn", "scripts/nonjson-fn.ts"),
        run("r-nan", "scripts/nonjson-nan.ts"),
        run("r-sym", "scripts/nonjson-symbol.ts"),
        run("r-exact", "scripts/exact-cap.ts"),
        run("r-over", "scripts/over-cap.ts"),
        run("r-send", "scripts/send-guards.ts"),
      ]);

    assert.equal(rUndef.ok, true);
    assert.equal(rUndef.value, null);

    assert.equal(rExit0.ok, true);
    assert.equal(rExit0.value, null);

    assert.equal(rExit2.ok, false);
    assert.match(rExit2.error ?? "", /code 2/);

    assert.equal(rThrow.ok, false);
    assert.match(rThrow.error ?? "", /TypeError: boom/);

    assert.equal(rFn.ok, false);
    assert.equal(
      rFn.error,
      "Return value must be a JSON-compatible value — it was a function; export the value itself (call the function top-level and return or export default its result)",
    );

    assert.equal(rNan.ok, false);
    assert.equal(rNan.error, "Return value must be a JSON-compatible value (got number)");

    assert.equal(rSym.ok, false);
    assert.equal(rSym.error, "Return value must be a JSON-compatible value (got symbol)");

    assert.equal(rExact.ok, true);
    assert.equal(typeof rExact.value, "string");
    assert.equal((rExact.value as string).length, PLUGIN_UI_PAYLOAD_CAP_BYTES - 2);

    assert.equal(rOver.ok, false);
    assert.equal(rOver.error, `Return value exceeds ${PLUGIN_UI_PAYLOAD_CAP_BYTES} bytes`);

    assert.equal(rSend.ok, true);
    assert.deepEqual(rSend.value, [
      "UI message data must be a JSON-compatible value (got undefined)",
      "UI message data must be a JSON-compatible value (got symbol)",
      "UI message data must be a JSON-compatible value (got number)",
      "UI message data must be a JSON-compatible value — it was a function; export the value itself (call the function top-level and return or export default its result)",
      `UI message data exceeds ${PLUGIN_UI_PAYLOAD_CAP_BYTES} bytes`,
    ]);
    const sentMessages = feed.records.filter((r) => r.id === "r-send" && r.type === "message");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.data, "good");
  } finally {
    fx.cleanup();
  }
});

test("dent.ui is undefined outside a UI call", async () => {
  const handle = runScript({
    code: "export default typeof dent.ui;",
    filename: join(tmpdir(), "non-ui-call.ts"),
    cwd: tmpdir(),
    input: undefined,
    aliases: {},
  });
  const result = await handle.promise;
  assert.equal(result.exitReason, "ok");
  assert.equal(result.returnValue, "undefined");
});

test("cancel and cancelAll terminate executing UI calls and ignore unknown ids", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript(
      "scripts/wait.ts",
      `
      dent.ui.send("started");
      await new Promise((r) => setTimeout(r, 60_000));
      `,
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-cancel", namespace: "demo", root: fx.pluginRoot, path: "scripts/wait.ts", data: null })}`,
      ctx,
    );
    await feed.waitForMessage("r-cancel");

    // Unknown id and malformed cancel do nothing
    ctrl.handleCommand('cancel {"ids":["unknown"]}', ctx);
    ctrl.handleCommand("cancel not-json", ctx);
    assert.equal(ctrl.activeCount(), 1);

    ctrl.handleCommand('cancel {"ids":["r-cancel"]}', ctx);
    const cancelledReply = await feed.waitForReply("r-cancel");
    assert.equal(cancelledReply.ok, false);
    assert.match(cancelledReply.error ?? "", /cancel/i);
    assert.equal(ctrl.activeCount(), 0);

    // cancelAll on shutdown
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-shutdown", namespace: "demo", root: fx.pluginRoot, path: "scripts/wait.ts", data: null })}`,
      ctx,
    );
    await feed.waitForMessage("r-shutdown");
    ctrl.cancelAll("Session ended");
    const shutdownReply = await feed.waitForReply("r-shutdown");
    assert.equal(shutdownReply.ok, false);
    assert.match(shutdownReply.error ?? "", /Session ended/);
    assert.equal(ctrl.activeCount(), 0);
  } finally {
    fx.cleanup();
  }
});

test("extension registers dent-ui command and gates execution to RPC mode", async () => {
  const env = makeEnvironmentRoot("pi-dent-plugin-ui-extension-");
  try {
    // The boot window is already open: the catalog-event test above opened it with its own
    // isolated boot project, whose layers alone every later configuration read sees
    // (specs/plugin.md#live-catalog). This test asserts registration, gating and the
    // not-found reply against that boot cwd.
    await withConfigEnvironment(env.home, () =>
      withProjectDirectory(env.project, async () => {
        const commands = new Map<
          string,
          { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }
        >();
        const piStub = {
          registerCommand(
            name: string,
            options: {
              description?: string;
              handler: (args: string, ctx: unknown) => Promise<void>;
            },
          ) {
            commands.set(name, options);
          },
          registerTool() {},
          registerShortcut() {},
          registerMessageRenderer() {},
          registerEntryRenderer() {},
          on() {},
          events: { on() {}, emit() {} },
          getActiveTools: () => [],
          setActiveTools() {},
          sendMessage() {},
          sendUserMessage() {},
          appendEntry() {},
        };

        piDentExtension(piStub as never);

        const cmd = commands.get("dent-ui");
        assert.ok(cmd, "dent-ui command must be registered");
        assert.equal(cmd.description, "Run and cancel plugin UI script calls");

        // Outside RPC mode: no-op
        const tuiWidgets: WidgetEvent[] = [];
        await cmd.handler('run {"id":"r1","namespace":"none","root":"/x","path":"scripts/a.ts"}', {
          mode: "tui",
          cwd: tmpdir(),
          ui: {
            setWidget(key: string, lines: string[] | undefined) {
              tuiWidgets.push({ key, lines });
            },
          },
        });
        assert.equal(tuiWidgets.length, 0);

        // In RPC mode (without PI_DENT_FEEDS): runs and replies on pi-dent-ui
        const rpcFeed = makeFeedCollector();
        await cmd.handler(
          'run {"id":"r1","namespace":"definitely-not-a-plugin","root":"/x","path":"scripts/a.ts"}',
          {
            mode: "rpc",
            cwd: tmpdir(),
            ui: { setWidget: rpcFeed.setWidget },
          },
        );
        const reply = await rpcFeed.waitForReply("r1");
        assert.equal(reply.ok, false);
        assert.equal(
          reply.error,
          'Plugin "definitely-not-a-plugin" not found in the configuration',
        );
      }),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("binds pi-dent-agent tools, validates args, declares only bound tools, and rejects unavailable session tools", async () => {
  const fx = makePluginFixture();
  try {
    const bootStub = {
      agents: [],
      agentIndex: new Map(),
      skills: [],
      plugins: [],
      pluginIndex: fx.pluginIndex,
      diagnostics: [],
      config: {},
      sessionTtlDays: 7,
    } as unknown as BootSnapshot;

    const dispatched: Array<{ toolCallId: string; task: string; prompt?: string }> = [];
    const agentTool = makeAgentTool({
      boot: bootStub,
      modelCatalog: "",
      hostProvider: () => undefined,
      cohortFor: (id) => `cohort:${id}`,
      dispatch: async (call) => {
        dispatched.push({
          toolCallId: call.toolCallId,
          task: call.params.task,
          ...(call.params.prompt === undefined ? {} : { prompt: call.params.prompt }),
        });
        if (call.params.task === "fail-me") {
          return {
            content: [{ type: "text", text: "agent failed on request" }],
            details: { reason: "requested" },
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: `done: ${call.params.task}` }],
          details: { taskId: "a1", cohort: call.cohortId },
        };
      },
    });

    const echoTool = defineTool({
      name: "Echo",
      label: "Echo",
      description: "Echo text",
      parameters: Type.Object({ text: Type.String({ minLength: 1 }) }),
      async execute(_id, params) {
        const result = {
          content: [{ type: "text" as const, text: params.text }],
          details: { echoed: params.text },
        };
        // specs/script-tool.md#calling-tool: own properties only; `structured` read lazily.
        if (params.text === "inherited") {
          return Object.assign(Object.create({ structuredContent: { from: "proto" } }), result);
        }
        if (params.text === "lazy") {
          return Object.defineProperties(result, {
            structuredContent: { value: { n: 2 }, enumerable: true },
            structured: {
              get: () => {
                throw new Error("structured was read");
              },
            },
          });
        }
        return result;
      },
    });

    const fakeToolCtx = {} as ExtensionToolContext;
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(agentTool), asUiCallableTool(echoTool)],
      allToolNames: () => ["Agent", "Echo", "Script", "AskUserQuestion", "read", "mcp"],
    });

    fx.writeScript(
      "scripts/call-tools.ts",
      `
      const types = dent.toolTypes();
      const agentRes = await tools.Agent({ prompt: "be brief", task: "hello" });
      dent.ui.send({ phase: "agent-done", text: agentRes.text });

      let validationErr = "";
      try {
        await tools.Echo({ text: "" });
      } catch (err) {
        validationErr = err instanceof Error ? err.name + ": " + err.message : String(err);
      }

      let toolErr = "";
      try {
        await tools.Agent({ prompt: "be brief", task: "fail-me" });
      } catch (err) {
        toolErr = err instanceof Error ? err.name + ": " + err.message : String(err);
      }

      const unavailable: Record<string, { message: string; code: unknown }> = {};
      for (const name of ["read", "mcp", "Script", "AskUserQuestion"]) {
        try {
          await tools[name]({});
        } catch (err) {
          unavailable[name] = {
            message: err instanceof Error ? err.message : String(err),
            code: err instanceof Error ? (err as { code?: unknown }).code : undefined,
          };
        }
      }

      export default {
        types,
        apiVersion: dent.apiVersion,
        echoStructured: (await tools.Echo({ text: "hi" })).structured,
        inheritedStructured: (await tools.Echo({ text: "inherited" })).structured,
        lazyStructured: (await tools.Echo({ text: "lazy" })).structured,
        agentStructured: agentRes.structured,
        agentText: agentRes.text,
        agentDetails: agentRes.details,
        validationErr,
        toolErr,
        unavailable,
      };
      `,
    );

    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-tools", namespace: "demo", root: fx.pluginRoot, path: "scripts/call-tools.ts", data: null })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: fakeToolCtx },
    );

    const reply = await feed.waitForReply("r-tools");
    assert.equal(reply.ok, true);
    const val = reply.value as {
      types: string;
      apiVersion: unknown;
      echoStructured: unknown;
      inheritedStructured: unknown;
      lazyStructured: unknown;
      agentStructured: unknown;
      agentText: string;
      agentDetails: { taskId: string; cohort: string };
      validationErr: string;
      toolErr: string;
      unavailable: Record<string, { message: string; code: unknown }>;
    };

    assert.equal(val.agentText, "done: hello");
    // specs/script-tool.md#execution-model, specs/script-tool.md#calling-tool,
    // specs/agent-tool.md#result-contract
    assert.equal(val.apiVersion, 1);
    assert.equal(val.echoStructured, null);
    assert.equal(val.inheritedStructured, null);
    assert.deepEqual(val.lazyStructured, { n: 2 });
    assert.deepEqual(val.agentStructured, { text: "done: hello" });
    assert.equal(val.agentDetails.taskId, "a1");
    assert.match(val.agentDetails.cohort, /^cohort:ui:r-tools\//);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0]?.prompt, "be brief");

    // dent.toolTypes() declares bound tools only, not unavailable ones.
    assert.match(val.types, /\breadonly Agent:/);
    assert.match(val.types, /\breadonly Echo:/);
    assert.doesNotMatch(val.types, /\breadonly read:/);
    assert.doesNotMatch(val.types, /\breadonly mcp:/);
    assert.doesNotMatch(val.types, /\breadonly Script:/);
    assert.doesNotMatch(val.types, /\breadonly AskUserQuestion:/);

    // Schema validation error and tool isError both reject as ToolError.
    assert.match(val.validationErr, /^ToolError: Validation failed for tool "Echo"/);
    assert.equal(val.toolErr, "ToolError: agent failed on request");

    // Unavailable session tools reject with the exact unavailable message and code.
    for (const name of ["read", "mcp", "Script", "AskUserQuestion"]) {
      assert.equal(
        val.unavailable[name]?.message,
        `tool ${name} is unavailable in a plugin UI call`,
      );
      assert.equal(val.unavailable[name]?.code, "tool-unavailable");
    }

    // UI message arrived before reply.
    const msgs = feed.records.filter((r) => r.id === "r-tools" && r.type === "message");
    assert.deepEqual(msgs[0]?.data, { phase: "agent-done", text: "done: hello" });
  } finally {
    fx.cleanup();
  }
});

test("cancel aborts an in-flight foreground tools.Agent call while background dispatches survive cancel", async () => {
  const fx = makePluginFixture();
  try {
    const bootStub = {
      agents: [],
      agentIndex: new Map(),
      skills: [],
      plugins: [],
      pluginIndex: fx.pluginIndex,
      diagnostics: [],
      config: {},
      sessionTtlDays: 7,
    } as unknown as BootSnapshot;

    let fgAborted = false;
    let bgAborted = false;
    let fgStartedResolve: (() => void) | undefined;
    const fgStarted = new Promise<void>((resolve) => {
      fgStartedResolve = resolve;
    });

    const agentTool = makeAgentTool({
      boot: bootStub,
      modelCatalog: "",
      hostProvider: () => undefined,
      cohortFor: (id) => `cohort:${id}`,
      dispatch: async (call) => {
        if (call.params.background === true) {
          call.signal?.addEventListener("abort", () => {
            bgAborted = true;
          });
          return {
            content: [{ type: "text", text: "Dispatched background agent (taskId bg1)" }],
            details: { taskId: "bg1" },
          };
        }
        fgStartedResolve?.();
        return await new Promise((resolve) => {
          call.signal?.addEventListener(
            "abort",
            () => {
              fgAborted = true;
              resolve({
                content: [{ type: "text", text: "aborted" }],
                details: {},
                isError: true,
              });
            },
            { once: true },
          );
        });
      },
    });

    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(agentTool)],
      allToolNames: () => ["Agent"],
    });

    fx.writeScript(
      "scripts/bg-then-fg.ts",
      `
      const bg = await tools.Agent({ prompt: "bg", task: "stay alive", background: true });
      dent.ui.send({ bg: bg.text });
      await tools.Agent({ prompt: "fg", task: "wait forever" });
      `,
    );

    const feed = makeFeedCollector();
    const ctx = {
      cwd: fx.dir,
      setWidget: feed.setWidget,
      toolContext: {} as ExtensionToolContext,
    };
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-abort", namespace: "demo", root: fx.pluginRoot, path: "scripts/bg-then-fg.ts", data: null })}`,
      ctx,
    );

    await fgStarted;
    ctrl.handleCommand('cancel {"ids":["r-abort"]}', ctx);
    const reply = await feed.waitForReply("r-abort");
    assert.equal(reply.ok, false);
    assert.equal(fgAborted, true);
    assert.equal(bgAborted, false);
  } finally {
    fx.cleanup();
  }
});

test("deactivated direct tools are filtered out by activeToolNames and bound as unavailable", async () => {
  const fx = makePluginFixture();
  try {
    const activeTool = defineTool({
      name: "ActiveTool",
      label: "ActiveTool",
      description: "Active direct tool",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "active-ok" }], details: {} };
      },
    });
    const inactiveTool = defineTool({
      name: "InactiveTool",
      label: "InactiveTool",
      description: "Deactivated direct tool",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "should-not-run" }], details: {} };
      },
    });

    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(activeTool), asUiCallableTool(inactiveTool)],
      activeToolNames: () => ["ActiveTool"],
    });

    fx.writeScript(
      "scripts/active-filter.ts",
      `
      const types = dent.toolTypes();
      const active = await tools.ActiveTool({});
      let inactiveErr = "";
      try {
        await tools.InactiveTool({});
      } catch (err) {
        inactiveErr = err instanceof Error ? err.message : String(err);
      }
      export default { types, active: active.text, inactiveErr };
      `,
    );

    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-act", namespace: "demo", root: fx.pluginRoot, path: "scripts/active-filter.ts", data: null })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await feed.waitForReply("r-act");
    assert.equal(reply.ok, true);
    const val = reply.value as { types: string; active: string; inactiveErr: string };
    assert.equal(val.active, "active-ok");
    assert.match(val.types, /\breadonly ActiveTool:/);
    assert.doesNotMatch(val.types, /\breadonly InactiveTool:/);
    assert.equal(val.inactiveErr, "tool InactiveTool is unavailable in a plugin UI call");
  } finally {
    fx.cleanup();
  }
});

test("specs/plugin-ui.md#extension-event-seam: run override event supports custom tools, stateDir, round, errors, and validation", async () => {
  const fx = makePluginFixture();
  try {
    const stateDir = join(fx.dir, "scratch-state");
    mkdirSync(stateDir, { recursive: true });
    fx.writeScript(
      "scripts/override-probe.ts",
      `
      await dent.state.set("k", "ws");
      await dent.state.user.set("u", "usr");
      const mock = await tools.MockTool({});
      export default {
        mock: mock.text,
        ws: await dent.state.get("k"),
        usr: await dent.state.user.get("u"),
      };
      `,
    );

    const seen: PluginUiRunOverrideRequest[] = [];
    const events = {
      emit(channel: string, data: unknown) {
        if (channel !== PLUGIN_UI_RUN_OVERRIDE_EVENT) return;
        const req = data as PluginUiRunOverrideRequest;
        seen.push({ ...req });
        if (req.check === "chk-1") {
          req.result = {
            ok: true,
            stateDir,
            tools: {
              names: ["MockTool"],
              unavailableNames: [],
              declarations: toolDeclarations({ bound: [], unbound: [] }),
              call: async () => ({
                ok: true,
                value: {
                  text: "mock-ok",
                  content: [{ type: "text", text: "mock-ok" }],
                  details: undefined,
                  structured: undefined,
                },
              }),
            },
          };
        } else if (req.check === "chk-bad") {
          req.result = { ok: false, error: "Rejected by override" };
        }
      },
    };

    const ctrl = new PluginUiController(
      fx.pluginIndex,
      { reportWarning: () => {}, ownedTools: () => [], allToolNames: () => ["mcp", "Bash"] },
      events,
    );
    const feed = makeFeedCollector();

    // 1. Valid override with round + stateDir + custom tools
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r1", namespace: "demo", root: fx.pluginRoot, path: "scripts/override-probe.ts", check: "chk-1", round: "dark" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const r1 = await feed.waitForReply("r1");
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.value, { mock: "mock-ok", ws: "ws", usr: "usr" });
    assert.equal(seen[0]?.check, "chk-1");
    assert.equal(seen[0]?.round, "dark");
    assert.deepEqual(seen[0]?.sessionToolNames.toSorted(), ["Bash", "mcp"]);
    assert.equal(existsSync(join(stateDir, "workspace")), true);
    assert.equal(existsSync(join(stateDir, "user")), true);

    // 2. Override rejects with custom error
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r2", namespace: "demo", root: fx.pluginRoot, path: "scripts/override-probe.ts", check: "chk-bad" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const r2 = await feed.waitForReply("r2");
    assert.equal(r2.ok, false);
    assert.equal(r2.error, "Rejected by override");

    // 3. Unknown check (no listener sets result)
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r3", namespace: "demo", root: fx.pluginRoot, path: "scripts/override-probe.ts", check: "chk-missing" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const r3 = await feed.waitForReply("r3");
    assert.equal(r3.ok, false);
    assert.equal(r3.error, 'Unknown UI check "chk-missing"');

    // 4. Non-string check & round without check
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r4", namespace: "demo", root: fx.pluginRoot, path: "scripts/override-probe.ts", check: 123 })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const r4 = await feed.waitForReply("r4");
    assert.equal(r4.ok, false);
    assert.equal(r4.error, "Invalid UI check");

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r5", namespace: "demo", root: fx.pluginRoot, path: "scripts/override-probe.ts", round: "light" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const r5 = await feed.waitForReply("r5");
    assert.equal(r5.ok, false);
    assert.equal(r5.error, "Invalid check round");
  } finally {
    fx.cleanup();
  }
});

test("specs/plugin-ui.md#extension-event-seam: cancel-tag and plugin-catalog events integrate through pi.events", () => {
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const piStub = {
    events: {
      on(channel: string, fn: (data: unknown) => void) {
        const list = listeners.get(channel) ?? [];
        list.push(fn);
        listeners.set(channel, list);
      },
      emit(channel: string, data: unknown) {
        for (const fn of listeners.get(channel) ?? []) fn(data);
      },
    },
    on() {},
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
  };

  piDentExtension(piStub as never);

  const catalogPayload: PluginCatalogEventPayload = {};
  piStub.events.emit(PLUGIN_CATALOG_EVENT, catalogPayload);
  assert.equal(Array.isArray(catalogPayload.plugins), true);
  assert.ok(listeners.has(PLUGIN_UI_CANCEL_TAG_EVENT));
});

// specs/plugin-ui.md#extension-event-seam: the payload orders the boot entries as the boot held
// them and then sorts the late entries by namespace.
test("orders the catalog event's boot entries first and its late entries by namespace", () => {
  const fx = makePluginFixture();
  try {
    const zulu = makePluginDir(fx.dir, "zulu");
    const alpha = makePluginDir(fx.dir, "alpha");
    const bravo = makePluginDir(fx.dir, "bravo");
    const mike = makePluginDir(fx.dir, "mike");
    const boot = new Map<string, PluginEntry>([
      ["zulu", zulu],
      ["alpha", alpha],
    ]);
    const stub = makeLateRead(boot, () => ({
      byNamespace: new Map<string, PluginEntry>([
        ["mike", mike],
        ["bravo", bravo],
      ]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(boot, undefined, undefined, stub.admission);
    assert.deepEqual(ctrl.catalog(), [
      { namespace: "zulu", root: zulu.root },
      { namespace: "alpha", root: alpha.root },
      { namespace: "bravo", root: bravo.root },
      { namespace: "mike", root: mike.root },
    ]);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#extension-event-seam: an instance with no late read answers with the boot
// entries alone.
test("lists only the boot entries when the instance holds no late read", () => {
  const fx = makePluginFixture();
  try {
    const ctrl = new PluginUiController(fx.pluginIndex);
    assert.deepEqual(ctrl.catalog(), [{ namespace: "demo", root: fx.pluginRoot }]);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#extension-event-seam: a namespace the boot snapshot holds appears once, with
// the boot entry's root, whatever a late entry declares.
test("keeps the boot entry for a namespace a late read declares too", () => {
  const fx = makePluginFixture();
  try {
    const shadow = makePluginDir(fx.dir, "demo-shadow", "demo");
    const stub = makeLateRead(fx.pluginIndex, () => ({
      byNamespace: new Map([[shadow.name, shadow]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    assert.deepEqual(ctrl.catalog(), [{ namespace: "demo", root: fx.pluginRoot }]);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: a namespace the catalog event listed resolves without a
// further read, because both paths share one store.
test("runs a plugin the catalog event listed without reading the configuration again", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-listed");
    writeFileSync(join(late.root, "scripts", "listed.ts"), "export default 'listed';");
    const stub = makeLateRead(fx.pluginIndex, () => ({
      byNamespace: new Map([[late.name, late]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    assert.deepEqual(ctrl.catalog(), [
      { namespace: "demo", root: fx.pluginRoot },
      { namespace: "late-listed", root: late.root },
    ]);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "g1", namespace: "late-listed", root: late.root, path: "scripts/listed.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("g1");
    assert.equal(reply.ok, true);
    assert.equal(reply.value, "listed");
    assert.equal(stub.reads, 1);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#extension-event-seam: a remembered late namespace the next read no longer
// declares leaves the payload; one it declares again replaces the remembered entry.
test("drops a late namespace the configuration no longer declares and follows a moved root", () => {
  const fx = makePluginFixture();
  try {
    const first = makePluginDir(fx.dir, "late-moved-one");
    const second = makePluginDir(fx.dir, "late-moved-two");
    const gone = makePluginDir(fx.dir, "late-gone");
    const stub = makeLateRead(fx.pluginIndex, (index) => {
      if (index === 0) {
        return {
          byNamespace: new Map<string, PluginEntry>([
            [first.name, first],
            [gone.name, gone],
          ]),
          diagnostics: [],
        };
      }
      return { byNamespace: new Map<string, PluginEntry>([[first.name, second]]), diagnostics: [] };
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const bootEntry = { namespace: "demo", root: fx.pluginRoot };
    assert.deepEqual(ctrl.catalog(), [
      bootEntry,
      { namespace: "late-gone", root: gone.root },
      { namespace: "late-moved-one", root: first.root },
    ]);
    assert.deepEqual(ctrl.catalog(), [
      bootEntry,
      { namespace: "late-moved-one", root: second.root },
    ]);
    assert.equal(stub.reads, 2);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#extension-event-seam: every diagnostic of the event's read reaches the
// extension instance's reporter.
test("reports the diagnostics of the catalog event's read", () => {
  const fx = makePluginFixture();
  try {
    const diagnostics: Diagnostic[] = [
      { level: "warning", message: "plugins: /x: skipped (no plugin.json)" },
      { level: "warning", message: "config: plugins.other: remote or URL source is not supported" },
    ];
    const stub = makeLateRead(fx.pluginIndex, () => ({ byNamespace: new Map(), diagnostics }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    assert.deepEqual(ctrl.catalog(), [{ namespace: "demo", root: fx.pluginRoot }]);
    assert.deepEqual(stub.reported, diagnostics);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#extension-event-seam: a throwing read is reported as one warning and still
// answers with the boot entries plus the entries remembered so far.
test("reports a throwing catalog read and keeps the remembered late entries", () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-kept");
    const stub = makeLateRead(fx.pluginIndex, (index) => {
      if (index === 1) throw new Error("EACCES: permission denied");
      return { byNamespace: new Map([[late.name, late]]), diagnostics: [] };
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const expected = [
      { namespace: "demo", root: fx.pluginRoot },
      { namespace: "late-kept", root: late.root },
    ];
    assert.deepEqual(ctrl.catalog(), expected);
    assert.deepEqual(ctrl.catalog(), expected);
    assert.deepEqual(stub.reported, [
      {
        level: "warning",
        message:
          "plugin-ui: failed to read the configuration for the plugin catalog: EACCES: permission denied",
      },
    ]);
    assert.equal(stub.reads, 2);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: the boot catalog is the first tier, and a hit in it never
// reads the configuration again.
test("admits a boot catalog plugin without reading the configuration", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript("scripts/boot.ts", "export default { from: 'boot' };");
    const late = makeLateRead(fx.pluginIndex, () => {
      throw new Error("a boot hit must not read the configuration");
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, late.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "b1", namespace: "demo", root: fx.pluginRoot, path: "scripts/boot.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("b1");
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.value, { from: "boot" });
    assert.equal(late.reads, 0);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: a namespace outside the boot catalog resolves from a late
// read, and the boot catalog keeps exactly what it had.
test("runs a plugin registered after boot without changing the boot catalog", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-module");
    writeFileSync(join(late.root, "scripts", "late.ts"), "export default { ran: input.ui };");
    const stub = makeLateRead(fx.pluginIndex, () => ({
      byNamespace: new Map([[late.name, late]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "l1", namespace: "late-module", root: late.root, path: "scripts/late.ts", data: { n: 1 } })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("l1");
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.value, { ran: { n: 1 } });
    assert.equal(stub.reads, 1);
    assert.equal(fx.pluginIndex.has("late-module"), false);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: the late read is synchronous, so two requests for one
// namespace cannot overlap and the second reads nothing.
test("serves two requests for one late namespace from a single read", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-once");
    writeFileSync(join(late.root, "scripts", "once.ts"), "export default 'ran';");
    const stub = makeLateRead(fx.pluginIndex, () => ({
      byNamespace: new Map([[late.name, late]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    for (const id of ["s1", "s2"]) {
      ctrl.handleCommand(
        `run ${JSON.stringify({ id, namespace: "late-once", root: late.root, path: "scripts/once.ts" })}`,
        { cwd: fx.dir, setWidget: feed.setWidget },
      );
    }
    for (const id of ["s1", "s2"]) {
      const reply = await feed.waitForReply(id);
      assert.equal(reply.ok, true);
      assert.equal(reply.value, "ran");
    }
    assert.equal(stub.reads, 1);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission, specs/plugin.md#live-catalog: a namespace no layer declares is
// reported with the late read's diagnostics, which the diagnostic reporter receives as well.
test("names the late read's diagnostics when no configuration layer declares the plugin", async () => {
  const fx = makePluginFixture();
  try {
    const diagnostics: Diagnostic[] = [
      { level: "warning", message: "plugins: /x: skipped (no plugin.json)" },
      { level: "warning", message: "config: plugins.other: remote or URL source is not supported" },
    ];
    const stub = makeLateRead(fx.pluginIndex, () => ({ byNamespace: new Map(), diagnostics }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "n1", namespace: "ghost", root: "/x", path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("n1");
    assert.equal(reply.ok, false);
    assert.equal(
      reply.error,
      'Plugin "ghost" not found in the configuration: plugins: /x: skipped (no plugin.json); config: plugins.other: remote or URL source is not supported',
    );
    assert.deepEqual(stub.reported, diagnostics);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission, specs/plugin.md#live-catalog: the not-found text carries no
// suffix when the read produced no diagnostic, and every diagnostic of a resolving read is still
// reported.
test("reports the diagnostics of a late read that resolves the plugin", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-noisy");
    writeFileSync(join(late.root, "scripts", "noisy.ts"), "export default 'ok';");
    const diagnostic: Diagnostic = {
      level: "warning",
      message: "plugins: /y: skipped (duplicate name)",
    };
    const stub = makeLateRead(fx.pluginIndex, (index) => ({
      byNamespace: index === 0 ? new Map([[late.name, late]]) : new Map<string, PluginEntry>(),
      diagnostics: index === 0 ? [diagnostic] : [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "w1", namespace: "late-noisy", root: late.root, path: "scripts/noisy.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("w1");
    assert.equal(reply.ok, true);
    assert.equal(reply.value, "ok");
    assert.deepEqual(stub.reported, [diagnostic]);

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "w2", namespace: "absent", root: "/x", path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    assert.equal(
      (await feed.waitForReply("w2")).error,
      'Plugin "absent" not found in the configuration',
    );
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission: the root check applies to a late entry too, and a mismatch
// forgets the entry, so the next request reads again.
test("refuses a late plugin whose root differs and forgets it", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-root");
    writeFileSync(join(late.root, "scripts", "root.ts"), "export default 'after-mismatch';");
    const stub = makeLateRead(fx.pluginIndex, () => ({
      byNamespace: new Map([[late.name, late]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "m1", namespace: "late-root", root: `${late.root}-other`, path: "scripts/root.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const rejected = await feed.waitForReply("m1");
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'Plugin "late-root" root mismatch');

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "m2", namespace: "late-root", root: late.root, path: "scripts/root.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const accepted = await feed.waitForReply("m2");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.value, "after-mismatch");
    assert.equal(stub.reads, 2);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: a namespace no layer declares is not remembered, so the
// next request reads the fixed configuration and runs.
test("does not remember a late read that found nothing", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-late");
    writeFileSync(join(late.root, "scripts", "late.ts"), "export default 'second-try';");
    const stub = makeLateRead(fx.pluginIndex, (index) => ({
      byNamespace: index === 0 ? new Map<string, PluginEntry>() : new Map([[late.name, late]]),
      diagnostics: [],
    }));
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "f1", namespace: "late-late", root: late.root, path: "scripts/late.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const missing = await feed.waitForReply("f1");
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'Plugin "late-late" not found in the configuration');

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "f2", namespace: "late-late", root: late.root, path: "scripts/late.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const found = await feed.waitForReply("f2");
    assert.equal(found.ok, true);
    assert.equal(found.value, "second-try");
    assert.equal(stub.reads, 2);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: a thrown late read is reported and remembered as nothing.
test("reports a late read that throws and retries on the next request", async () => {
  const fx = makePluginFixture();
  try {
    const late = makePluginDir(fx.dir, "late-throws");
    writeFileSync(join(late.root, "scripts", "late.ts"), "export default 'recovered';");
    const stub = makeLateRead(fx.pluginIndex, (index) => {
      if (index === 0) throw new Error("EACCES: permission denied");
      return { byNamespace: new Map([[late.name, late]]), diagnostics: [] };
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "t1", namespace: "late-throws", root: late.root, path: "scripts/late.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const failed = await feed.waitForReply("t1");
    assert.equal(failed.ok, false);
    assert.equal(
      failed.error,
      'Failed to read the configuration for plugin "late-throws": EACCES: permission denied',
    );

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "t2", namespace: "late-throws", root: late.root, path: "scripts/late.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const recovered = await feed.waitForReply("t2");
    assert.equal(recovered.ok, true);
    assert.equal(recovered.value, "recovered");
    assert.equal(stub.reads, 2);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission: `<message>` is a thrown value's string `message` when it has
// one, else the value as a string.
test("names a thrown value's message or its string form when the late read throws", async () => {
  const fx = makePluginFixture();
  try {
    const stub = makeLateRead(fx.pluginIndex, (index) => {
      if (index === 0) throw { message: "read failed" };
      throw "plain";
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "v1", namespace: "late-value", root: "/x", path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    assert.equal(
      (await feed.waitForReply("v1")).error,
      'Failed to read the configuration for plugin "late-value": read failed',
    );

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "v2", namespace: "late-value", root: "/x", path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    assert.equal(
      (await feed.waitForReply("v2")).error,
      'Failed to read the configuration for plugin "late-value": plain',
    );
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: a diagnostic reporter that throws neither escapes the
// command nor stops the remaining diagnostics, and it writes no stderr line, which would corrupt
// the prompt a terminal UI draws (specs/plugin-ui.md#tool-proxy).
test("reports the remaining diagnostics past a throwing diagnostic reporter", async () => {
  const fx = makePluginFixture();
  const stderrWrite = process.stderr.write;
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const first: Diagnostic = { level: "warning", message: "config: first" };
    const second: Diagnostic = { level: "warning", message: "config: second" };
    const delivered: Diagnostic[] = [];
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      undefined,
      undefined,
      livePluginCatalog({
        pluginIndex: fx.pluginIndex,
        cwd: "/late-cwd",
        read: () => ({ byNamespace: new Map(), diagnostics: [first, second] }),
        reportDiagnostic: (diagnostic) => {
          if (diagnostic === first) throw new Error("notify failed");
          delivered.push(diagnostic);
        },
      }),
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "e1", namespace: "ghost", root: "/x", path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("e1");
    assert.equal(reply.ok, false);
    assert.equal(
      reply.error,
      'Plugin "ghost" not found in the configuration: config: first; config: second',
    );
    assert.deepEqual(delivered, [second]);
    assert.equal(stderr, "");

    // The catalog event reports through the same isolated path
    // (specs/plugin-ui.md#extension-event-seam).
    assert.deepEqual(ctrl.catalog(), [{ namespace: "demo", root: fx.pluginRoot }]);
    assert.equal(stderr, "");
  } finally {
    process.stderr.write = stderrWrite;
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission, specs/plugin.md#live-catalog: a boot namespace with the wrong
// root is refused without a read, and a namespace that is not a non-empty string never reaches the
// late read.
test("refuses a boot root mismatch and an empty namespace without reading the configuration", async () => {
  const fx = makePluginFixture();
  try {
    const stub = makeLateRead(fx.pluginIndex, () => {
      throw new Error("no read is expected here");
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, stub.admission);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "x1", namespace: "demo", root: `${fx.pluginRoot}-other`, path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    assert.equal((await feed.waitForReply("x1")).error, 'Plugin "demo" root mismatch');

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "x2", namespace: "", root: fx.pluginRoot, path: "scripts/a.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    assert.equal((await feed.waitForReply("x2")).error, "Invalid plugin namespace");
    assert.equal(stub.reads, 0);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin.md#live-catalog: the late read is the boot read's own path — the layers
// fresh from disk, a layer-relative plugins path, and discovery — so a plugin added to a layer
// after boot runs without a restart.
test("runs a plugin a configuration layer declares after boot", async () => {
  const env = makeEnvironmentRoot("pi-dent-plugin-ui-late-");
  const layerDir = join(env.project, ".pi", "pi-dent");
  mkdirSync(layerDir, { recursive: true });
  writeFileSync(
    join(layerDir, "pi-dent.conf"),
    JSON.stringify({ plugins: { late: { path: "../../late-plugin" } } }),
  );
  const late = makePluginDir(env.project, "late-plugin", "late");
  writeFileSync(join(late.root, "scripts", "late.ts"), "export default { late: true };");
  try {
    await withConfigEnvironment(env.home, async () => {
      const reported: Diagnostic[] = [];
      const ctrl = new PluginUiController(
        new Map(),
        undefined,
        undefined,
        livePluginCatalog({
          cwd: env.project,
          read: readFreshPluginCatalog,
          reportDiagnostic: (diagnostic) => reported.push(diagnostic),
        }),
      );
      const feed = makeFeedCollector();
      ctrl.handleCommand(
        `run ${JSON.stringify({ id: "c1", namespace: "late", root: late.root, path: "scripts/late.ts" })}`,
        { cwd: env.project, setWidget: feed.setWidget },
      );
      const reply = await feed.waitForReply("c1");
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.value, { late: true });
      assert.deepEqual(reported, []);
    });
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

// specs/plugin.md#live-catalog: the layers a late read consults are the boot directory's, not
// the invoking session's working directory.
test("reads the late plugin's layers from the boot directory, not the session's", async () => {
  const env = makeEnvironmentRoot("pi-dent-plugin-ui-bootcwd-");
  const bootProject = env.project;
  const sessionProject = join(env.root, "session-project");
  const bootLayer = join(bootProject, ".pi", "pi-dent");
  const sessionLayer = join(sessionProject, ".pi", "pi-dent");
  mkdirSync(bootLayer, { recursive: true });
  mkdirSync(sessionLayer, { recursive: true });
  writeFileSync(
    join(bootLayer, "pi-dent.conf"),
    JSON.stringify({ plugins: { late: { path: "../../late-plugin" } } }),
  );
  // A decoy in the session's own layer: reading it would report the missing directory.
  writeFileSync(
    join(sessionLayer, "pi-dent.conf"),
    JSON.stringify({ plugins: { decoy: { path: "../../no-such-plugin" } } }),
  );
  const late = makePluginDir(bootProject, "late-plugin", "late");
  writeFileSync(
    join(late.root, "scripts", "late.ts"),
    "export default { layers: 'boot-project' };",
  );
  try {
    await withConfigEnvironment(env.home, async () => {
      const reported: Diagnostic[] = [];
      const ctrl = new PluginUiController(
        new Map(),
        undefined,
        undefined,
        livePluginCatalog({
          cwd: bootProject,
          read: readFreshPluginCatalog,
          reportDiagnostic: (diagnostic) => reported.push(diagnostic),
        }),
      );
      const feed = makeFeedCollector();
      ctrl.handleCommand(
        `run ${JSON.stringify({ id: "d1", namespace: "late", root: late.root, path: "scripts/late.ts" })}`,
        { cwd: sessionProject, setWidget: feed.setWidget },
      );
      const reply = await feed.waitForReply("d1");
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.value, { layers: "boot-project" });
      assert.deepEqual(reported, []);
    });
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

/** A directory holding the host package `hostpkg`, answering 42 (specs/script-tool.md#execution-model). */
function makeHostPackage(): { dir: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-plugin-ui-host-")));
  const dir = join(root, "hostpkg");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hostpkg", main: "lib.cjs" }));
  writeFileSync(join(dir, "lib.cjs"), "exports.answer = 42;");
  return { dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const HOST_PACKAGES_ENV = "PI_DENT_SCRIPT_PACKAGES";

/** Runs `fn` with `PI_DENT_SCRIPT_PACKAGES` set to `value` (or unset), restoring it afterwards. */
async function withHostPackages<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[HOST_PACKAGES_ENV];
  if (value === undefined) delete process.env[HOST_PACKAGES_ENV];
  else process.env[HOST_PACKAGES_ENV] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[HOST_PACKAGES_ENV];
    else process.env[HOST_PACKAGES_ENV] = saved;
  }
}

// specs/script-tool.md#execution-model: the plugin UI call reports each distinct host-package
// problem as one warning diagnostic whose message is the `Script` stderr line, a second call with
// the same value reports nothing, and the call still imports the entries not refused.
test("reports a host-package problem as one warning and not again", async () => {
  const host = makeHostPackage();
  const fx = makePluginFixture();
  const problem = `PI_DENT_SCRIPT_PACKAGES: relative: "hostpkg" is not an absolute path`;
  try {
    fx.writeScript(
      "scripts/uses-host.ts",
      'import { answer } from "hostpkg";\nexport default answer;',
    );
    const reported: Diagnostic[] = [];
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      undefined,
      undefined,
      livePluginCatalog({
        pluginIndex: fx.pluginIndex,
        reportDiagnostic: (diagnostic) => reported.push(diagnostic),
      }),
    );
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };
    const run = (id: string): Promise<ParsedUiRecord> => {
      ctrl.handleCommand(
        `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path: "scripts/uses-host.ts" })}`,
        ctx,
      );
      return feed.waitForReply(id);
    };

    await withHostPackages(JSON.stringify({ hostpkg: host.dir, relative: "hostpkg" }), async () => {
      const first = await run("hp1");
      assert.equal(first.ok, true);
      assert.equal(first.value, 42);
      assert.deepEqual(reported, [{ level: "warning", message: problem }]);

      const second = await run("hp2");
      assert.equal(second.ok, true);
      assert.equal(second.value, 42);
      assert.deepEqual(reported, [{ level: "warning", message: problem }]);
    });
  } finally {
    fx.cleanup();
    host.cleanup();
  }
});

// specs/script-tool.md#execution-model: a problem line the earlier calls did not produce is a new
// diagnostic, and the call with no host packages still runs.
test("reports a host-package problem a later call produces anew", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript("scripts/plain.ts", "export default 1;");
    const reported: Diagnostic[] = [];
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      undefined,
      undefined,
      livePluginCatalog({
        pluginIndex: fx.pluginIndex,
        reportDiagnostic: (diagnostic) => reported.push(diagnostic),
      }),
    );
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };
    const run = (id: string): Promise<ParsedUiRecord> => {
      ctrl.handleCommand(
        `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path: "scripts/plain.ts" })}`,
        ctx,
      );
      return feed.waitForReply(id);
    };

    await withHostPackages(JSON.stringify({ relative: "hostpkg" }), async () => {
      assert.equal((await run("hn1")).ok, true);
    });
    assert.deepEqual(reported, [
      {
        level: "warning",
        message: `PI_DENT_SCRIPT_PACKAGES: relative: "hostpkg" is not an absolute path`,
      },
    ]);

    await withHostPackages("[]", async () => {
      const reply = await run("hn2");
      assert.equal(reply.ok, true);
      assert.equal(reply.value, 1);
    });
    assert.deepEqual(reported, [
      {
        level: "warning",
        message: `PI_DENT_SCRIPT_PACKAGES: relative: "hostpkg" is not an absolute path`,
      },
      { level: "warning", message: "PI_DENT_SCRIPT_PACKAGES: not a JSON object" },
    ]);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#run: a malformed `run` payload starts no script, sends no reply, and reports one warning.
test("reports a malformed /dent-ui run payload as one warning and starts nothing", () => {
  const reported: Diagnostic[] = [];
  const ctrl = new PluginUiController(
    new Map(),
    undefined,
    undefined,
    livePluginCatalog({ reportDiagnostic: (diagnostic) => reported.push(diagnostic) }),
  );
  const widgets: WidgetEvent[] = [];
  const ctx = {
    cwd: "",
    setWidget: (key: string, lines: string[] | undefined) => widgets.push({ key, lines }),
  };
  ctrl.handleCommand("run {not json", ctx);
  ctrl.handleCommand(`run ${JSON.stringify({ namespace: "demo" })}`, ctx);
  assert.deepEqual(reported, [
    {
      level: "warning",
      message: "plugin-ui: /dent-ui run payload is not valid JSON; no effect",
    },
    {
      level: "warning",
      message: "plugin-ui: /dent-ui run payload needs a non-empty string id; no effect",
    },
  ]);
  assert.deepEqual(widgets, []);
  assert.equal(ctrl.activeCount(), 0);
});

// specs/plugin-ui.md#cancel: a malformed `cancel` payload changes nothing and reports one warning.
test("reports a malformed /dent-ui cancel payload as one warning and cancels nothing", () => {
  const reported: Diagnostic[] = [];
  const ctrl = new PluginUiController(
    new Map(),
    undefined,
    undefined,
    livePluginCatalog({ reportDiagnostic: (diagnostic) => reported.push(diagnostic) }),
  );
  ctrl.handleCommand("cancel {not json", { cwd: "", setWidget: () => {} });
  ctrl.handleCommand(`cancel ${JSON.stringify({ ids: ["a", 1] })}`, {
    cwd: "",
    setWidget: () => {},
  });
  assert.deepEqual(reported, [
    {
      level: "warning",
      message: "plugin-ui: /dent-ui cancel payload is not valid JSON; no effect",
    },
    {
      level: "warning",
      message: "plugin-ui: /dent-ui cancel payload needs an ids array of strings; no effect",
    },
  ]);
});

// specs/plugin-ui.md#run: a plugin UI call's `dent.state.onChange` failure is one warning diagnostic
// with the namespace in it, in place of the stderr line a `Script` call writes
// (specs/plugin-state.md#dent-state), and nothing about it reaches the UI feed.
test("reports a plugin UI call's onChange failure as one warning and nothing on the feed", async () => {
  const fx = makePluginFixture();
  try {
    fx.writeScript(
      "scripts/onchange.ts",
      `
        dent.state.onChange(() => {
          throw new Error("listener boom");
        });
        await dent.state.set("k", 1);
        return "done";
      `,
    );
    const reported: Diagnostic[] = [];
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      undefined,
      undefined,
      livePluginCatalog({
        pluginIndex: fx.pluginIndex,
        reportDiagnostic: (diagnostic) => reported.push(diagnostic),
      }),
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "oc1", namespace: "demo", root: fx.pluginRoot, path: "scripts/onchange.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("oc1");
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.value, "done");
    assert.deepEqual(reported, [
      { level: "warning", message: "plugin-ui: demo: state.onChange failed: listener boom" },
    ]);
    assert.deepEqual(feed.records, [reply]);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#run, specs/plugin-state.md#dent-state: when the report of a plugin UI call's
// `dent.state.onChange` failure fails, the call's stderr carries the line a `Script` call writes.
test("leaves the stderr line when a plugin UI call's onChange report fails", async () => {
  const fx = makePluginFixture();
  try {
    // The reporter a plugin UI call gives its run: the live catalog's, which throws when its
    // diagnostic report fails.
    const catalog = livePluginCatalog({
      pluginIndex: fx.pluginIndex,
      reportDiagnostic: () => {
        throw new Error("notify failed");
      },
    });
    const handle = runScript({
      code: `
        dent.state.onChange(() => {
          throw new Error("listener boom");
        });
        await dent.state.set("k", 1);
        return "done";
      `,
      filename: join(fx.pluginRoot, "scripts", "onchange.ts"),
      cwd: fx.dir,
      input: { ui: null },
      aliases: {},
      uiCall: true,
      pluginNamespace: "demo",
      stateWorkspaceRoot: fx.dir,
      reportStateWatchFailure: (failure) =>
        catalog.reportOrThrow({ level: "warning", message: `plugin-ui: demo: ${failure}` }),
    });
    const result = await handle.promise;
    assert.equal(result.exitReason, "ok");
    assert.equal(result.stderr, "pi-dent: state.onChange failed: listener boom\n");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#run, specs/plugin-state.md#watching: a corrupt store watched by a plugin UI call
// reports one warning per run of failed watch reads, as the seen lines of a `Script` call would.
test("reports a corrupt store's failed watch reads of a plugin UI call once per run", async () => {
  const fx = makePluginFixture();
  try {
    const store = pluginStatePaths({
      namespace: "demo",
      scope: "workspace",
      workspaceRoot: fx.dir,
    });
    mkdirSync(store.storeDir, { recursive: true });
    writeFileSync(store.storeFile, "{corrupt", "utf8");
    fx.writeScript(
      "scripts/poll.ts",
      `
        import { writeFileSync } from "node:fs";
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const store = ${JSON.stringify(store.storeFile)};
        dent.state.onChange(() => {});
        await sleep(1000);
        writeFileSync(store, JSON.stringify({ version: 1, entries: {} }));
        await sleep(600);
        writeFileSync(store, "{corrupt");
        await sleep(600);
        return "done";
      `,
    );
    const reported: Diagnostic[] = [];
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      undefined,
      undefined,
      livePluginCatalog({
        pluginIndex: fx.pluginIndex,
        reportDiagnostic: (diagnostic) => reported.push(diagnostic),
      }),
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "oc2", namespace: "demo", root: fx.pluginRoot, path: "scripts/poll.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget },
    );
    const reply = await feed.waitForReply("oc2");
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reported.length, 2, JSON.stringify(reported));
    for (const diagnostic of reported) {
      assert.equal(diagnostic.level, "warning");
      assert.match(
        diagnostic.message,
        /^plugin-ui: demo: state\.onChange failed: Plugin state store is corrupt /,
      );
    }
    assert.deepEqual(feed.records, [reply]);
  } finally {
    fx.cleanup();
  }
});
