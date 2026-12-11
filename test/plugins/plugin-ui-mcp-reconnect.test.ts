import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Type } from "typebox";
import { type ExtensionFactory, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import { mcpRegistrationDeadline } from "../../lib/plugin-ui/registration.ts";
import { PLUGIN_UI_WIDGET_KEY, PluginUiController } from "../../lib/plugin-ui.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Local Streamable HTTP endpoint with controllable initialization. */
async function serveMcp(t: TestContext, state: 200 | 401 | 501, holdAt = 0) {
  let status = state;
  let initializations = 0;
  const requests = new Map<number, () => void>();
  const answer = deferred<void>();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const rpc = JSON.parse(body);
    if (rpc.method === "initialize") {
      const number = ++initializations;
      requests.get(number)?.();
      if (number === holdAt) await answer.promise;
      if (status === 501) {
        res.writeHead(501).end("private upstream response");
        return;
      }
      if (status === 401 && req.headers.authorization !== "Bearer local-test-token") {
        res.writeHead(401).end();
        return;
      }
    }
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "test-server", version: "1.0.0" },
      },
      "tools/list": {
        tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
      },
      "tools/call": { content: [{ type: "text", text: "pong after reconnect" }] },
    };
    const result = results[rpc.method];
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        ...(result === undefined
          ? { error: { code: -32601, message: "Unknown method" } }
          : { result }),
      }),
    );
  });
  t.after(() => {
    answer.resolve();
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    count: () => initializations,
    request: (number: number) =>
      initializations >= number
        ? Promise.resolve()
        : new Promise<void>((resolve) => requests.set(number, resolve)),
    accept: () => {
      status = 200;
    },
    release: answer.resolve,
  };
}

function makeProxy(
  t: TestContext,
  servers: Record<string, { url: string }>,
  options: {
    builtinExtensions?: readonly InlineExtension[];
    extraExtensionFactories?: readonly ExtensionFactory[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pi-dent-ui-mcp-reconnect-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const proxy = new PluginUiToolProxy({
    reportWarning: () => {},
    cwd: dir,
    isProjectTrusted: true,
    extensions: { sources: ["builtin:mcp"], tools: [] },
    ...(options.builtinExtensions === undefined
      ? {}
      : { builtinExtensions: [...options.builtinExtensions] }),
    ...(options.extraExtensionFactories === undefined
      ? {}
      : { extraExtensionFactories: [...options.extraExtensionFactories] }),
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
  writeFileSync(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([name, { url }]) => [name, { url, exposure: "direct" }]),
      ),
    }),
  );
  writeFileSync(join(dir, "ready.txt"), "ready");
  return { proxy, dir, agentDir };
}

async function waitForStartup(proxy: PluginUiToolProxy) {
  // Pi waits for direct servers' startup on the first turn, before credentials or reachability change.
  const read = await proxy.call(
    "read",
    { path: "ready.txt" },
    new AbortController().signal,
    undefined,
  );
  assert.equal(read.isError, false);
}

function waitForHttpFailure(t: TestContext, url: string): Promise<void> {
  const consumed = deferred<void>();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (response.url !== url || response.status !== 501) return response;
    const body = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        pull(stream) {
          stream.enqueue(body);
          stream.close();
          // Let the MCP client handle the response before firing the registration deadline.
          setImmediate(consumed.resolve);
        },
      }),
      response,
    );
  });
  return consumed.promise;
}

function controlDeadline(t: TestContext) {
  // A registration delay this fixture alone reaches, so no poll interval, HTTP wait or pi timer
  // is caught.
  const duration = 19_876;
  const scheduled = deferred<() => void>();
  const set = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const fire = () => callback(...args);
      const timer = set(fire, delay);
      if (delay !== undefined && delay <= duration && delay > duration - 1000) {
        scheduled.resolve(() => {
          clearTimeout(timer);
          fire();
        });
      }
      return timer;
    },
  );
  return {
    deadline: performance.now() + duration,
    async expire() {
      (await scheduled.promise)();
    },
  };
}

const TOOL = "mcp__local_server__ping";
const PONG = [{ type: "text", text: "pong after reconnect" }];
const TIMED_OUT = /was not registered in the plugin UI proxy session within 12000 ms/;

