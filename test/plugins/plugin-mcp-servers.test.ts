import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Type } from "typebox";
import {
  ModelRuntime,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import piDentExtension from "../../index.ts";
import { readConfig } from "../../lib/config.ts";
import { DispatchEngine, type BootSnapshot } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { readPluginInventory } from "../../lib/plugin-inventory.ts";
import {
  createPluginMcpRegistrar,
  planPluginMcpSession,
  pluginMcpExtensionFactory,
  type PluginMcpHost,
} from "../../lib/plugin-mcp.ts";
import { PLUGIN_UI_WIDGET_KEY } from "../../lib/plugin-ui.ts";
import { discoverPlugins, type PluginEntry } from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { at, must } from "../support/must.ts";
import { isolateTaskLedger } from "../support/task-ledger-env.ts";

/**
 * Plugin-declared HTTPS MCP servers per specs/plugin.md#plugin-manifest, specs/plugin.md#shape, and specs/plugin.md#mcp-servers.
 */

function writePlugin(root: string, dirName: string, manifest: Record<string, unknown>): string {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf8");
  return dir;
}

function writeProjectConf(cwd: string, plugins: Record<string, { path: string }>): void {
  const confDir = join(cwd, ".pi", "pi-dent");
  mkdirSync(confDir, { recursive: true });
  writeFileSync(join(confDir, "pi-dent.conf"), JSON.stringify({ plugins }), "utf8");
}

function withIsolatedHome<T>(fn: (root: string, cwd: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-plugin-mcp-"));
  const home = join(root, "home");
  const cwd = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn(root, cwd);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(root, { recursive: true, force: true });
  }
}

test("specs/plugin.md#plugin-manifest & 11.1: valid mcpServers are parsed in UTF-16 order and inventory exposes headerNames without values", () => {
  withIsolatedHome((root, cwd) => {
    const dir = writePlugin(root, "acme", {
      name: "acme",
      mcpServers: {
        zeta: {
          url: "https://zeta.example.com/mcp",
          headers: { "X-Z": "secret-z", Authorization: "Bearer top-secret" },
          auth: "oauth",
          description: "Zeta docs",
        },
        alpha: {
          url: "https://alpha.example.com/mcp",
          description: 42,
        },
      },
    });
    writeProjectConf(cwd, { acme: { path: dir } });

    const diagnostics: Diagnostic[] = [];
    const catalog = discoverPlugins(readConfig(cwd), diagnostics);
    assert.deepEqual(diagnostics, []);
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(catalog.plugins[0]?.mcpServers, [
      {
        name: "alpha",
        url: "https://alpha.example.com/mcp",
      },
      {
        name: "zeta",
        url: "https://zeta.example.com/mcp",
        headers: { Authorization: "Bearer top-secret", "X-Z": "secret-z" },
        auth: "oauth",
        description: "Zeta docs",
      },
    ]);

    const inv = readPluginInventory(cwd);
    assert.equal(inv.candidates.length, 1);
    assert.deepEqual(inv.candidates[0]?.diagnostics, []);
    assert.deepEqual(inv.candidates[0]?.plugin?.mcpServers, [
      {
        name: "alpha",
        url: "https://alpha.example.com/mcp",
        headerNames: [],
        auth: null,
        description: null,
      },
      {
        name: "zeta",
        url: "https://zeta.example.com/mcp",
        headerNames: ["Authorization", "X-Z"],
        auth: "oauth",
        description: "Zeta docs",
      },
    ]);
    assert.equal(JSON.stringify(inv).includes("top-secret"), false);
    assert.equal(JSON.stringify(inv).includes("secret-z"), false);
  });
});

test("specs/plugin.md#plugin-manifest: non-object mcpServers is ignored with one warning diagnostic naming plugin.json", () => {
  withIsolatedHome((root, cwd) => {
    const dir = writePlugin(root, "bad-root", {
      name: "bad-root",
      mcpServers: ["https://example.com"],
    });
    writeProjectConf(cwd, { bad: { path: dir } });

    const inv = readPluginInventory(cwd);
    assert.deepEqual(inv.candidates[0]?.plugin?.mcpServers, []);
    assert.equal(inv.candidates[0]?.diagnostics.length, 1);
    assert.match(inv.candidates[0]?.diagnostics[0] ?? "", /plugin\.json.*mcpServers/);
  });
});

test("specs/plugin.md#plugin-manifest: invalid names, URLs, headers, auth, and unknown keys are validated with diagnostics", () => {
  withIsolatedHome((root, cwd) => {
    const dir = writePlugin(root, "mixed", {
      name: "mixed",
      mcpServers: {
        "bad:name": { url: "https://a.example.com/mcp" },
        "bad/name": { url: "https://a.example.com/mcp" },
        "bad name": { url: "https://a.example.com/mcp" },
        notObj: "https://a.example.com/mcp",
        httpUrl: { url: "http://insecure.example.com/mcp" },
        fileUrl: { url: "file:///etc/passwd" },
        spaceUrl: { url: "https://example.com/my mcp" },
        stdioAttempt: { command: "npx", args: ["-y", "foo"] },
        cmdHeader: {
          url: "https://a.example.com/mcp",
          headers: { Authorization: "!echo pwned" },
        },
        envHeader: {
          url: "https://a.example.com/mcp",
          headers: { Authorization: "Bearer $GH_TOKEN" },
        },
        emptyHeader: {
          url: "https://a.example.com/mcp",
          headers: { "": "val" },
        },
        badAuth: {
          url: "https://a.example.com/mcp",
          auth: "bearer",
        },
        goodWithExtra: {
          url: "https://ok.example.com/mcp",
          extraKey: true,
        },
      },
    });
    writeProjectConf(cwd, { mixed: { path: dir } });

    const inv = readPluginInventory(cwd);
    const candidate = inv.candidates[0];
    assert.deepEqual(candidate?.plugin?.mcpServers, [
      {
        name: "goodWithExtra",
        url: "https://ok.example.com/mcp",
        headerNames: [],
        auth: null,
        description: null,
      },
    ]);
    const diags = candidate?.diagnostics ?? [];
    assert.ok(diags.some((d) => d.includes("mcpServers.bad:name")));
    assert.ok(diags.some((d) => d.includes("mcpServers.bad/name")));
    assert.ok(diags.some((d) => d.includes("mcpServers.bad name")));
    assert.ok(diags.some((d) => d.includes("mcpServers.notObj")));
    assert.ok(diags.some((d) => d.includes("mcpServers.httpUrl")));
    assert.ok(diags.some((d) => d.includes("mcpServers.fileUrl")));
    assert.ok(diags.some((d) => d.includes("mcpServers.spaceUrl")));
    assert.ok(diags.some((d) => d.includes("mcpServers.stdioAttempt")));
    assert.ok(diags.some((d) => d.includes("mcpServers.cmdHeader") && d.includes("!")));
    assert.ok(diags.some((d) => d.includes("mcpServers.envHeader") && d.includes('"$"')));
    assert.ok(diags.some((d) => d.includes("mcpServers.emptyHeader")));
    assert.ok(diags.some((d) => d.includes("mcpServers.badAuth")));
    assert.ok(diags.some((d) => d.includes("mcpServers.goodWithExtra") && d.includes("extraKey")));
  });
});

test("specs/plugin.md#mcp-servers: plans the builtin:mcp source for a session with plugin servers", () => {
  const plugins: PluginEntry[] = [
    {
      name: "crm",
      root: "/plugins/crm",
      commands: [],
      mcpServers: [{ name: "api", url: "https://api.example/mcp" }],
    },
  ];
  const noPlugins: PluginEntry[] = [{ name: "crm", root: "/plugins/crm", commands: [] }];
  const report: string[] = [];
  const noop = (message: string) => report.push(message);

  // No plugin servers: the sources pass through and nothing is reported.
  assert.deepEqual(planPluginMcpSession(noPlugins, ["/ext/a.ts"], undefined, noop), {
    sources: ["/ext/a.ts"],
    register: false,
  });
  assert.deepEqual(report, []);

  // Server present and the parent inventory names no builtin:mcp yet: the source is added.
  assert.deepEqual(planPluginMcpSession(plugins, ["/ext/a.ts"], undefined, noop), {
    sources: ["/ext/a.ts", "builtin:mcp"],
    register: true,
  });
  assert.deepEqual(report, []);

  // The sources already name builtin:mcp: kept once, no duplicate.
  assert.deepEqual(planPluginMcpSession(plugins, ["builtin:mcp", "/ext/a.ts"], [], noop), {
    sources: ["builtin:mcp", "/ext/a.ts"],
    register: true,
  });

  // Settings disable the built-in MCP support: no source, no registration, one report.
  assert.deepEqual(planPluginMcpSession(plugins, ["/ext/a.ts"], ["-builtin:mcp"], noop), {
    sources: ["/ext/a.ts"],
    register: false,
  });
  assert.deepEqual(report, [
    "plugins: MCP servers skipped: pi's built-in MCP support is disabled in settings (-builtin:mcp)",
  ]);
});

test("specs/plugin.md#mcp-servers: registers servers in admission and key order, warns when a registration throws, and unregisters on shutdown", async () => {
  const plugins: PluginEntry[] = [
    {
      name: "alpha",
      root: "/plugins/alpha",
      commands: [],
      mcpServers: [
        {
          name: "docs",
          url: "https://docs.alpha.example/mcp",
          headers: { "X-Key": "abc" },
          auth: "oauth",
          description: "Alpha docs",
        },
        {
          name: "search",
          url: "https://search.alpha.example/mcp",
        },
      ],
    },
    {
      name: "beta",
      root: "/plugins/beta",
      commands: [],
      mcpServers: [
        {
          name: "api",
          url: "https://api.beta.example/mcp",
        },
      ],
    },
  ];

  const registered: Array<{ name: string; config: unknown }> = [];
  const unregistered: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const host: PluginMcpHost = {
    registerMcpServer(name, config) {
      registered.push({ name, config });
      if (name === "alpha-search") throw new Error("invalid config");
    },
    unregisterMcpServer(name) {
      unregistered.push(name);
    },
  };

  const registrar = createPluginMcpRegistrar(host, plugins, (d) => diagnostics.push(d));

  registrar.register();
  // Second register before dispose is a no-op.
  registrar.register();

  assert.deepEqual(registered, [
    {
      name: "alpha-docs",
      config: {
        url: "https://docs.alpha.example/mcp",
        headers: { "X-Key": "abc" },
        description: "Alpha docs",
      },
    },
    { name: "alpha-search", config: { url: "https://search.alpha.example/mcp" } },
    { name: "beta-api", config: { url: "https://api.beta.example/mcp" } },
  ]);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]?.message ?? "", /alpha-search.*failed to register/);

  await registrar.dispose();
  assert.deepEqual(unregistered, ["alpha-docs", "beta-api"]);

  // After dispose, a new session can register cleanly again.
  registrar.register();
  assert.equal(registered.length, 6);
});

