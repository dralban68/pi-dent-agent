import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  PLUGIN_UI_WIDGET_KEY,
  PluginUiController,
  type SessionToolInfo,
} from "../../lib/plugin-ui.ts";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import type { PluginEntry } from "../../lib/plugins.ts";

/**
 * A late host MCP tool call rejects at once when its owning server needs sign-in or has failed
 * (specs/plugin-ui.md#tool-functions, specs/plugin-ui.md#tool-proxy, specs/plugin-ui.md#ui-feed).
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * A stand-in for the host's `builtin:mcp` extension whose `/mcp` command reports the status the
 * late host wait probes, and whose `reconnect <server>` answers with a failure notice.
 */
function fakeMcp(options: {
  servers?: readonly { label: string; description: string }[];
  reconnectMessage?: string;
  /** Makes the status read fail, as a proxy whose MCP manager cannot report status does. */
  statusUnreadable?: boolean;
  /** A tool the proxy registers, whose every call fails with `failure`. */
  tool?: { name: string; failure: string };
  /** The description every server reports once a reconnect ran. */
  afterReconnect?: string;
  /** Status reads that never settle, so a read slower than any bound. */
  statusStalls?: boolean;
}) {
  const reconnects: string[] = [];
  let reads = 0;
  let servers = options.servers ?? [];
  const extension: InlineExtension = {
    name: "mcp",
    builtin: true,
    factory: (pi) => {
      if (options.tool !== undefined) {
        const { name, failure } = options.tool;
        pi.registerTool({
          name,
          label: name,
          description: "A stand-in MCP tool that fails",
          parameters: Type.Object({}),
          async execute() {
            throw new Error(failure);
          },
        });
      }
      pi.registerCommand("mcp", {
        description: "Stand-in MCP manager",
        getArgumentCompletions: (prefix) => {
          reads += 1;
          if (options.statusUnreadable === true) {
            throw new Error("the status of the proxy's MCP servers is unavailable");
          }
          if (!prefix.startsWith("reconnect ")) return null;
          return servers.map((server) => ({
            value: `reconnect ${server.label}`,
            label: server.label,
            description: server.description,
          }));
        },
        handler: async (args, ctx) => {
          if (args === "") {
            reads += 1;
            if (options.statusStalls === true) await new Promise(() => {});
            return;
          }
          reconnects.push(args);
          if (options.afterReconnect !== undefined) {
            const description = options.afterReconnect;
            servers = servers.map((server) => ({ ...server, description }));
          }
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
    reportWarning: () => {},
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

type Feed = ReturnType<typeof makeFeedCollector>;

interface RunHandle {
  ctrl: PluginUiController;
  feed: Feed;
  ctx: { cwd: string; setWidget: (key: string, lines: string[] | undefined) => void };
  id: string;
  /** Resolves once the host registration wait reads the tool registry. */
  waitStarted: Promise<void>;
}

/** Run one plugin UI script whose tools are the fixture's. */
function startRun(
  t: TestContext,
  options: {
    fx: ReturnType<typeof makeFixture>;
    createProxy: () => PluginUiToolProxy | undefined;
    path: string;
    id: string;
    /** The host's registered tools (`pi.getAllTools()`). */
    tools?: SessionToolInfo[];
    disabledTools?: ReadonlySet<string>;
    /** The session's warning reporter (specs/plugin-ui.md#tool-proxy); warnings of a test that gives none go nowhere. */
    reportWarning?: (message: string) => void;
  },
): RunHandle {
  const { fx, createProxy, path, id, tools = [], reportWarning = () => {} } = options;
  const began = deferred();
  let reads = 0;
  const ctrl = new PluginUiController(fx.pluginIndex, {
    reportWarning,
    ownedTools: () => [],
    allTools: () => {
      reads += 1;
      // The wait's own registry read is the one after the run's tool selection.
      if (reads === 2) began.resolve();
      return tools;
    },
    builtinMcpEnabled: () => true,
    createProxy,
    disabledTools: options.disabledTools,
  });
  t.after(async () => {
    await ctrl.disposeProxy();
    fx.cleanup();
  });
  const feed = makeFeedCollector();
  const ctx = { cwd: fx.dir, setWidget: feed.setWidget };
  ctrl.handleCommand(
    `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path })}`,
    ctx,
  );
  return { ctrl, feed, ctx, id, waitStarted: began.promise };
}

/** A fake clock for the 50 ms polls and the 12,000 ms deadline of a registration wait. */
function enableFakeClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
}

/** A real timer: `enableFakeClock` replaces `setTimeout`, so a wait on real work keeps its own. */
const realSetTimeout = globalThis.setTimeout;

/** Let the async status reads and the worker's messages run between two clock ticks. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Wait in real time, the fake clock standing still, so another thread gets to run. */
function realPause(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

/** The observables the fake MCP leaves behind while a registration wait progresses. */
type McpProgress = { reads: () => number; reconnects: readonly string[] };

/** Real stillness that ends a tick's work: its status reads, its reconnect and its reply. */
const TICK_QUIET_MS = 4;
/** Real time each 50 ms tick is given, so real work always outruns the fake clock. */
const TICK_PACE_MS = 1;
/** Real stillness a loop waits for at its end, where only a reply's worker hop may still run. */
const END_QUIET_MS = 100;
/** The longest one tick waits for its real work; a longer one is a starved machine, reported. */
const TICK_WAIT_BUDGET_MS = 10_000;

/** Whether the run's reply has arrived (specs/plugin-ui.md#ui-feed). */
function replied(run: RunHandle): boolean {
  return run.feed.records.some((record) => record.type === "reply" && record.id === run.id);
}

/** Everything a tick's real work leaves behind, so a wait can tell progress from stillness. */
function progressOf(run: RunHandle, mcp: McpProgress | undefined): string {
  return `${run.feed.records.length}/${mcp?.reads() ?? 0}/${mcp?.reconnects.length ?? 0}`;
}

/** What a wait starts from: the last progress it saw, and when it saw it. */
interface Quiet {
  seen: string;
  changedAt: number;
}

/**
 * Wait in real time until the run replied or nothing observable changed for `quietMs`. A tick
 * starts status reads and a reconnect, and a reply crosses a worker thread, so stepping the clock
 * on a fixed number of event-loop turns races work that needs real time.
 */
async function untilQuiet(
  run: RunHandle,
  mcp: McpProgress | undefined,
  quietMs: number,
  quiet: Quiet,
): Promise<void> {
  const limit = Date.now() + TICK_WAIT_BUDGET_MS;
  for (;;) {
    await flush();
    if (replied(run)) return;
    const now = Date.now();
    const seen = progressOf(run, mcp);
    if (seen !== quiet.seen) {
      quiet.seen = seen;
      quiet.changedAt = now;
    } else if (now - quiet.changedAt >= quietMs) {
      return;
    }
    assert.ok(now <= limit, `the wait's real work settles within ${TICK_WAIT_BUDGET_MS} ms`);
    await realPause(1);
  }
}

/**
 * Tick the fake clock in 50 ms steps until `done`, waiting after each step for the real work that
 * step started to stop progressing; answers the fake milliseconds it took, or `undefined` when the
 * limit ran out before `done`.
 */
async function tickUntil(
  t: TestContext,
  run: RunHandle,
  mcp: McpProgress | undefined,
  done: () => boolean,
  limit: number,
): Promise<number | undefined> {
  const quiet: Quiet = { seen: progressOf(run, mcp), changedAt: Date.now() };
  let used = 0;
  for (; used < limit; used += 50) {
    t.mock.timers.tick(50);
    // Pace the fake clock against real time: a reply still crossing the worker thread, and a
    // status read a loaded machine has not run yet, need real milliseconds. One real millisecond
    // per 50 ms of fake time keeps them from eating the limit they serve.
    await realPause(TICK_PACE_MS);
    await untilQuiet(run, mcp, TICK_QUIET_MS, quiet);
    if (done()) return used + 50;
  }
  // A rejection the last tick fired still crosses the worker: only real time brings it.
  await untilQuiet(run, mcp, END_QUIET_MS, quiet);
  return done() ? used : undefined;
}

/** Tick the fake clock until the run's reply arrives; answers the fake milliseconds it took. */
function tickUntilReply(
  t: TestContext,
  run: RunHandle,
  mcp: McpProgress | undefined,
  limit = 12_500,
): Promise<number | undefined> {
  return tickUntil(t, run, mcp, () => replied(run), limit);
}

/** Tick the fake clock until the wait reads the owning server's status. */
function tickUntilStatusRead(
  t: TestContext,
  run: RunHandle,
  mcp: McpProgress,
): Promise<number | undefined> {
  return tickUntil(t, run, mcp, () => mcp.reads() > 0, 2_000);
}

/** Let the real worker reach the proxy's status read, bounded by real time (timers are faked). */
async function untilStatusRead(mcp: McpProgress): Promise<void> {
  const limit = Date.now() + 10_000;
  while (mcp.reads() === 0 && Date.now() < limit) {
    await flush();
    if (mcp.reads() === 0) await realPause(1);
  }
  assert.ok(mcp.reads() > 0, "the wait's status read started");
}

function cancelRun(run: RunHandle): Promise<ParsedUiRecord> {
  run.ctrl.handleCommand(`cancel ${JSON.stringify({ ids: [run.id] })}`, run.ctx);
  return run.feed.waitForReply(run.id);
}

/**
 * The call is still waiting once the probe has read the status: 1000 fake milliseconds of polls
 * bring no reply and no reconnect, and the cancel that follows is what settles it.
 */
async function assertStillWaiting(
  t: TestContext,
  run: RunHandle,
  fake: { reconnects: string[]; reads: () => number },
): Promise<void> {
  const read = await tickUntilStatusRead(t, run, fake);
  assert.ok(read !== undefined, "the wait probed the owning server's status through the proxy");
  const used = await tickUntilReply(t, run, fake, 1_000);
  assert.equal(used, undefined, "the call must keep waiting for registration");
  assert.deepEqual(fake.reconnects, [], "no server is reconnected");
  const reply = await cancelRun(run);
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /cancel/i);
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
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript(
    "sign-in.ts",
    `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { name: err.name, code: err.code, server: err.server, message: err.message }; }
    export default caught;
  `,
  );
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/sign-in.ts",
    id: "sign-in",
  });
  await run.waitStarted;

  const used = await tickUntilReply(t, run, fake, 5_000);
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
  assert.ok(used !== undefined && used < 5_000, `rejected after ${used ?? "no"} fake ms`);
});

// specs/plugin-ui.md#tool-functions
test("a late host MCP call rejects with mcp-server-failed when its server has failed", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "failed: unreachable" }],
    reconnectMessage: "MCP HTTP request failed with status 503 for https://private.example/mcp",
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript(
    "failed.ts",
    `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { code: err.code, server: err.server, message: err.message }; }
    export default caught;
  `,
  );
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/failed.ts",
    id: "failed",
  });
  await run.waitStarted;

  const used = await tickUntilReply(t, run, fake, 5_000);
  const reply = await run.feed.waitForReply("failed");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { code: string; server: string; message: string };
  assert.equal(caught.code, "mcp-server-failed");
  assert.equal(caught.server, "odoo");
  assert.match(caught.message, /^MCP server "odoo" failed: server returned HTTP 503/);
  assert.doesNotMatch(caught.message, /private\.example/);
  assert.deepEqual(fake.reconnects, ["reconnect odoo"]);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-server-failed", server: "odoo" });
  assert.ok(used !== undefined && used < 5_000, `rejected after ${used ?? "no"} fake ms`);
});