/**
 * A stand-in for the host's `builtin:mcp` extension: its `/mcp` command reports the status the
 * reconnection logic reads and answers each `reconnect <server>` with a failure notice of the
 * test's choosing, so every reason the spec lists is reachable without a server that makes it.
 */
function fakeMcp(options: {
  servers?: readonly { label: string; description: string }[];
  reconnectMessage?: string;
  statusUnreadable?: boolean;
  /** How many status reads prove every decision point this test waits for has passed. */
  readsNeeded?: number;
}) {
  const reconnects: string[] = [];
  const reconnected = deferred<void>();
  const decided = deferred<void>();
  const needed = options.readsNeeded ?? 3;
  let reads = 0;
  const extension: InlineExtension = {
    name: "mcp",
    builtin: true,
    factory: (pi) => {
      pi.registerCommand("mcp", {
        description: "Stand-in MCP manager",
        getArgumentCompletions: (prefix) => {
          reads += 1;
          if (reads >= needed) decided.resolve();
          if (options.statusUnreadable === true) {
            throw new Error("the status of the proxy's MCP servers is unavailable");
          }
          if (!prefix.startsWith("reconnect ")) return null;
          return (options.servers ?? []).map((server) => ({
            value: `reconnect ${server.label}`,
            label: server.label,
            description: server.description,
          }));
        },
        handler: async (args, ctx) => {
          if (args === "") return;
          reconnects.push(args);
          decided.resolve();
          ctx.ui.notify(options.reconnectMessage ?? "reconnected", "error");
          reconnected.resolve();
        },
      });
    },
  };
  return { extension, reconnects, decided: decided.promise, reconnected: reconnected.promise };
}

/** The error a call rejected with; fails the test when the call settles some other way. */
function rejection(pending: Promise<unknown>): Promise<Error> {
  return pending.then(
    (outcome) => {
      assert.fail(`the call must reject, it settled with ${JSON.stringify(outcome)}`);
    },
    (error: unknown) => {
      assert.ok(error instanceof Error);
      return error;
    },
  );
}

const SECRET = "https://private.example/mcp (Authorization: Bearer s3cret)";
const RECONNECT_FAILURES = [
  {
    reported: `MCP HTTP request failed with status 503 for ${SECRET}`,
    reason: "server returned HTTP 503",
  },
  { reported: `MCP server "east" requires sign-in: ${SECRET}`, reason: "server requires sign-in" },
  { reported: `MCP request to ${SECRET} timed out after 30000 ms`, reason: "connection timed out" },
  { reported: `TypeError: fetch failed for ${SECRET}`, reason: "network connection failed" },
  { reported: `Unexpected end of JSON input from ${SECRET}`, reason: "server connection failed" },
];

for (const { reported, reason } of RECONNECT_FAILURES) {
  // specs/plugin-ui.md#tool-proxy
  test(`a reconnect that fails reports "${reason}" without the server's own text`, async (t) => {
    const fake = fakeMcp({
      servers: [{ label: "local-server", description: "failed: unreachable" }],
      reconnectMessage: reported,
    });
    const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
    const deadline = controlDeadline(t);
    const pending = rejection(
      proxy.call(TOOL, {}, new AbortController().signal, deadline.deadline, undefined),
    );

    await fake.reconnected;
    await deadline.expire();

    const error = await pending;
    assert.match(error.message, TIMED_OUT);
    assert.ok(error.message.endsWith(` Reconnect failed: ${reason}.`), error.message);
    assert.doesNotMatch(error.message, /private\.example|s3cret|Bearer/);
  });
}

// specs/plugin-ui.md#tool-proxy
test("an unreadable proxy MCP status is reported as one of the sanitized reasons", async (t) => {
  const fake = fakeMcp({ statusUnreadable: true, readsNeeded: 2 });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  const deadline = controlDeadline(t);
  const pending = rejection(
    proxy.call(TOOL, {}, new AbortController().signal, deadline.deadline, undefined),
  );

  await fake.decided;
  await deadline.expire();

  const error = await pending;
  assert.match(error.message, TIMED_OUT);
  assert.ok(
    error.message.endsWith(" Reconnect failed: could not read the proxy MCP server status."),
    error.message,
  );
  assert.doesNotMatch(error.message, /unavailable/);
  assert.deepEqual(fake.reconnects, []);
});