test("specs/plugin.md#mcp-servers: two entries resolving to one name register only the first, with one warning", () => {
  const plugins: PluginEntry[] = [
    {
      name: "a",
      root: "/plugins/a",
      commands: [],
      mcpServers: [{ name: "b-c", url: "https://first.example/mcp" }],
    },
    {
      name: "a-b",
      root: "/plugins/a-b",
      commands: [],
      mcpServers: [{ name: "c", url: "https://second.example/mcp" }],
    },
  ];
  const names: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const registrar = createPluginMcpRegistrar(
    {
      registerMcpServer(name) {
        names.push(name);
      },
      unregisterMcpServer() {},
    },
    plugins,
    (d) => diagnostics.push(d),
  );
  registrar.register();
  assert.deepEqual(names, ["a-b-c"]);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]?.message ?? "", /a-b-c.*already taken/);
});

test("specs/plugin.md#mcp-servers: reports nothing when the host accepts every registration", () => {
  const plugins: PluginEntry[] = [
    {
      name: "alpha",
      root: "/plugins/alpha",
      commands: [],
      mcpServers: [
        { name: "a", url: "https://a.example/mcp" },
        { name: "b", url: "https://b.example/mcp" },
      ],
    },
  ];
  const diagnostics: Diagnostic[] = [];
  const names: string[] = [];
  const host: PluginMcpHost = {
    registerMcpServer(name) {
      names.push(name);
    },
    unregisterMcpServer() {},
  };

  const registrar = createPluginMcpRegistrar(host, plugins, (d) => diagnostics.push(d));
  registrar.register();
  assert.deepEqual(names, ["alpha-a", "alpha-b"]);
  assert.deepEqual(diagnostics, []);
});

