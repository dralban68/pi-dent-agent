import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import type { BootSnapshot } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { serializeModelClasses } from "../../lib/model-string.ts";
import { makeSessionTool, sessionParameterSchema } from "../../lib/tools.ts";
import { agentDir } from "../support/isolate-agent-dir.ts";

function boot(
  modelClasses?: Record<string, unknown>,
  modelGuidance?: Record<string, unknown>,
): BootSnapshot {
  const merged: Record<string, unknown> = {};
  if (modelClasses) merged.modelClasses = modelClasses;
  if (modelGuidance) merged.modelGuidance = modelGuidance;
  return {
    cwd: "/w",
    config: {
      merged,
      layers: {},
      projectRoot: "/w",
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
    maxRecoveryRetries: 2,
    sessionTtlDays: 30,
  };
}

interface CtxOptions {
  file?: string | undefined;
  model?: { provider: string; id: string } | undefined;
  thinkingLevel?: string | undefined;
  available?: { provider: string; id: string; reasoning?: boolean }[];
}

function stubCtx(id: string, options: CtxOptions = {}) {
  return {
    cwd: "/w/cwd",
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    sessionManager: { getSessionId: () => id, getSessionFile: () => options.file },
    modelRegistry: { getAvailable: () => options.available ?? [] },
  };
}

function run(
  deps: { boot: BootSnapshot; host?: HostSession | undefined },
  params: Record<string, unknown>,
  ctx: unknown,
) {
  const tool = makeSessionTool({ boot: deps.boot, hostProvider: () => deps.host });
  return tool.execute("tc-1", params as never, undefined, undefined, ctx as never);
}

test("Session registration: name, label, description, snippet, parameterless schema", () => {
  const tool = makeSessionTool({ boot: boot(), hostProvider: () => undefined });
  assert.equal(tool.name, "Session");
  assert.equal(tool.label, "Session");
  assert.equal(
    tool.description,
    "Report the current session: session ID, session file, cwd, model, the models an Agent call may name, model classes, and model guidance.",
  );
  assert.equal(
    tool.promptSnippet,
    "Report the current session's ID, session file, configured models, and model guidance",
  );
  assert.equal(sessionParameterSchema.type, "object");
  assert.deepEqual(sessionParameterSchema.properties, {});
  assert.equal(Reflect.get(sessionParameterSchema, "additionalProperties"), false);
  assert.equal(Value.Check(sessionParameterSchema, {}), true);
  assert.equal(Value.Check(sessionParameterSchema, { extra: 1 }), false);
});

test("Session details: identity, null rules, sorted models, canonical classes", async () => {
  const ctx = stubCtx("s-uuid", {
    file: "/tmp/s.jsonl",
    model: { provider: "anthropic", id: "claude" },
    thinkingLevel: "high",
    available: [
      { provider: "openai", id: "gpt" },
      { provider: "anthropic", id: "claude" },
      { provider: "anthropic", id: "Zed" },
    ],
  });
  const result = await run(
    {
      boot: boot({
        small: "openai/gpt:low",
        big: { provider: "anthropic", id: "claude", thinking: "high" },
        plain: { provider: "anthropic", id: "claude" },
      }),
    },
    {},
    ctx,
  );
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.details, {
    sessionId: "s-uuid",
    sessionKind: "agent",
    userInput: false,
    sessionFile: "/tmp/s.jsonl",
    cwd: "/w/cwd",
    model: "anthropic/claude:high",
    models: ["anthropic/Zed", "anthropic/claude", "openai/gpt"],
    enabledModels: null,
    unconfiguredProviders: [],
    modelClasses: {
      big: "anthropic/claude:high",
      plain: "anthropic/claude",
      small: "openai/gpt:low",
    },
    modelGuidance: null,
    billing: null,
    // Without a task ledger the usage figures are unavailable (specs/session-tool.md#result).
    ledger: "unavailable",
    usage: null,
  });
  // specs/session-tool.md#result
  assert.deepEqual(result.structuredContent, {
    models: ["anthropic/Zed", "anthropic/claude", "openai/gpt"],
    enabledModels: null,
    model: "anthropic/claude:high",
    billing: null,
  });
  const text = result.content[0];
  assert.equal(text?.type, "text");
  assert.equal(
    text?.type === "text" ? text.text : "",
    [
      "sessionId: s-uuid",
      "sessionKind: agent",
      "userInput: false",
      "sessionFile: /tmp/s.jsonl",
      "cwd: /w/cwd",
      "model: anthropic/claude:high",
      "ledger: unavailable",
      "models:",
      "anthropic/Zed",
      "anthropic/claude",
      "openai/gpt",
      "modelClasses:",
      "big → anthropic/claude:high",
      "plain → anthropic/claude",
      "small → openai/gpt:low",
      "usage: ledger unavailable",
    ].join("\n"),
  );
});