// specs/plugin-ui.md#tool-functions
test("a late host MCP call keeps waiting while its server is still connecting", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({ servers: [{ label: "odoo", description: "connecting" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("connecting.ts", `export default (await ${LOOKUP}).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/connecting.ts",
    id: "connecting",
  });
  await run.waitStarted;

  await assertStillWaiting(t, run, fake);
});

// specs/plugin-ui.md#tool-proxy
test("a name a shorter failed label only prefixes keeps the call waiting", async (t) => {
  const fx = makeFixture();
  // `a__b` is still starting, so the status lists only `a`; `mcp__a__b__search` is its tool.
  const fake = fakeMcp({ servers: [{ label: "a", description: "failed: unreachable" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript(
    "prefix.ts",
    `export default (await tools[${JSON.stringify("mcp__a__b__search")}]({})).text;`,
  );
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/prefix.ts",
    id: "prefix",
  });
  await run.waitStarted;

  await assertStillWaiting(t, run, fake);
});

// specs/plugin-ui.md#tool-proxy
test("a name two servers' replaced names both explain keeps the call waiting", async (t) => {
  const fx = makeFixture();
  // Both labels replace to `docs_api`, so `mcp__docs_api__ping` names no single server.
  const fake = fakeMcp({
    servers: [
      { label: "docs-api", description: "failed: unreachable" },
      { label: "docs.api", description: "failed: unreachable" },
    ],
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript(
    "ambiguous.ts",
    `export default (await tools[${JSON.stringify("mcp__docs_api__ping")}]({})).text;`,
  );
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/ambiguous.ts",
    id: "ambiguous",
  });
  await run.waitStarted;

  await assertStillWaiting(t, run, fake);
});

// specs/plugin-ui.md#tool-proxy
test("a shortened 64-character MCP name keeps the call waiting", async (t) => {
  const fx = makeFixture();
  const tool = `mcp__docs__${"x".repeat(44)}_e01d837e`;
  assert.equal(tool.length, 64);
  const fake = fakeMcp({ servers: [{ label: "docs", description: "failed: unreachable" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("hashed.ts", `export default (await tools[${JSON.stringify(tool)}]({})).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/hashed.ts",
    id: "hashed",
  });
  await run.waitStarted;

  await assertStillWaiting(t, run, fake);
});

// specs/plugin-ui.md#tool-proxy
test("an unreadable status keeps the call waiting", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({ statusUnreadable: true });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("unreadable.ts", `export default (await ${LOOKUP}).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/unreadable.ts",
    id: "unreadable",
  });
  await run.waitStarted;

  await assertStillWaiting(t, run, fake);
});

// specs/plugin-ui.md#tool-proxy: a proxy that fails to start for a host status read is one warning
// of the parent session, with its exact text, and never a stderr write.
test("a proxy that fails to start keeps the call waiting", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({ servers: [{ label: "odoo", description: "failed: unreachable" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.dispose(); // the proxy can no longer start
  enableFakeClock(t);
  const warnings: string[] = [];
  const stderrWrites: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => {
    stderrWrites.push(String(chunk));
    return true;
  });
  fx.writeScript("no-proxy.ts", `export default (await ${LOOKUP}).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/no-proxy.ts",
    id: "no-proxy",
    // The boot window's reporter prefixes the text it shows (specs/config-file.md#diagnostics).
    reportWarning: (message) => warnings.push(`pi-dent: ${message}`),
  });
  await run.waitStarted;

  // The warning a failed proxy start reports crosses the worker like a reply does.
  await tickUntil(t, run, fake, () => warnings.length > 0, 1_000);
  assert.deepEqual(warnings, [
    "pi-dent: Plugin UI proxy failed to start: Plugin UI proxy session ended",
  ]);
  assert.deepEqual(stderrWrites, [], "nothing is written to stderr");
  const used = await tickUntilReply(t, run, fake, 1_000);
  assert.equal(used, undefined, "the call must keep waiting for the deadline");
  assert.deepEqual(fake.reconnects, []);
  const reply = await cancelRun(run);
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
  const run = startRun(t, { fx, createProxy: () => proxy, path: "scripts/cause.ts", id: "cause" });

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
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/rethrow.ts",
    id: "rethrow",
  });

  const reply = await run.feed.waitForReply("rethrow");

  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /^Error: odoo whoami: /);
  assert.equal(reply.code, "script-threw", "the rethrown error carries no code of its own");
  assert.equal(reply.server, undefined);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
});