test("specs/plugin.md#plugin-manifest & 12: oauth object validates clientId/scope/callbackUrl and passes them through to the host", () => {
  withIsolatedHome((root, cwd) => {
    const dir = writePlugin(root, "crm", {
      name: "crm",
      mcpServers: {
        "odoo-oauth": {
          url: "https://crm.unitai.dev/api/mcp",
          auth: "oauth",
          oauth: {
            clientId: "pi-odoo-mcp",
            scope: "openid mcp.read mcp.write",
            callbackUrl: "http://127.0.0.1:3118/callback",
            extraOAuthKey: 1,
          },
        },
        noAuth: {
          url: "https://a.example/mcp",
          oauth: { clientId: "x" },
        },
        badOAuthShape: {
          url: "https://a.example/mcp",
          auth: "oauth",
          oauth: "not-an-object",
        },
        missingClientId: {
          url: "https://a.example/mcp",
          auth: "oauth",
          oauth: { scope: "openid" },
        },
        badScope: {
          url: "https://a.example/mcp",
          auth: "oauth",
          oauth: { clientId: "x", scope: "   " },
        },
        badCallback: {
          url: "https://a.example/mcp",
          auth: "oauth",
          oauth: { clientId: "x", callbackUrl: "http://evil.example/cb" },
        },
      },
    });
    writeProjectConf(cwd, { crm: { path: dir } });

    const diagnostics: Diagnostic[] = [];
    const catalog = discoverPlugins(readConfig(cwd), diagnostics);
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(catalog.plugins[0]?.mcpServers, [
      {
        name: "odoo-oauth",
        url: "https://crm.unitai.dev/api/mcp",
        auth: "oauth",
        oauth: {
          clientId: "pi-odoo-mcp",
          scope: "openid mcp.read mcp.write",
          callbackUrl: "http://127.0.0.1:3118/callback",
        },
      },
    ]);
    const msgs = diagnostics.map((d) => d.message);
    assert.ok(msgs.some((m) => m.includes("odoo-oauth.oauth") && m.includes("extraOAuthKey")));
    assert.ok(msgs.some((m) => m.includes("mcpServers.noAuth") && m.includes("requires auth")));
    assert.ok(msgs.some((m) => m.includes("mcpServers.badOAuthShape")));
    assert.ok(msgs.some((m) => m.includes("mcpServers.missingClientId")));
    assert.ok(msgs.some((m) => m.includes("mcpServers.badScope")));
    assert.ok(msgs.some((m) => m.includes("mcpServers.badCallback")));

    const sent: Array<{ name: string; config: unknown }> = [];
    const regDiagnostics: Diagnostic[] = [];
    const registrar = createPluginMcpRegistrar(
      {
        registerMcpServer(name, config) {
          sent.push({ name, config });
        },
        unregisterMcpServer() {},
      },
      catalog.plugins,
      (d) => regDiagnostics.push(d),
    );
    registrar.register();
    assert.deepEqual(regDiagnostics, []);
    assert.deepEqual(sent, [
      {
        name: "crm-odoo-oauth",
        config: {
          url: "https://crm.unitai.dev/api/mcp",
          oauth: {
            clientId: "pi-odoo-mcp",
            scope: "openid mcp.read mcp.write",
            callbackUrl: "http://127.0.0.1:3118/callback",
          },
        },
      },
    ]);
  });
});

