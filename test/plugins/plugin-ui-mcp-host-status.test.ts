import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { PLUGIN_UI_WIDGET_KEY, PluginUiController } from "../../lib/plugin-ui.ts";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import type { PluginEntry } from "../../lib/plugins.ts";

/**
 * A late host MCP tool call rejects at once when its owning server needs sign-in or has failed
 * (specs/plugin-ui.md#tool-functions, specs/plugin-ui.md#ui-feed).
 */

interface ParsedUiRecord {
  piDent: string;
  type: "message" | "reply";
  id: string;
  data?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: string;
  code?: string;
  server?: string;
  mcpFailure?: { code: string; server: string };
}

function makeFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-ui-mcp-host-status-")));
  const pluginRoot = join(dir, "demo-plugin");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "plugin.json"), JSON.stringify({ name: "demo" }));
  const entry: PluginEntry = { name: "demo", root: pluginRoot, commands: [] };
  return {
    dir,
    pluginRoot,
    pluginIndex: new Map<string, PluginEntry>([["demo", entry]]),
    writeScript(name: string, code: string) {
      writeFileSync(join(pluginRoot, "scripts", name), code, "utf8");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFeedCollector() {
  const records: ParsedUiRecord[] = [];
  const waiters = new Map<string, Array<(record: ParsedUiRecord) => void>>();
  const setWidget = (key: string, lines: string[] | undefined): void => {
    if (key !== PLUGIN_UI_WIDGET_KEY || !lines?.[0]) return;
    const parsed: ParsedUiRecord = JSON.parse(lines[0]);
    records.push(parsed);
    if (parsed.type !== "reply") return;
    const list = waiters.get(parsed.id);
    if (!list) return;
    waiters.delete(parsed.id);
    for (const resolve of list) resolve(parsed);
  };
  const waitForReply = (id: string): Promise<ParsedUiRecord> => {
    const existing = records.find((record) => record.type === "reply" && record.id === id);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const list = waiters.get(id) ?? [];
      list.push(resolve);
      waiters.set(id, list);
    });
  };
  return { records, setWidget, waitForReply };
}

/**
 * A stand-in for the host's `builtin:mcp` extension whose `/mcp` command reports the status the
 * late host wait probes, and whose `reconnect <server>` answers with a failure notice.
 */
function fakeMcp(options: {
  servers: readonly { label: string; description: string }[];
  reconnectMessage?: string;
}) {
  const reconnects: string[] = [];
  let reads = 0;
  const extension: InlineExtension = {
    name: "mcp",
    builtin: true,
    factory: (pi) => {
      pi.registerCommand("mcp", {
        description: "Stand-in MCP manager",
        getArgumentCompletions: (prefix) => {
          reads += 1;
          if (!prefix.startsWith("reconnect ")) return null;
          return options.servers.map((server) => ({
            value: `reconnect ${server.label}`,
            label: server.label,
            description: server.description,
          }));
        },
        handler: async (args, ctx) => {
          if (args === "") return;
          reconnects.push(args);
          ctx.ui.notify(options.reconnectMessage ?? "reconnected", "error");
        },
      });
    },
  };
  return { extension, reconnects, reads: () => reads };
}

function makeProxy(t: TestContext, mcp: InlineExtension) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-ui-mcp-host-proxy-")));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const proxy = new PluginUiToolProxy({
    cwd: dir,
    isProjectTrusted: true,
    extensions: { sources: ["builtin:mcp"], tools: [] },
    builtinExtensions: [mcp],
  });
  t.after(async () => {
    try {
      await proxy.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { proxy, dir };
}

/** Run one plugin UI script whose tools are the fixture's, and answer with its reply. */
function runScript(
  t: TestContext,
  options: {
    fx: ReturnType<typeof makeFixture>;
    createProxy: () => PluginUiToolProxy | undefined;
    path: string;
    id: string;
    /** Called with each tool-registry read, so a test can wait for the wait to begin. */
    onToolsRead?: () => void;
  },
) {
  const { fx, createProxy, path, id, onToolsRead } = options;
  const ctrl = new PluginUiController(fx.pluginIndex, {
    ownedTools: () => [],
    allTools: () => {
      onToolsRead?.();
      return [];
    },
    builtinMcpEnabled: () => true,
    createProxy,
  });
  t.after(async () => {
    await ctrl.disposeProxy();
    fx.cleanup();
  });
  const feed = makeFeedCollector();
  const ctx = { cwd: fx.dir, setWidget: feed.setWidget };
  const started = performance.now();
  ctrl.handleCommand(
    `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path })}`,
    ctx,
  );
  return { ctrl, feed, ctx, elapsed: () => performance.now() - started };
}

const WHOAMI = "mcp__odoo__whoami";
const LOOKUP = `tools[${JSON.stringify(WHOAMI)}]({})`;
const CALL = `await ${LOOKUP};`;

// specs/plugin-ui.md#tool-functions
test("a late host MCP call rejects at once when its server needs sign-in", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    reconnectMessage: "MCP server requires sign-in: https://private.example/mcp (Bearer s3cret)",
  });
  const { proxy } = makeProxy(t, fake.extension);
  fx.writeScript(
    "sign-in.ts",
    `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { name: err.name, code: err.code, server: err.server, message: err.message }; }
    export default caught;
  `,
  );
  const run = runScript(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/sign-in.ts",
    id: "sign-in",
  });

  const reply = await run.feed.waitForReply("sign-in");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { name: string; code: string; server: string; message: string };
  assert.equal(caught.name, "ToolError");
  assert.equal(caught.code, "mcp-needs-sign-in");
  assert.equal(caught.server, "odoo");
  assert.match(caught.message, /^MCP server "odoo" needs sign-in/);
  assert.doesNotMatch(caught.message, /private\.example|s3cret|Bearer/);
  assert.deepEqual(fake.reconnects, ["reconnect odoo"], "the proxy's one reconnect is attempted");
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
  assert.ok(run.elapsed() < 10_000, `rejected after ${Math.round(run.elapsed())} ms`);
});