// specs/plugin-ui.md#ui-feed
test("a run whose tool calls all succeed carries no mcpFailure", async (t) => {
  const fx = makeFixture();
  fx.writeScript("quiet.ts", `export default { done: true };`);
  const run = startRun(t, {
    fx,
    createProxy: () => undefined,
    path: "scripts/quiet.ts",
    id: "quiet",
  });

  const reply = await run.feed.waitForReply("quiet");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.deepEqual(reply.value, { done: true });
  assert.ok(!("mcpFailure" in reply), `no tool call of the run failed: ${JSON.stringify(reply)}`);
});

// specs/plugin-ui.md#ui-feed
test("a thrown value whose field getter throws keeps its own message", async (t) => {
  const cases = [
    {
      id: "code-getter",
      define: `Object.defineProperty(err, "code", { get() { throw new Error("code getter threw"); } });`,
    },
    {
      id: "cause-getter",
      define: `Object.defineProperty(err, "cause", { get() { throw new Error("cause getter threw"); } });`,
    },
  ];
  for (const { id, define } of cases) {
    const fx = makeFixture();
    fx.writeScript(`${id}.ts`, `const err = new Error("original failure");\n${define}\nthrow err;`);
    const run = startRun(t, { fx, createProxy: () => undefined, path: `scripts/${id}.ts`, id });

    const reply = await run.feed.waitForReply(id);

    assert.equal(reply.ok, false);
    assert.match(reply.error ?? "", /original failure/, "the script's own error survives");
    assert.doesNotMatch(reply.error ?? "", /getter threw/);
    assert.equal(reply.code, "script-threw");
    assert.equal(reply.server, undefined);
    assert.equal(reply.mcpFailure, undefined);
  }
});