// specs/plugin-ui.md#tool-proxy
test("a proxied tool whose source reports no MCP server is never reconnected", async (t) => {
  const fake = fakeMcp({
    servers: [{ label: "local-server", description: "failed: unreachable" }],
  });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  // No owner means no status read and no reconnect at all, so the call only waits out its window.
  const error = await rejection(
    proxy.call(TOOL, {}, new AbortController().signal, performance.now() + 500, null),
  );

  assert.match(error.message, TIMED_OUT);
  assert.doesNotMatch(error.message, /Reconnect failed/);
  assert.deepEqual(fake.reconnects, []);
});

// specs/plugin-ui.md#tool-proxy: `docs` and `docs__api` are two prefix matches, but only the
// longer name explains `mcp__docs__api__ping`, so it owns the tool.
test("a tool only one of two prefix-matching servers explains reconnects that server", async (t) => {
  const fake = fakeMcp({
    servers: [
      { label: "docs", description: "failed: unreachable" },
      { label: "docs__api", description: "failed: unreachable" },
    ],
    reconnectMessage: "Unexpected end of JSON input",
  });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  const deadline = controlDeadline(t);
  const pending = rejection(
    proxy.call(
      "mcp__docs__api__ping",
      {},
      new AbortController().signal,
      deadline.deadline,
      undefined,
    ),
  );

  await fake.reconnected;
  assert.deepEqual(fake.reconnects, ["reconnect docs__api"]);
  await deadline.expire();

  const error = await pending;
  assert.match(error.message, TIMED_OUT);
  assert.ok(error.message.endsWith(" Reconnect failed: server connection failed."), error.message);
});

// specs/plugin-ui.md#tool-proxy: a replaced name ending in `_` names no server of its own.
test("a server whose replaced name ends in `_` owns no tool", async (t) => {
  const fake = fakeMcp({
    servers: [
      { label: "foo", description: "failed: unreachable" },
      { label: "foo-", description: "failed: unreachable" },
    ],
    reconnectMessage: "Unexpected end of JSON input",
  });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  const deadline = controlDeadline(t);
  const pending = rejection(
    proxy.call("mcp__foo___x", {}, new AbortController().signal, deadline.deadline, undefined),
  );

  await fake.reconnected;
  assert.deepEqual(fake.reconnects, ["reconnect foo"]);
  await deadline.expire();

  const error = await pending;
  assert.match(error.message, TIMED_OUT);
  assert.ok(error.message.endsWith(" Reconnect failed: server connection failed."), error.message);
});

// specs/plugin-ui.md#tool-proxy
test("an MCP name two servers' replaced names both explain is never reconnected", async (t) => {
  const fake = fakeMcp({
    servers: [
      { label: "docs-api", description: "failed: unreachable" },
      { label: "docs.api", description: "failed: unreachable" },
    ],
    readsNeeded: 2,
  });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  const deadline = controlDeadline(t);
  const pending = rejection(
    proxy.call(
      "mcp__docs_api__ping",
      {},
      new AbortController().signal,
      deadline.deadline,
      undefined,
    ),
  );

  // The status reads reach the reconnect decision, which names no single server.
  await fake.decided;
  assert.deepEqual(fake.reconnects, []);
  await deadline.expire();

  const error = await pending;
  assert.match(error.message, TIMED_OUT);
  assert.doesNotMatch(error.message, /Reconnect failed/);
});

// specs/plugin-ui.md#tool-proxy
test("an unattributed shortened MCP name names no server and is never reconnected", async (t) => {
  const tool = `mcp__docs__${"x".repeat(44)}_e01d837e`;
  assert.equal(tool.length, 64);
  const fake = fakeMcp({
    servers: [{ label: "docs", description: "failed: unreachable" }],
    readsNeeded: 2,
  });
  const { proxy } = makeProxy(t, {}, { builtinExtensions: [fake.extension] });
  const deadline = controlDeadline(t);
  const pending = rejection(
    proxy.call(tool, {}, new AbortController().signal, deadline.deadline, undefined),
  );

  await fake.decided;
  assert.deepEqual(fake.reconnects, []);
  await deadline.expire();

  const error = await pending;
  assert.match(error.message, TIMED_OUT);
  assert.doesNotMatch(error.message, /Reconnect failed/);
});