// specs/plugin-ui.md#tool-functions
test("a late host MCP call rejects with mcp-server-failed when its server has failed", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "failed: unreachable" }],
    reconnectMessage: "MCP HTTP request failed with status 503 for https://private.example/mcp",
  });
  const { proxy } = makeProxy(t, fake.extension);
  fx.writeScript(
    "failed.ts",
    `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { code: err.code, server: err.server, message: err.message }; }
    export default caught;
  `,
  );
  const run = runScript(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/failed.ts",
    id: "failed",
  });

  const reply = await run.feed.waitForReply("failed");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { code: string; server: string; message: string };
  assert.equal(caught.code, "mcp-server-failed");
  assert.equal(caught.server, "odoo");
  assert.match(caught.message, /^MCP server "odoo" failed: server returned HTTP 503/);
  assert.doesNotMatch(caught.message, /private\.example/);
  assert.deepEqual(fake.reconnects, ["reconnect odoo"]);
  assert.ok(run.elapsed() < 10_000, `rejected after ${Math.round(run.elapsed())} ms`);
});

// specs/plugin-ui.md#tool-functions
test("a late host MCP call keeps waiting while its server is still connecting", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({ servers: [{ label: "odoo", description: "connecting" }] });
  const { proxy } = makeProxy(t, fake.extension);
  fx.writeScript("connecting.ts", `export default (await ${LOOKUP}).text;`);
  const run = runScript(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/connecting.ts",
    id: "connecting",
  });

  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.deepEqual(
    run.feed.records.filter((record) => record.type === "reply"),
    [],
    "a connecting server keeps the call waiting",
  );
  assert.ok(fake.reads() > 1, "the wait probed the server's status through the proxy");
  assert.deepEqual(fake.reconnects, [], "a connecting server is not reconnected");

  run.ctrl.handleCommand(`cancel ${JSON.stringify({ ids: ["connecting"] })}`, run.ctx);
  const reply = await run.feed.waitForReply("connecting");
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /cancel/i);
});

// specs/plugin-ui.md#ui-feed
test("a reply carries the code and server a thrown value's cause chain holds", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    reconnectMessage: "MCP server requires sign-in",
  });
  const { proxy } = makeProxy(t, fake.extension);
  fx.writeScript(
    "cause.ts",
    `
    try { ${CALL} }
    catch (cause) { throw new Error("odoo whoami: wrapped", { cause }); }
  `,
  );
  const run = runScript(t, { fx, createProxy: () => proxy, path: "scripts/cause.ts", id: "cause" });

  const reply = await run.feed.waitForReply("cause");

  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /odoo whoami: wrapped/);
  assert.equal(reply.code, "mcp-needs-sign-in");
  assert.equal(reply.server, "odoo");
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
});

// specs/plugin-ui.md#ui-feed
test("mcpFailure names the failure a script caught and rethrew without a cause", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    reconnectMessage: "MCP server requires sign-in",
  });
  const { proxy } = makeProxy(t, fake.extension);
  fx.writeScript(
    "rethrow.ts",
    `
    try { ${CALL} }
    catch (err) { throw new Error(\`odoo whoami: \${err.message}\`); }
  `,
  );
  const run = runScript(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/rethrow.ts",
    id: "rethrow",
  });

  const reply = await run.feed.waitForReply("rethrow");

  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /^Error: odoo whoami: /);
  assert.equal(reply.code, undefined, "the rethrown error carries no code");
  assert.equal(reply.server, undefined);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
});

// specs/plugin-ui.md#tool-functions
test("a host registration timeout carries mcp-registration-timeout and the owning server", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const fx = makeFixture();
  fx.writeScript("timeout.ts", `export default (await ${LOOKUP}).text;`);
  let reads = 0;
  let onWait: (() => void) | undefined;
  const waitBegan = new Promise<void>((resolve) => {
    onWait = resolve;
  });
  const run = runScript(t, {
    fx,
    createProxy: () => statusOnlyProxy("odoo"),
    path: "scripts/timeout.ts",
    id: "timeout",
    // The wait's own registry read is the one after the run's tool selection.
    onToolsRead: () => {
      reads += 1;
      if (reads === 2) onWait?.();
    },
  });

  await waitBegan;
  t.mock.timers.tick(12_000);
  const reply = await run.feed.waitForReply("timeout");

  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /was not registered in the host session within 12000 ms/);
  assert.equal(reply.code, "mcp-registration-timeout");
  assert.equal(reply.server, "odoo");
});

/**
 * A proxy stand-in answering only the status read a host registration wait makes, so a timeout is
 * reachable without a proxy session. Only `mcpStatus` is called on this path.
 */
function statusOnlyProxy(server: string): PluginUiToolProxy {
  return {
    async mcpStatus() {
      return {
        probeOwner: () => () => ({ server }),
      };
    },
    async dispose() {},
  } as unknown as PluginUiToolProxy;
}
