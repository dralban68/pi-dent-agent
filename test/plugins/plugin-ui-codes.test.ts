import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import {
  asUiCallableTool,
  PLUGIN_UI_PAYLOAD_CAP_BYTES,
  PLUGIN_UI_RUN_OVERRIDE_EVENT,
  PLUGIN_UI_WIDGET_KEY,
  PluginUiController,
  type PluginUiRunOverrideRequest,
  type PluginUiCommandContext,
  type PluginUiToolDeps,
} from "../../lib/plugin-ui.ts";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import type { PluginEntry } from "../../lib/plugins.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";

// The codes a plugin UI run's failure carries (specs/plugin-ui.md#ui-feed), read through the
// reply a run writes to the UI feed.

interface ReplyRecord {
  id: string;
  ok: boolean;
  error?: string;
  value?: unknown;
  code?: string;
  server?: string;
  detail?: string;
}

function makeFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-plugin-ui-codes-")));
  const pluginRoot = join(dir, "demo-plugin");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "plugin.json"), JSON.stringify({ name: "demo" }));
  const entry: PluginEntry = { name: "demo", root: pluginRoot, commands: [] };
  const pluginIndex = new Map<string, PluginEntry>([["demo", entry]]);
  const writeScript = (relPath: string, code: string): void => {
    writeFileSync(join(pluginRoot, relPath), code, "utf8");
  };
  return {
    dir,
    pluginRoot,
    pluginIndex,
    writeScript,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Collects the reply records of the UI feed; `reply(id, n)` resolves to the n-th reply of `id`. */
function makeFeed() {
  const records: ReplyRecord[] = [];
  const waiters: Array<{ id: string; index: number; resolve: (record: ReplyRecord) => void }> = [];
  const setWidget = (key: string, lines: string[] | undefined): void => {
    if (key !== PLUGIN_UI_WIDGET_KEY || lines?.length !== 1 || lines[0] === undefined) return;
    const record = JSON.parse(lines[0]) as { type: string } & ReplyRecord;
    if (record.type !== "reply") return;
    records.push(record);
    for (const waiter of waiters.splice(0)) {
      const found = records.filter((r) => r.id === waiter.id)[waiter.index];
      if (found) waiter.resolve(found);
      else waiters.push(waiter);
    }
  };
  const reply = (id: string, index = 0): Promise<ReplyRecord> =>
    new Promise((resolve) => {
      const found = records.filter((r) => r.id === id)[index];
      if (found) resolve(found);
      else waiters.push({ id, index, resolve });
    });
  return { setWidget, reply };
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

/** Runs one `run` request and resolves to its reply. */
async function runOnce(
  ctrl: PluginUiController,
  feed: ReturnType<typeof makeFeed>,
  cwd: string,
  payload: Record<string, unknown>,
): Promise<ReplyRecord> {
  const ctx: PluginUiCommandContext = { cwd, setWidget: feed.setWidget };
  const replied = feed.reply(String(payload.id));
  ctrl.handleCommand(`run ${JSON.stringify(payload)}`, ctx);
  return replied;
}

// specs/plugin-ui.md#run: each refusal before a script starts names its code.
test("a run refused before any script starts carries the code of its failure", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript("scripts/x.ts", "export default 1;");
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeed();
    const base = { namespace: "demo", root: fx.pluginRoot, path: "scripts/x.ts" };
    const cases: Array<{ id: string; payload: Record<string, unknown>; code: string }> = [
      { id: "ns-empty", payload: { ...base, namespace: "" }, code: "plugin-not-found" },
      { id: "ns-missing", payload: { ...base, namespace: "missing" }, code: "plugin-not-found" },
      { id: "root", payload: { ...base, root: `${fx.pluginRoot}-other` }, code: "root-mismatch" },
      { id: "check-type", payload: { ...base, check: 5 }, code: "invalid-check" },
      { id: "round-alone", payload: { ...base, round: "r" }, code: "invalid-round" },
      { id: "check-unknown", payload: { ...base, check: "c" }, code: "unknown-check" },
      { id: "path-type", payload: { ...base, path: 5 }, code: "invalid-path" },
      {
        id: "path-escape",
        payload: { ...base, path: "scripts/../plugin.json" },
        code: "invalid-path",
      },
      {
        id: "unreadable",
        payload: { ...base, path: "scripts/nope.ts" },
        code: "script-unreadable",
      },
    ];
    for (const { id, payload, code } of cases) {
      const reply = await runOnce(ctrl, feed, fx.dir, { ...payload, id });
      assert.equal(reply.ok, false, id);
      assert.equal(reply.code, code, `${id}: ${reply.error}`);
      assert.equal(reply.server, undefined, id);
      assert.equal(reply.detail, undefined, id);
    }
    assert.equal(
      (await runOnce(ctrl, feed, fx.dir, { ...base, namespace: "", id: "ns-text" })).error,
      "Invalid plugin namespace",
    );
    assert.equal(
      (await runOnce(ctrl, feed, fx.dir, { ...base, namespace: "missing", id: "ns-text2" })).error,
      'Plugin "missing" not found in the configuration',
    );
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#run, step 4: a refusal of the run override names its code.
test("a check the run override refuses carries check-refused, and a round without a string is invalid-round", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript("scripts/x.ts", "export default 1;");
    const events = {
      emit(channel: string, data: unknown): void {
        if (channel !== PLUGIN_UI_RUN_OVERRIDE_EVENT) return;
        const request = data as PluginUiRunOverrideRequest;
        request.result = { ok: false, error: "refused by test" };
      },
    };
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, events);
    const feed = makeFeed();
    const base = { namespace: "demo", root: fx.pluginRoot, path: "scripts/x.ts" };
    const refused = await runOnce(ctrl, feed, fx.dir, { ...base, id: "refused", check: "c" });
    assert.equal(refused.code, "check-refused");
    assert.equal(refused.error, "refused by test");
    const round = await runOnce(ctrl, feed, fx.dir, { ...base, id: "round", check: "c", round: 7 });
    assert.equal(round.code, "invalid-round");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#plugin-admission: a failed read names config-read-failed and its detail.
test("a late configuration read that throws replies config-read-failed with its message as detail", async () => {
  const fx = makeFixture();
  try {
    const live = livePluginCatalog({
      pluginIndex: fx.pluginIndex,
      read: () => {
        throw new Error("EACCES: boom");
      },
    });
    const ctrl = new PluginUiController(fx.pluginIndex, undefined, undefined, live);
    const reply = await runOnce(ctrl, makeFeed(), fx.dir, {
      id: "late",
      namespace: "ghost",
      root: fx.pluginRoot,
      path: "scripts/x.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "config-read-failed");
    assert.equal(reply.detail, "EACCES: boom");
    assert.equal(reply.error, 'Failed to read the configuration for plugin "ghost": EACCES: boom');
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#run, #ui-feed: a duplicate id, a cancel and the run's own outcomes.
test("duplicate-id, cancelled, exit-nonzero and script-threw replies carry their codes", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript("scripts/hold.ts", "await new Promise((r) => setTimeout(r, 60_000));");
    fx.writeScript("scripts/exit.ts", "process.exit(3);");
    fx.writeScript("scripts/threw.ts", 'throw new Error("boom");');
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeed();
    const ctx: PluginUiCommandContext = { cwd: fx.dir, setWidget: feed.setWidget };
    const base = { namespace: "demo", root: fx.pluginRoot };

    ctrl.handleCommand(`run ${JSON.stringify({ ...base, id: "h", path: "scripts/hold.ts" })}`, ctx);
    const duplicate = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "h",
      path: "scripts/hold.ts",
    });
    assert.equal(duplicate.code, "duplicate-id");
    assert.equal(duplicate.error, 'UI call "h" is already running');

    const cancelled = feed.reply("h", 1);
    ctrl.handleCommand(`cancel ${JSON.stringify({ ids: ["h"] })}`, ctx);
    const cancelReply = await cancelled;
    assert.equal(cancelReply.code, "cancelled");

    const exited = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "exit",
      path: "scripts/exit.ts",
    });
    assert.equal(exited.ok, false);
    assert.equal(exited.code, "exit-nonzero");
    assert.equal(exited.error, "Script exited with code 3");

    const threw = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "threw",
      path: "scripts/threw.ts",
    });
    assert.equal(threw.ok, false);
    assert.equal(threw.code, "script-threw");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#dent-ui and #ui-feed: the payload failures name their codes, both thrown into
// the script and returned as the run's reply.
test("payload failures carry invalid-value and value-too-large, thrown and returned", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript(
      "scripts/send-invalid.ts",
      "let code;\ntry { dent.ui.send(() => 1); } catch (error) { code = error.code; }\nexport default code;",
    );
    fx.writeScript(
      "scripts/send-large.ts",
      `let code;\ntry { dent.ui.send("x".repeat(${PLUGIN_UI_PAYLOAD_CAP_BYTES})); } catch (error) { code = error.code; }\nexport default code;`,
    );
    fx.writeScript("scripts/return-fn.ts", "export default () => 1;");
    fx.writeScript(
      "scripts/return-large.ts",
      `export default "x".repeat(${PLUGIN_UI_PAYLOAD_CAP_BYTES});`,
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const feed = makeFeed();
    const base = { namespace: "demo", root: fx.pluginRoot };

    const invalid = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "send-invalid",
      path: "scripts/send-invalid.ts",
    });
    assert.equal(invalid.ok, true, invalid.error);
    assert.equal(invalid.value, "invalid-value");

    const large = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "send-large",
      path: "scripts/send-large.ts",
    });
    assert.equal(large.value, "value-too-large");

    const returnedFn = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "return-fn",
      path: "scripts/return-fn.ts",
    });
    assert.equal(returnedFn.ok, false);
    assert.equal(returnedFn.code, "invalid-value");

    const returnedLarge = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "return-large",
      path: "scripts/return-large.ts",
    });
    assert.equal(returnedLarge.ok, false);
    assert.equal(returnedLarge.code, "value-too-large");

    fx.writeScript(
      "scripts/return-getter.ts",
      'export default { get a() { throw new Error("g-boom"); } };',
    );
    const returnedGetter = await runOnce(ctrl, feed, fx.dir, {
      ...base,
      id: "return-getter",
      path: "scripts/return-getter.ts",
    });
    assert.equal(returnedGetter.ok, false);
    assert.equal(returnedGetter.code, "invalid-value");
    assert.match(String(returnedGetter.error), /^Return value must be a JSON-compatible value/);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-functions, #tool-proxy: the tool functions' rejections carry their codes.