// specs/session-tool.md#result
test("Session marks a guided provider without credentials and rechecks when an env key is set", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-session-credentials-"));
  const original = process.env.OPENCODE_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = original;
    rmSync(root, { recursive: true, force: true });
  });
  const registry = new ModelRegistry(
    await ModelRuntime.create({
      modelsPath: null,
      authPath: join(root, "auth.json"),
      refreshOnCreate: false,
    }),
  );
  const target = registry.getAll().find((model) => model.provider === "opencode-go");
  assert.ok(target);
  const label = `${target.provider}/${target.id}`;
  const deps = { boot: boot(undefined, { models: { [label]: { when: "example" } } }) };
  const ctx = { ...stubCtx("credentials"), modelRegistry: registry };
  const missing = await run(deps, {}, ctx);
  assert.deepEqual(missing.details.models, []);
  assert.deepEqual(missing.details.unconfiguredProviders, ["opencode-go"]);
  const first = missing.content[0];
  assert.match(
    first?.type === "text" ? first.text : "",
    /^models:\nunconfiguredProviders:\nopencode-go \(provider-not-configured\)\nmodelClasses:$/m,
  );

  process.env.OPENCODE_API_KEY = "test-only-key";
  const configured = await run(deps, {}, ctx);
  assert.deepEqual(configured.details.unconfiguredProviders, []);
  const second = configured.content[0];
  assert.doesNotMatch(second?.type === "text" ? second.text : "", /provider-not-configured/);
});

test("Session: null file and model, empty models and classes", async () => {
  const result = await run({ boot: boot() }, {}, stubCtx("s2"));
  assert.deepEqual(result.details, {
    sessionId: "s2",
    sessionKind: "agent",
    userInput: false,
    sessionFile: null,
    cwd: "/w/cwd",
    model: null,
    models: [],
    enabledModels: null,
    unconfiguredProviders: [],
    modelClasses: {},
    modelGuidance: null,
    billing: null,
    // Without a task ledger the usage figures are unavailable (specs/session-tool.md#result).
    ledger: "unavailable",
    usage: null,
  });
  const first = result.content[0];
  assert.equal(
    first?.type === "text" ? first.text : "",
    [
      "sessionId: s2",
      "sessionKind: agent",
      "userInput: false",
      "sessionFile: (none)",
      "cwd: /w/cwd",
      "model: (none)",
      "ledger: unavailable",
      "models:",
      "modelClasses:",
      "usage: ledger unavailable",
    ].join("\n"),
  );
});

test("Session: model without thinking level serializes without suffix", async () => {
  const result = await run(
    { boot: boot() },
    {},
    stubCtx("s3", { model: { provider: "p", id: "m" } }),
  );
  assert.equal(result.details.model, "p/m");
});

test("Session: reports the invoking session's own context, not the host's", async () => {
  const host: HostSession = {
    cwd: () => "/other",
    sessionId: () => "dispatcher",
    sessionFile: () => "/other/d.jsonl",
    sessionDir: () => "/other",
    model: () => ({ provider: "x", id: "y" }),
    thinking: () => undefined,
    activeTools: () => [],
    inventory: () => [],
    configuredModels: () => [],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: () => {},
  };
  const result = await run({ boot: boot(), host }, {}, stubCtx("child"));
  assert.equal(result.details.sessionId, "child");
  assert.equal(result.details.sessionFile, null);
  assert.equal(result.details.model, null);
});

test("serializeModelClasses: sorted keys, invalid entries skipped", () => {
  assert.deepEqual(
    Object.entries(serializeModelClasses({ b: "p/m", a: { provider: "p", id: "n" }, bad: 5 })),
    [
      ["a", "p/n"],
      ["b", "p/m"],
    ],
  );
  assert.deepEqual(serializeModelClasses(undefined), {});
});

test("Session: active model guidance filters models and appends guidance", async () => {
  const result = await run(
    {
      boot: boot(undefined, {
        models: {
          "a/flash-1": { when: "quick edits" },
        },
      }),
    },
    {},
    stubCtx("s4", {
      available: [
        { provider: "a", id: "flash-1" },
        { provider: "b", id: "pro-2" },
      ],
    }),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.models, ["a/flash-1"]);
  assert.deepEqual(result.details.modelGuidance, [{ model: "a/flash-1", when: "quick edits" }]);
  const text = result.content[0];
  assert.equal(text?.type, "text");
  const textStr = text?.type === "text" ? text.text : "";
  assert.ok(
    textStr.endsWith("Model guidance:\n- a/flash-1: quick edits\nusage: ledger unavailable"),
    `expected text to end with guidance, got:\n${textStr}`,
  );
});