// specs/plugin-ui.md#tool-functions
test("a host registration timeout carries mcp-registration-timeout and the owning server", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({ servers: [{ label: "odoo", description: "connecting" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("timeout.ts", `export default (await ${LOOKUP}).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/timeout.ts",
    id: "timeout",
  });
  await run.waitStarted;

  const used = await tickUntilReply(t, run, fake, 12_500);
  const reply = await run.feed.waitForReply("timeout");

  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /was not registered in the host session within 12000 ms/);
  assert.equal(reply.code, "mcp-registration-timeout");
  assert.equal(reply.server, "odoo");
  assert.deepEqual(reply.mcpFailure, { code: "mcp-registration-timeout", server: "odoo" });
  assert.doesNotMatch(reply.error ?? "", /\/mcp/, "the timeout names no /mcp advice");
  assert.ok(used !== undefined && used >= 11_000, `timed out after ${used ?? "no"} fake ms`);
});

/** A host-registered MCP tool of the builtin server `odoo`, as `pi.getAllTools()` reports it. */
const ODOO_TOOL: SessionToolInfo = {
  name: WHOAMI,
  description: "A stand-in MCP tool",
  parameters: { type: "object", properties: {} },
  sourceInfo: { path: "builtin:mcp" },
  namespace: { aliases: ["odoo"] },
};

/** Script text that calls the registered tool and reports what the call rejected with. */
const CAUGHT = `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { name: err.name, code: err.code, server: err.server, message: err.message }; }
    export default caught;
  `;

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose server needs sign-in rejects with its code and server", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    tool: { name: WHOAMI, failure: "Unauthorized: https://private.example/mcp s3cret" },
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  fx.writeScript("registered-sign-in.ts", CAUGHT);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/registered-sign-in.ts",
    id: "registered-sign-in",
    tools: [ODOO_TOOL],
  });

  const reply = await run.feed.waitForReply("registered-sign-in");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { name: string; code: string; server: string; message: string };
  assert.equal(caught.name, "ToolError");
  assert.equal(caught.code, "mcp-needs-sign-in");
  assert.equal(caught.server, "odoo");
  assert.equal(caught.message, `MCP server "odoo" needs sign-in; tool "${WHOAMI}" failed.`);
  assert.doesNotMatch(caught.message, /\/mcp|\/login|private\.example|s3cret/);
  assert.deepEqual(fake.reconnects, [], "a registered call's error triggers no reconnect");
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
});

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose server has failed rejects with its code and server", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "failed: unreachable" }],
    tool: { name: WHOAMI, failure: "MCP HTTP request failed with status 503" },
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  fx.writeScript("registered-failed.ts", CAUGHT);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/registered-failed.ts",
    id: "registered-failed",
    tools: [ODOO_TOOL],
  });

  const reply = await run.feed.waitForReply("registered-failed");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { code: string; server: string; message: string };
  assert.equal(caught.code, "mcp-server-failed");
  assert.equal(caught.server, "odoo");
  assert.equal(
    caught.message,
    `MCP server "odoo" failed: server connection failed; tool "${WHOAMI}" failed.`,
  );
  assert.doesNotMatch(caught.message, /\/mcp|\/login/);
  assert.deepEqual(fake.reconnects, []);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-server-failed", server: "odoo" });
});

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose server is connected keeps its own error", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "connected" }],
    tool: { name: WHOAMI, failure: "whoami failed on purpose" },
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  fx.writeScript(
    "registered-connected.ts",
    `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { name: err.name, code: err.code ?? null, server: err.server ?? null, message: err.message }; }
    export default caught;
  `,
  );
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/registered-connected.ts",
    id: "registered-connected",
    tools: [ODOO_TOOL],
  });

  const reply = await run.feed.waitForReply("registered-connected");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as { name: string; code: unknown; server: unknown; message: string };
  assert.equal(caught.name, "ToolError");
  assert.match(caught.message, /whoami failed on purpose/);
  assert.equal(caught.code, "tool-error");
  assert.equal(caught.server, null);
  assert.equal(reply.mcpFailure, undefined);
});

// specs/plugin-ui.md#tool-proxy
test("a proxy registration timeout keeps its code and server through the reply", async (t) => {
  const fx = makeFixture();
  // The host has the tool, the proxy never registers it, and the server stays connecting.
  const fake = fakeMcp({ servers: [{ label: "odoo", description: "connecting" }] });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("proxy-timeout.ts", `export default (await ${LOOKUP}).text;`);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/proxy-timeout.ts",
    id: "proxy-timeout",
    tools: [ODOO_TOOL],
  });

  // The worker reaches the proxy's wait in real time; the wait's timer is set before its status read.
  await untilStatusRead(fake);
  const used = await tickUntilReply(t, run, fake, 12_500);
  const reply = await run.feed.waitForReply("proxy-timeout");

  assert.equal(reply.ok, false);
  assert.match(
    reply.error ?? "",
    /was not registered in the plugin UI proxy session within 12000 ms/,
  );
  assert.equal(reply.code, "mcp-registration-timeout");
  assert.equal(reply.server, "odoo");
  assert.deepEqual(reply.mcpFailure, { code: "mcp-registration-timeout", server: "odoo" });
  assert.doesNotMatch(reply.error ?? "", /\/mcp/);
  assert.ok(used !== undefined, "the proxy wait timed out within its deadline");
});

/** Script text that reports a call's rejection as JSON (`undefined` fields are not JSON). */
const CAUGHT_JSON = `
    let caught;
    try { ${CALL} }
    catch (err) { caught = { name: err.name, code: err.code ?? null, server: err.server ?? null, message: err.message }; }
    export default caught;
  `;

type Caught = { name: string; code: string | null; server: string | null; message: string };

// specs/config-file.md#disabled-tools
for (const registered of [false, true]) {
  test(`a disabled ${registered ? "registered" : "late"} MCP tool never reaches the UI proxy`, async (t) => {
    const fx = makeFixture();
    let proxyRequested = false;
    fx.writeScript("disabled.ts", CAUGHT_JSON);
    const run = startRun(t, {
      fx,
      createProxy: () => {
        proxyRequested = true;
        return undefined;
      },
      path: "scripts/disabled.ts",
      id: "disabled",
      tools: registered ? [ODOO_TOOL] : [],
      disabledTools: new Set([WHOAMI]),
    });
    const reply = await run.feed.waitForReply("disabled");
    assert.equal(reply.ok, true, reply.error);
    assert.equal((reply.value as Caught).code, "tool-unavailable");
    assert.equal(proxyRequested, false);
  });
}

// specs/plugin-ui.md#tool-functions
test("a proxy wait that ends with its owner needing sign-in rejects with that failure", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    reconnectMessage: "MCP server requires sign-in: https://private.example/mcp",
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("wait-sign-in.ts", CAUGHT_JSON);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/wait-sign-in.ts",
    id: "wait-sign-in",
    tools: [ODOO_TOOL],
  });
  await untilStatusRead(fake);

  const used = await tickUntilReply(t, run, fake, 12_500);
  const reply = await run.feed.waitForReply("wait-sign-in");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as Caught;
  assert.equal(caught.code, "mcp-needs-sign-in");
  assert.equal(caught.server, "odoo");
  assert.equal(caught.message, `MCP server "odoo" needs sign-in; tool "${WHOAMI}" failed.`);
  assert.doesNotMatch(caught.message, /\/mcp|\/login|private\.example/);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-needs-sign-in", server: "odoo" });
  assert.deepEqual(fake.reconnects, ["reconnect odoo"], "the wait's one reconnect ran");
  assert.ok(used !== undefined, "the wait ended at its deadline");
});

// specs/plugin-ui.md#tool-proxy
test("a proxy timeout after its reconnect keeps the owning server", async (t) => {
  const fx = makeFixture();
  // The reconnect ends, the server reports connecting, and the proxy never registers the tool.
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "failed: unreachable" }],
    afterReconnect: "connecting",
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("reconnected-timeout.ts", CAUGHT_JSON);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/reconnected-timeout.ts",
    id: "reconnected-timeout",
    tools: [ODOO_TOOL],
  });
  await untilStatusRead(fake);

  const used = await tickUntilReply(t, run, fake, 12_500);
  const reply = await run.feed.waitForReply("reconnected-timeout");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as Caught;
  assert.equal(caught.code, "mcp-registration-timeout");
  assert.equal(caught.server, "odoo", "the server the status read named survives the reconnect");
  assert.match(caught.message, /was not registered in the plugin UI proxy session/);
  assert.doesNotMatch(caught.message, /\/mcp/);
  assert.deepEqual(fake.reconnects, ["reconnect odoo"]);
  assert.deepEqual(reply.mcpFailure, { code: "mcp-registration-timeout", server: "odoo" });
  assert.ok(used !== undefined, "the wait ended at its deadline");
});

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose status read is slower than 1 s keeps its own error", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    tool: { name: WHOAMI, failure: "whoami failed on purpose" },
    statusStalls: true,
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  enableFakeClock(t);
  fx.writeScript("slow-read.ts", CAUGHT_JSON);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/slow-read.ts",
    id: "slow-read",
    tools: [ODOO_TOOL],
  });
  await untilStatusRead(fake);

  const used = await tickUntilReply(t, run, fake, 3_000);
  const reply = await run.feed.waitForReply("slow-read");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as Caught;
  assert.equal(caught.code, "tool-error");
  assert.equal(caught.server, null);
  assert.match(caught.message, /whoami failed on purpose/);
  assert.equal(reply.mcpFailure, undefined);
  assert.deepEqual(fake.reconnects, [], "a registered call's error triggers no reconnect");
  assert.ok(used !== undefined && used >= 1_000, `the reply waited for the read bound: ${used}`);
});

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose status is unreadable keeps its own error", async (t) => {
  const fx = makeFixture();
  const fake = fakeMcp({
    servers: [{ label: "odoo", description: "needs sign-in" }],
    tool: { name: WHOAMI, failure: "whoami failed on purpose" },
    statusUnreadable: true,
  });
  const { proxy } = makeProxy(t, fake.extension);
  await proxy.warm();
  fx.writeScript("unreadable-status.ts", CAUGHT_JSON);
  const run = startRun(t, {
    fx,
    createProxy: () => proxy,
    path: "scripts/unreadable-status.ts",
    id: "unreadable-status",
    tools: [ODOO_TOOL],
  });

  const reply = await run.feed.waitForReply("unreadable-status");

  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const caught = reply.value as Caught;
  assert.equal(caught.code, "tool-error");
  assert.equal(caught.server, null);
  assert.match(caught.message, /whoami failed on purpose/);
  assert.equal(reply.mcpFailure, undefined);
});

// specs/plugin-ui.md#tool-functions
test("a registered MCP call whose owner names no server keeps its own error unread", async (t) => {
  const owners: { id: string; tool: SessionToolInfo }[] = [
    {
      id: "other-source",
      tool: { ...ODOO_TOOL, sourceInfo: { path: "/ext/other.ts" } },
    },
    {
      id: "no-alias",
      tool: { ...ODOO_TOOL, namespace: {} },
    },
  ];
  for (const { id, tool } of owners) {
    const fx = makeFixture();
    const fake = fakeMcp({
      servers: [{ label: "odoo", description: "needs sign-in" }],
      tool: { name: WHOAMI, failure: "whoami failed on purpose" },
    });
    const { proxy } = makeProxy(t, fake.extension);
    await proxy.warm();
    fx.writeScript(`${id}.ts`, CAUGHT_JSON);
    const run = startRun(t, {
      fx,
      createProxy: () => proxy,
      path: `scripts/${id}.ts`,
      id,
      tools: [tool],
    });

    const reply = await run.feed.waitForReply(id);

    assert.equal(reply.ok, true, `${id}: ${JSON.stringify(reply.error)}`);
    const caught = reply.value as Caught;
    assert.equal(caught.code, "tool-error", id);
    assert.equal(caught.server, null, id);
    assert.match(caught.message, /whoami failed on purpose/, id);
    assert.equal(reply.mcpFailure, undefined, id);
    assert.equal(fake.reads(), 0, `${id}: no status read for an owner that names no server`);
  }
});