// specs/plugin-ui.md#tool-proxy
test("the proxy uses OAuth credentials saved after its startup without requiring a turn", async (t) => {
  const mcp = await serveMcp(t, 401);
  const { proxy, agentDir } = makeProxy(t, { "local-server": mcp });
  await proxy.warm();
  await waitForStartup(proxy);
  assert.equal(mcp.count(), 1);
  writeFileSync(
    join(agentDir, "mcp-auth.json"),
    JSON.stringify({
      [`mcp__local_server|${mcp.url}`]: {
        tokens: { access_token: "local-test-token", token_type: "Bearer" },
      },
    }),
  );
  const result = await proxy.call(
    TOOL,
    {},
    new AbortController().signal,
    mcpRegistrationDeadline(),
  );
  assert.equal(result.isError, false);
  assert.deepEqual(result.result.content, PONG);
});

// specs/plugin-ui.md#tool-proxy
test("a failed reconnect reports a sanitized reason at the deadline and a later call recovers", async (t) => {
  const mcp = await serveMcp(t, 501);
  const { proxy } = makeProxy(t, { "local-server": mcp });
  await waitForStartup(proxy);
  const consumed = waitForHttpFailure(t, mcp.url);
  const deadline = controlDeadline(t);
  const { signal } = new AbortController();
  const first = assert.rejects(proxy.call(TOOL, {}, signal, deadline.deadline), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, TIMED_OUT);
    assert.match(error.message, /Reconnect failed: server returned HTTP 501/);
    assert.doesNotMatch(error.message, /private upstream response/);
    return true;
  });
  await consumed;
  await deadline.expire();
  await first;
  assert.equal(mcp.count(), 2);
  mcp.accept();
  const result = await proxy.call(TOOL, {}, signal, mcpRegistrationDeadline());
  assert.deepEqual(result.result.content, PONG);
  assert.equal(mcp.count(), 3);
});

for (const end of ["timeout", "cancellation"] as const) {
  // specs/plugin-ui.md#tool-proxy
  test(`the proxy does not start a reconnect when blocked startup outlasts its waiter's ${end}`, async (t) => {
    const mcp = await serveMcp(t, 501);
    const slow = await serveMcp(t, 200, 1);
    const { proxy } = makeProxy(t, { "local-server": mcp, slow });
    const consumed = waitForHttpFailure(t, mcp.url);
    await proxy.warm();
    await Promise.all([consumed, slow.request(1)]);
    const deadline = end === "timeout" ? controlDeadline(t) : undefined;
    const waiter = new AbortController();
    const pending = assert.rejects(
      proxy.call(TOOL, {}, waiter.signal, deadline?.deadline ?? mcpRegistrationDeadline()),
      end === "timeout" ? TIMED_OUT : /abort/i,
    );
    // Let the proxy establish its registration wait, then end it while startup is blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (deadline) await deadline.expire();
    else waiter.abort();
    await pending;
    slow.release();
    const other = await proxy.call(
      "mcp__slow__ping",
      {},
      new AbortController().signal,
      mcpRegistrationDeadline(),
    );
    assert.deepEqual(other.result.content, PONG);
    assert.equal(mcp.count(), 1);
  });
}

// specs/plugin-ui.md#tool-proxy
test("concurrent calls share a reconnect when one waiter cancels", async (t) => {
  const mcp = await serveMcp(t, 501, 2);
  const { proxy } = makeProxy(t, { "local-server": mcp });
  await waitForStartup(proxy);
  const cancelled = new AbortController();
  const first = assert.rejects(
    proxy.call(TOOL, {}, cancelled.signal, mcpRegistrationDeadline()),
    /abort/i,
  );
  await mcp.request(2);
  const survivor = proxy.call(TOOL, {}, new AbortController().signal, mcpRegistrationDeadline());
  await new Promise<void>((resolve) => setImmediate(resolve));
  cancelled.abort();
  await first;
  mcp.accept();
  mcp.release();
  assert.deepEqual((await survivor).result.content, PONG);
  assert.equal(mcp.count(), 2);
});