test("Session: active model guidance with leveled entry strips level for models list", async () => {
  const result = await run(
    {
      boot: boot(undefined, {
        models: {
          "a/flash-1:high": { when: "deep thought" },
        },
      }),
    },
    {},
    stubCtx("s5", {
      // specs/model-string.md#thinking-precedence support of the keyed level needs the inventory's reasoning flag.
      available: [{ provider: "a", id: "flash-1", reasoning: true }],
    }),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.models, ["a/flash-1"]);
  assert.deepEqual(result.details.modelGuidance, [
    { model: "a/flash-1:high", when: "deep thought" },
  ]);
  const text = result.content[0];
  assert.equal(text?.type, "text");
  const textStr = text?.type === "text" ? text.text : "";
  assert.ok(
    textStr.endsWith("Model guidance:\n- a/flash-1:high: deep thought\nusage: ledger unavailable"),
    `expected text to end with guidance, got:\n${textStr}`,
  );
});

test("Session: guided models keep the guidance order, not sorted provider/id order", async () => {
  const result = await run(
    {
      boot: boot(undefined, {
        models: {
          // Guided order is by identifier in ascending ASCII order (`-` sorts before
          // `:`), which is not the order of the provider/id forms they map to.
          "a/claude:high": { when: "deep thought" },
          "a/claude-x": { when: "quick edits" },
        },
      }),
    },
    {},
    stubCtx("s6", {
      available: [
        { provider: "a", id: "claude", reasoning: true },
        { provider: "a", id: "claude-x" },
      ],
    }),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    result.details.modelGuidance,
    [
      { model: "a/claude-x", when: "quick edits" },
      { model: "a/claude:high", when: "deep thought" },
    ],
    "specs/model-guidance.md#guided-models order is ascending ASCII of the identifier",
  );
  assert.deepEqual(result.details.models, ["a/claude-x", "a/claude"]);
});

test("Session: configured guidance matching no inventory model is inactive (null, all models, no section)", async () => {
  const result = await run(
    {
      boot: boot(undefined, {
        models: {
          "a/absent": { when: "not installed" },
        },
      }),
    },
    {},
    stubCtx("s6", {
      available: [{ provider: "b", id: "pro-2" }],
    }),
  );
  assert.equal(result.isError, undefined);
  assert.equal(result.details.modelGuidance, null);
  assert.deepEqual(result.details.models, ["b/pro-2"]);
  const textStr = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.ok(!textStr.includes("Model guidance:"), textStr);
});

test("Session: an absent inventory list is a report of no models, not a tool failure", async () => {
  const result = await run(
    {
      boot: boot(undefined, {
        models: {
          "a/flash-1": { when: "quick edits" },
        },
      }),
    },
    {},
    {
      cwd: "/w/cwd",
      sessionManager: { getSessionId: () => "s7", getSessionFile: () => undefined },
      modelRegistry: { getAvailable: () => undefined },
    },
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.models, []);
  assert.equal(result.details.modelGuidance, null);
});

test("Session: a call with no session ID fails before reporting anything", async () => {
  const ctx = { ...stubCtx(""), sessionManager: { getSessionId: () => undefined } };
  const res = await run({ boot: boot() }, {}, ctx);
  assert.equal(res.isError, true);
  const first = res.content[0];
  assert.equal(
    first?.type === "text" ? first.text : "",
    "no session ID for Session",
    "specs/session-tool.md#result: the failure is the call's whole result",
  );
  assert.equal(res.structuredContent, undefined);
});

const scopeInventory = [
  { provider: "b", id: "sonnet-2" },
  { provider: "a", id: "sonnet-1", reasoning: true },
  { provider: "a", id: "haiku" },
];

/** A session whose global and project settings files hold the given text. */
function settingsFixture(t: TestContext, files: { global?: string; project?: string }) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-dent-session-settings-"));
  const globalFile = join(agentDir, "settings.json");
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalFile, { force: true });
  });
  if (files.global !== undefined) writeFileSync(globalFile, files.global);
  if (files.project !== undefined) {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "settings.json"), files.project);
  }
  return async (trusted = false, guidance?: Record<string, unknown>) => {
    const ctx = {
      ...stubCtx("scope", { available: scopeInventory }),
      cwd,
      isProjectTrusted: () => trusted,
    };
    const result = await run({ boot: boot(undefined, guidance) }, {}, ctx);
    assert.notEqual(result.isError, true);
    const first = result.content[0];
    return { ...result, text: first?.type === "text" ? first.text : "" };
  };
}