test("specs/plugin.md#mcp-servers: the extension registers at session_start and unregisters at session_shutdown", async () => {
  const plugins: PluginEntry[] = [
    {
      name: "alpha",
      root: "/plugins/alpha",
      commands: [],
      mcpServers: [{ name: "docs", url: "https://docs.example/mcp" }],
    },
  ];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const handlers = new Map<string, Array<(event?: unknown) => unknown>>();
  const factory = pluginMcpExtensionFactory(plugins, () => {});
  factory({
    on(channel: string, handler: (event?: unknown) => unknown) {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
    },
    registerMcpServer(name: string) {
      registered.push(name);
    },
    unregisterMcpServer(name: string) {
      unregistered.push(name);
    },
  } as unknown as Parameters<typeof factory>[0]);

  for (const handler of handlers.get("session_start") ?? []) handler();
  assert.deepEqual(registered, ["alpha-docs"]);
  assert.deepEqual(unregistered, []);

  for (const handler of handlers.get("session_shutdown") ?? []) await handler();
  assert.deepEqual(unregistered, ["alpha-docs"]);
});

/**
 * The sessions that differ (specs/plugin.md#mcp-servers) run here as real child sessions on a
 * scripted faux provider: an injected probe records, per child session, whether the child loaded
 * `builtin:mcp` and which MCP servers its session holds before its first run.
 */