/** Run a one-line plugin UI script that calls `tool` in the proxy, as the host reports it. */
async function callThroughUi(options: {
  dir: string;
  proxy: PluginUiToolProxy;
  tool: string;
  aliases: readonly string[];
  /** The host-reported source of the tool; a source other than `builtin:mcp` has no MCP owner. */
  source?: string;
  id: string;
}): Promise<{ value?: unknown; error?: string }> {
  const { dir, proxy, tool, aliases, source = "builtin:mcp", id } = options;
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "scripts/caller.ts"),
    `export default (await tools[${JSON.stringify(tool)}]({})).text;`,
  );
  const ctrl = new PluginUiController(
    new Map([["demo", { name: "demo", root: dir, commands: [] }]]),
    {
      reportWarning: () => {},
      ownedTools: () => [],
      allTools: () => [
        {
          name: tool,
          parameters: { type: "object" },
          sourceInfo: { path: source },
          namespace: { aliases: [...aliases] },
        },
      ],
      createProxy: () => proxy,
    },
  );
  const reply = deferred<{ value?: unknown; error?: string }>();
  ctrl.handleCommand(
    `run ${JSON.stringify({ id, namespace: "demo", root: dir, path: "scripts/caller.ts" })}`,
    {
      cwd: dir,
      setWidget(key, lines) {
        if (key !== PLUGIN_UI_WIDGET_KEY || !lines?.[0]) return;
        const record = JSON.parse(lines[0]);
        if (record.type === "reply") reply.resolve(record);
      },
    },
  );
  return reply.promise;
}

// specs/plugin-ui.md#tool-proxy
test("a truncated MCP tool name reconnects its host-reported server, not a shorter matching prefix", async (t) => {
  const short = await serveMcp(t, 501);
  const long = await serveMcp(t, 501);
  const owner = `docs__${"x".repeat(55)}`;
  const hash = createHash("sha256").update(`${owner}\0ping`).digest("hex").slice(0, 8);
  const tool = `${`mcp__${owner}__ping`.slice(0, 55)}_${hash}`;
  const { proxy, dir } = makeProxy(t, { docs: short, [owner]: long });
  await waitForStartup(proxy);
  long.accept();

  const result = await callThroughUi({ dir, proxy, tool, aliases: [owner], id: "truncated" });

  assert.equal(result.value, "pong after reconnect", result.error);
  assert.equal(short.count(), 1);
  assert.equal(long.count(), 2);
});

// specs/plugin-ui.md#tool-proxy
test("a server name too long for the tool name to keep its second separator still reconnects", async (t) => {
  const server = "acme-corp-knowledge-base-search-index-server-production";
  const normalized = server.replace(/[^A-Za-z0-9_]/g, "_");
  const hash = createHash("sha256").update(`${server}\0ping`).digest("hex").slice(0, 8);
  const tool = `${`mcp__${normalized}__ping`.slice(0, 55)}_${hash}`;
  // The host shortened the name before the second separator, so its shape alone names no server.
  assert.doesNotMatch(tool, /^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+$/);
  const mcp = await serveMcp(t, 501);
  const { proxy, dir } = makeProxy(t, { [server]: mcp });
  await waitForStartup(proxy);
  mcp.accept();

  const result = await callThroughUi({ dir, proxy, tool, aliases: [server], id: "unseparated" });

  assert.equal(result.value, "pong after reconnect", result.error);
  assert.equal(mcp.count(), 2);
});

// specs/plugin-ui.md#tool-proxy
test("a tool of another source with an MCP name waits for proxy registration and is not reconnected", async (t) => {
  const fake = fakeMcp({ servers: [{ label: "docs", description: "failed: unreachable" }] });
  const { proxy, dir } = makeProxy(
    t,
    {},
    {
      builtinExtensions: [fake.extension],
      extraExtensionFactories: [
        (pi) => {
          // The extension supplying the tool registers it only after the call started waiting.
          setTimeout(() => {
            pi.registerTool({
              name: "mcp__docs__late",
              label: "mcp__docs__late",
              description: "A tool of an extension that is no MCP server",
              parameters: Type.Object({}),
              async execute() {
                return { content: [{ type: "text", text: "late tool ran" }], details: {} };
              },
            });
          }, 150);
        },
      ],
    },
  );

  const result = await callThroughUi({
    dir,
    proxy,
    tool: "mcp__docs__late",
    aliases: [],
    source: "extension:other.ts",
    id: "other-source-mcp-name",
  });

  assert.equal(result.value, "late tool ran", result.error);
  assert.deepEqual(fake.reconnects, []);
});