const enabled = (...patterns: string[]) => JSON.stringify({ enabledModels: patterns });

// specs/session-tool.md#enabled-models
test("Session enabledModels: the host's matching, in pattern then inventory order, no level", async (t) => {
  const call = settingsFixture(t, { global: enabled("a/haiku", "*sonnet*", "a/sonnet-1:high") });
  const { details, structuredContent, text } = await call();
  const expected = ["a/haiku", "b/sonnet-2", "a/sonnet-1"];
  assert.deepEqual(details.enabledModels, expected);
  assert.deepEqual(details.models, ["a/haiku", "a/sonnet-1", "b/sonnet-2"]);
  assert.deepEqual(structuredContent, {
    models: details.models,
    enabledModels: expected,
    model: null,
    billing: null,
  });
  assert.match(
    text,
    /^models:\na\/haiku\na\/sonnet-1\nb\/sonnet-2\nenabledModels:\na\/haiku\nb\/sonnet-2\na\/sonnet-1\nmodelClasses:$/m,
  );
});

test("Session enabledModels: null for an empty list, [] when no pattern matches", async (t) => {
  const empty = await settingsFixture(t, { global: enabled() })();
  assert.equal(empty.details.enabledModels, null);
  assert.doesNotMatch(empty.text, /enabledModels/);
  const none = await settingsFixture(t, { global: enabled("a/absent-model") })();
  assert.deepEqual(none.details.enabledModels, []);
  assert.match(none.text, /^enabledModels:\nmodelClasses:$/m);
});

test("Session enabledModels: the project's list replaces the global one only when trusted", async (t) => {
  const call = settingsFixture(t, { global: enabled("a/haiku"), project: enabled("b/sonnet-2") });
  assert.deepEqual((await call(false)).details.enabledModels, ["a/haiku"]);
  assert.deepEqual((await call(true)).details.enabledModels, ["b/sonnet-2"]);
});

test("Session enabledModels: independent of model guidance, and read on each call", async (t) => {
  const call = settingsFixture(t, { global: enabled("a/haiku") });
  const guidance = { models: { "b/sonnet-2": { when: "always" } } };
  const first = await call(false, guidance);
  assert.deepEqual(first.details.models, ["b/sonnet-2"]);
  assert.deepEqual(first.details.enabledModels, ["a/haiku"]);
  writeFileSync(join(agentDir, "settings.json"), enabled("a/sonnet-1"));
  assert.deepEqual((await call()).details.enabledModels, ["a/sonnet-1"]);
});

test("Session enabledModels: an unreadable file and a wrong type are reported in the text", async (t) => {
  const broken = await settingsFixture(t, {
    global: '{\n  "enabledModels": [\n    "a/haiku",\n  ],\n  "theme": "dark"\n}\n',
  })();
  assert.equal(broken.details.enabledModels, null);
  assert.match(
    broken.text,
    /^enabledModels: settings not read: .*settings\.json: .+ is not valid JSON\nmodelClasses:$/m,
  );
  const wrong = await settingsFixture(t, { global: '{ "enabledModels": "a/haiku" }' })();
  assert.equal(wrong.details.enabledModels, null);
  assert.match(wrong.text, /^enabledModels: ignored: not a list of strings$/m);
});

test("Session enabledModels: a failed resolution is reported, and the call still succeeds", async (t) => {
  // The host's glob matcher refuses a pattern longer than 65536 characters.
  const { details, text } = await settingsFixture(t, {
    global: enabled("*".padEnd(70_000, "x")),
  })();
  assert.equal(details.enabledModels, null);
  assert.deepEqual(details.models, ["a/haiku", "a/sonnet-1", "b/sonnet-2"]);
  assert.match(text, /^enabledModels: not resolved: .+\nmodelClasses:$/m);
});

test("Session enabledModels: a trusted project's wrong type does not fall back to the global list", async (t) => {
  const call = settingsFixture(t, {
    global: enabled("a/haiku"),
    project: '{ "enabledModels": "b/*" }',
  });
  const { details, text } = await call(true);
  assert.equal(details.enabledModels, null);
  assert.match(text, /^enabledModels: ignored: not a list of strings$/m);
});