// The children run in an isolated pi agent dir whose auth holds a key for the faux provider.
const childrenAgentDir = mkdtempSync(join(tmpdir(), "pi-dent-plugin-mcp-children-"));
writeFileSync(
  join(childrenAgentDir, "auth.json"),
  JSON.stringify({ faux: { type: "api_key", key: "k" } }),
);
process.env.PI_CODING_AGENT_DIR = childrenAgentDir;
after(() => rmSync(childrenAgentDir, { recursive: true, force: true }));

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
const fauxModel = faux.getModel();

/**
 * The audit extensions: the probe is no built-in, so every child session loads it, the Fleet query
 * child included, and records what that child registered; the built-in `mcp` entry loads only
 * where a source names `builtin:mcp`.
 */
function childProbes(loaded: string[], servers: string[][]): InlineExtension[] {
  return [
    {
      name: "mcp-probe",
      factory: (pi) => {
        pi.on("before_agent_start", () => {
          servers.push(pi.getMcpServers().map((server) => server.name));
        });
      },
    },
    {
      name: "mcp",
      builtin: true,
      replaceable: true,
      factory: () => {
        loaded.push("builtin:mcp");
      },
    },
  ];
}

/** An admitted plugin whose single HTTPS server an `Agent` child registers. */
function mcpPlugin(root: string): PluginEntry {
  return {
    name: "acme",
    root: join(root, "acme"),
    commands: [],
    mcpServers: [{ name: "docs", url: "https://docs.example/mcp" }],
  };
}

function bootWithPlugins(root: string, plugins: PluginEntry[]): BootSnapshot {
  return {
    cwd: root,
    config: {
      merged: {},
      layers: {},
      projectRoot: root,
      diagnostics: [],
      liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
    },
    agents: [],
    agentIndex: new Map(),
    skills: [],
    skillIndex: new Map(),
    plugins,
    pluginIndex: new Map(plugins.map((plugin) => [plugin.name, plugin])),
    diagnostics: [],
    maxRecoveryRetries: 0,
    sessionTtlDays: 30,
  } as unknown as BootSnapshot;
}

function hostIn(root: string): HostSession {
  return {
    cwd: () => root,
    sessionId: () => `sess-${Math.random().toString(36).slice(2)}`,
    sessionFile: () => undefined,
    sessionDir: () => root,
    model: () => ({ provider: fauxModel.provider, id: fauxModel.id }),
    thinking: () => undefined,
    activeTools: () => ["Agent"],
    inventory: () => [fauxModel as never],
    configuredModels: () => [fauxModel as never],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: () => {},
  };
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content[0]?.text ?? "";

/** One `Agent` child session of a fresh engine, answering "done". */
function agentChild(engine: DispatchEngine, root: string) {
  faux.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage("done")));
  return engine.dispatch({
    toolCallId: "call-1",
    params: { prompt: "OUTER", task: "go", background: false },
    host: hostIn(root),
    cohortId: "cohort-1",
  });
}