test("tool rejections carry tool-error, tool-unavailable and proxy-failed", async () => {
  const fx = makeFixture();
  try {
    const schema = { type: "object", properties: {} } as const;
    const boom = defineTool({
      name: "Boom",
      label: "Boom",
      description: "fails",
      parameters: Type.Object({}),
      async execute() {
        throw new Error("boom failed");
      },
    });
    const rejectionCode = (name: string): string => `let code;
try { await tools.${name}({}); } catch (error) { code = error.code; }
export default code;`;
    fx.writeScript("scripts/tool-error.ts", rejectionCode("Boom"));
    fx.writeScript("scripts/tool-unavailable.ts", rejectionCode("Gone"));
    fx.writeScript("scripts/proxy-failed.ts", rejectionCode("Ext"));
    const feed = makeFeed();
    const base = { namespace: "demo", root: fx.pluginRoot };

    const direct: PluginUiToolDeps = {
      ownedTools: () => [asUiCallableTool(boom)],
      reportWarning: () => undefined,
    };
    const directCtrl = new PluginUiController(fx.pluginIndex, direct);
    const failed = await runOnce(directCtrl, feed, fx.dir, {
      ...base,
      id: "tool-error",
      path: "scripts/tool-error.ts",
    });
    assert.equal(failed.value, "tool-error");

    const unavailable: PluginUiToolDeps = {
      ownedTools: () => [],
      allTools: () => [{ name: "Gone", description: "gone", parameters: schema }],
      reportWarning: () => undefined,
    };
    const unavailableCtrl = new PluginUiController(fx.pluginIndex, unavailable);
    const gone = await runOnce(unavailableCtrl, feed, fx.dir, {
      ...base,
      id: "tool-unavailable",
      path: "scripts/tool-unavailable.ts",
    });
    assert.equal(gone.value, "tool-unavailable");

    const proxied: PluginUiToolDeps = {
      ownedTools: () => [],
      allTools: () => [{ name: "Ext", description: "ext", parameters: schema }],
      createProxy: () => undefined,
      reportWarning: () => undefined,
    };
    const proxiedCtrl = new PluginUiController(fx.pluginIndex, proxied);
    const noHost = await runOnce(proxiedCtrl, feed, fx.dir, {
      ...base,
      id: "proxy-failed",
      path: "scripts/proxy-failed.ts",
    });
    assert.equal(noHost.value, "proxy-failed");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-proxy: a call on a disposed proxy rejects with proxy-ended.
test("a proxied call on a disposed proxy rejects with proxy-ended", async () => {
  const proxy = new PluginUiToolProxy({
    cwd: "",
    isProjectTrusted: false,
    extensions: { sources: [], tools: [] } as unknown as ConstructorParameters<
      typeof PluginUiToolProxy
    >[0]["extensions"],
    reportWarning: () => undefined,
  });
  await proxy.dispose();
  const rejection = await proxy.call("Ext", {}, new AbortController().signal, undefined).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.equal(codeOf(rejection), "proxy-ended");
  assert.match(String((rejection as Error).message), /Plugin UI proxy session ended/);
});

// specs/plugin-ui.md#ui-feed: a thrown value's own string code is the reply's code.
test("a thrown value's own code is the reply's code", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript(
      "scripts/own-code.ts",
      'throw Object.assign(new Error("x"), { code: "my-code" });',
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const reply = await runOnce(ctrl, makeFeed(), fx.dir, {
      id: "own",
      namespace: "demo",
      root: fx.pluginRoot,
      path: "scripts/own-code.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "my-code");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#ui-feed: an MCP failure on the cause chain names its own code and server, ahead of the thrown value's own code.
test("an MCP failure on the cause chain wins over the thrown value's own code", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript(
      "scripts/mcp-cause.ts",
      'throw Object.assign(new Error("outer"), { code: "my-code", cause: { code: "mcp-server-failed", server: "srv" } });',
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const reply = await runOnce(ctrl, makeFeed(), fx.dir, {
      id: "mcp-cause",
      namespace: "demo",
      root: fx.pluginRoot,
      path: "scripts/mcp-cause.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "mcp-server-failed");
    assert.equal(reply.server, "srv");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-state.md#dent-state: dent.state.onChange's non-function listener rejects with invalid-listener.
test("dent.state.onChange rejects a non-function listener with invalid-listener", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript(
      "scripts/listener.ts",
      `try { dent.state.onChange("bad"); } catch (error) {
  throw Object.assign(new Error(error.name + ': ' + error.message), { code: error.code });
}`,
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const reply = await runOnce(ctrl, makeFeed(), fx.dir, {
      id: "listener",
      namespace: "demo",
      root: fx.pluginRoot,
      path: "scripts/listener.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "invalid-listener");
    assert.match(String(reply.error), /TypeError: onChange listener must be a function$/);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#ui-feed: a throwing getter on the thrown value reads as not carried, not as the trap's error.
test("a throwing getOwnPropertyDescriptor on a thrown Proxy keeps the thrown error", async () => {
  const fx = makeFixture();
  try {
    fx.writeScript(
      "scripts/proxy-throw.ts",
      `throw new Proxy(new Error("x"), { getOwnPropertyDescriptor() { throw new Error("trap"); } });`,
    );
    const ctrl = new PluginUiController(fx.pluginIndex);
    const reply = await runOnce(ctrl, makeFeed(), fx.dir, {
      id: "proxy-throw",
      namespace: "demo",
      root: fx.pluginRoot,
      path: "scripts/proxy-throw.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "script-threw");
    assert.match(String(reply.error), /^Error: x$/);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#ui-feed and specs/package.md#worker-execargv: an invalid worker execArgv
// fails the run's start.
test("a run whose worker execArgv is invalid fails to start with start-failed", async () => {
  const fx = makeFixture();
  const saved = process.env.PI_DENT_WORKER_EXECARGV;
  process.env.PI_DENT_WORKER_EXECARGV = "[1]";
  try {
    fx.writeScript("scripts/x.ts", "export default 1;");
    const reply = await runOnce(new PluginUiController(fx.pluginIndex), makeFeed(), fx.dir, {
      id: "argv",
      namespace: "demo",
      root: fx.pluginRoot,
      path: "scripts/x.ts",
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "start-failed");
    assert.match(
      reply.error ?? "",
      /^Failed to start script: PI_DENT_WORKER_EXECARGV must be a JSON array of strings: /,
    );
  } finally {
    if (saved === undefined) delete process.env.PI_DENT_WORKER_EXECARGV;
    else process.env.PI_DENT_WORKER_EXECARGV = saved;
    fx.cleanup();
  }
});