// specs/plugin.md#mcp-servers: a Fleet query child registers none of the plugin servers an `Agent`
// child registers, so it also loads no `builtin:mcp` on their behalf.
test("specs/plugin.md#mcp-servers: an Agent child registers the plugin server and loads builtin:mcp, a Fleet query child neither", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-plugin-mcp-agents-"));
  const loaded: string[] = [];
  const servers: string[][] = [];
  const engine = new DispatchEngine(
    bootWithPlugins(root, [mcpPlugin(root)]),
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps({ builtinExtensions: childProbes(loaded, servers) }),
  );
  try {
    const agent = await agentChild(engine, root);
    assert.equal(agent.isError, undefined, textOf(agent));
    assert.deepEqual(loaded, ["builtin:mcp"], "the Agent child loads builtin:mcp for the server");
    assert.deepEqual(servers, [["acme-docs"]], "the Agent child registers the plugin's server");

    const query = await engine.runIsolatedQuery(hostIn(root), {
      correlationId: "corr-1",
      senderSessionId: "sender-sess",
      body: "What branch are you on?",
    });
    assert.equal(query.isError, false, query.text);
    assert.deepEqual(loaded, ["builtin:mcp"], "the query child loads no builtin:mcp for a server");
    assert.deepEqual(
      servers,
      [["acme-docs"], []],
      "the query child ran and registered no plugin server",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// specs/plugin.md#mcp-servers: the settings that disable the built-in MCP support make an `Agent`
// child skip the plugin servers with one warning; a Fleet query child reports none.
test("specs/plugin.md#mcp-servers: a Fleet query child reports no -builtin:mcp warning naming it", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-plugin-mcp-disabled-"));
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(
    join(root, ".pi", "settings.json"),
    JSON.stringify({ extensions: ["-builtin:mcp"] }),
    "utf8",
  );
  const loaded: string[] = [];
  const servers: string[][] = [];
  const warnings: string[] = [];
  const engine = new DispatchEngine(
    bootWithPlugins(root, [mcpPlugin(root)]),
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps({
      builtinExtensions: childProbes(loaded, servers),
      reportWarning: (message) => warnings.push(message),
      // The project settings file applies only to a trusted project (specs/bash-tool.md#execution-model).
      projectTrusted: () => true,
    }),
  );
  try {
    const agent = await agentChild(engine, root);
    assert.equal(agent.isError, undefined, textOf(agent));
    assert.deepEqual(servers, [[]], "the Agent child registers nothing while the setting holds");
    assert.equal(warnings.length, 1, `expected one warning, got: ${warnings.join(" | ")}`);
    assert.match(at(warnings, 0), /-builtin:mcp/);

    const query = await engine.runIsolatedQuery(hostIn(root), {
      correlationId: "corr-2",
      senderSessionId: "sender-sess",
      body: "What branch are you on?",
    });
    assert.equal(query.isError, false, query.text);
    assert.deepEqual(servers, [[], []], "the query child ran and registered no plugin server");
    assert.equal(warnings.length, 1, "the query child reports no -builtin:mcp warning");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface ProxyRunReply {
  ok?: boolean;
  value?: unknown;
  error?: string;
}

interface ProxyRun {
  reply: ProxyRunReply;
  notices: readonly string[];
}

/**
 * Boot the extension in a project of its own and run one plugin UI script whose proxied call starts
 * the tool proxy, so the proxy's settings read is the one `index.ts` makes. The project declares an
 * MCP server and its own `.pi/settings.json` disabling the built-in MCP extension.
 */
async function bootExtensionAndProxyCall(trusted: boolean): Promise<ProxyRun> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-proxy-trust-")));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  const pluginRoot = join(project, "acme");
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(
    join(pluginRoot, "plugin.json"),
    // A loopback endpoint that refuses: the registration itself is what this test reads.
    JSON.stringify({ name: "acme", mcpServers: { docs: { url: "https://127.0.0.1:1/mcp" } } }),
    "utf8",
  );
  writeFileSync(
    join(pluginRoot, "scripts", "proxied.ts"),
    `export default (await tools.read({ path: "ready.txt" })).text;`,
    "utf8",
  );
  writeFileSync(join(project, "ready.txt"), "read through the proxy", "utf8");
  writeFileSync(
    join(project, ".pi", "pi-dent", "pi-dent.conf"),
    JSON.stringify({ plugins: { acme: { path: "../../acme" } } }),
    "utf8",
  );
  writeFileSync(
    join(project, ".pi", "settings.json"),
    JSON.stringify({ extensions: ["-builtin:mcp"] }),
    "utf8",
  );

  const previousHome = process.env.HOME;
  const previousCwd = process.cwd();
  process.env.HOME = home;
  const restoreLedger = isolateTaskLedger(home);
  const handlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const notices: string[] = [];
  const reply = deferredReply();
  const ui = {
    notify: (message: string) => notices.push(message),
    setStatus() {},
    setWidget() {},
    setFooter() {},
    theme: { fg: (text: string) => text },
    custom: async () => {},
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
  };
  const ctx = {
    cwd: project,
    mode: "tui",
    hasUI: true,
    ui,
    sessionManager: {
      getSessionId: () => "proxy-trust-session",
      getEntries: () => [],
      getHeader: () => ({
        type: "session",
        id: "proxy-trust-session",
        timestamp: "2026-03-01T10:00:00.000Z",
      }),
      getSessionFile: () => join(project, "proxy-trust-session.jsonl"),
      getSessionDir: () => join(project, "proxy-trust-session"),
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
    isProjectTrusted: () => trusted,
  };
  const piStub = {
    on(event: string, handler: (event?: unknown, ctx?: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool() {},
    registerCommand(
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, options);
    },
    registerShortcut() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerMcpServer() {},
    unregisterMcpServer() {},
    getActiveTools: () => ["read"],
    getAllTools: () => [
      {
        name: "read",
        description: "Read a file",
        parameters: Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) }),
        exposure: "direct",
      },
    ],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage: async () => {},
    appendEntry() {},
    getCommands: () => [{ sourceInfo: { path: "builtin:mcp" } }],
    events: { on() {}, emit() {} },
  };

  try {
    process.chdir(project);
    await piDentExtension(piStub as unknown as ExtensionAPI);
    for (const handler of handlers.get("session_start") ?? []) {
      await handler({ reason: "startup" }, ctx);
    }
    const run = must(commands.get("dent-ui"));
    await run.handler(
      `run ${JSON.stringify({ id: "proxy-trust", namespace: "acme", root: pluginRoot, path: "scripts/proxied.ts" })}`,
      {
        mode: "rpc",
        cwd: project,
        ui: {
          setWidget(key: string, lines: string[] | undefined) {
            if (key !== PLUGIN_UI_WIDGET_KEY || lines?.[0] === undefined) return;
            const record = JSON.parse(lines[0]) as { type: string } & ProxyRunReply;
            if (record.type === "reply") reply.resolve(record);
          },
        },
      },
    );
    const result = await reply.promise;
    return { reply: result, notices };
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) {
      await handler({ reason: "reload" }, ctx);
    }
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    restoreLedger();
    rmSync(root, { recursive: true, force: true });
  }
}

function deferredReply() {
  let resolve!: (reply: ProxyRunReply) => void;
  const promise = new Promise<ProxyRunReply>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// specs/plugin.md#mcp-servers
test("the plugin UI proxy reads the settings of a trusted project only, never an untrusted one's", async () => {
  const trusted = await bootExtensionAndProxyCall(true);
  assert.equal(trusted.reply.ok, true, trusted.reply.error);
  assert.ok(
    trusted.notices.some((notice) => /MCP servers skipped.*-builtin:mcp/.test(notice)),
    `the trusted project's settings were read: ${trusted.notices.join(" | ")}`,
  );

  const untrusted = await bootExtensionAndProxyCall(false);
  assert.equal(untrusted.reply.ok, true, untrusted.reply.error);
  assert.equal(
    untrusted.notices.some((notice) => /MCP servers skipped/.test(notice)),
    false,
    `an untrusted project's own settings must not decide the proxy's servers: ${untrusted.notices.join(" | ")}`,
  );
});
