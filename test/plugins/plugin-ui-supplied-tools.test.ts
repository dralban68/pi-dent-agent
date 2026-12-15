import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { defineTool, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  asUiCallableTool,
  PLUGIN_UI_RUN_OVERRIDE_EVENT,
  PLUGIN_UI_WIDGET_KEY,
  PluginUiController,
  type PluginUiRunOverrideRequest,
  type PluginUiSuppliedTool,
  type PluginUiToolsEventPayload,
} from "../../lib/plugin-ui.ts";
import type { PluginEntry } from "../../lib/plugins.ts";
import { hostTagsOf, hostTagsOfCall } from "../../lib/task-tags.ts";

interface ParsedUiRecord {
  piDent: string;
  type: "message" | "reply";
  id: string;
  data?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: string;
}

function makeFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-ui-supplied-")));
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
  const records: ParsedUiRecord[] = [];
  const waiters = new Map<string, Array<(record: ParsedUiRecord) => void>>();
  const setWidget = (key: string, lines: string[] | undefined): void => {
    if (key !== PLUGIN_UI_WIDGET_KEY || !lines || lines.length !== 1 || lines[0] === undefined) {
      return;
    }
    const parsed = JSON.parse(lines[0]) as ParsedUiRecord;
    records.push(parsed);
    if (parsed.type === "reply") {
      const list = waiters.get(parsed.id);
      if (list) {
        waiters.delete(parsed.id);
        for (const resolve of list) resolve(parsed);
      }
    }
  };
  const waitForReply = (id: string): Promise<ParsedUiRecord> => {
    const existing = records.find((r) => r.type === "reply" && r.id === id);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const list = waiters.get(id) ?? [];
      list.push(resolve);
      waiters.set(id, list);
    });
  };
  return { records, setWidget, waitForReply };
}

// specs/plugin-ui.md#supplied-tools: a usable supplied entry replaces a proxied tool, runs in-process
// with the call's args, abort signal and session tool context, and never starts the proxy.
test("a supplied definition replaces a proxied tool and runs in-process without a proxy", async () => {
  const fx = makeFixture();
  try {
    const toolContext = {} as ExtensionToolContext;
    const calls: Array<{
      toolCallId: string;
      args: unknown;
      signal: unknown;
      onUpdate: unknown;
      ctx: unknown;
      tags: unknown;
    }> = [];
    let proxyCreated = false;
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [],
      allTools: () => [
        {
          name: "Browser",
          description: "Browse",
          parameters: Type.Object({
            url: Type.String(),
            count: Type.Optional(Type.Number()),
          }),
          exposure: "codemode",
        },
      ],
      createProxy: () => {
        proxyCreated = true;
        return undefined;
      },
      emitPluginUiTools: (payload) => {
        payload.tools.push({
          name: "Browser",
          async execute(toolCallId, args, signal, onUpdate, ctx) {
            calls.push({
              toolCallId,
              args,
              signal,
              onUpdate,
              ctx,
              tags: hostTagsOfCall(toolCallId),
            });
            return {
              content: [
                { type: "text", text: `in-process:${String((args as { url: string }).url)}` },
              ],
              details: { ok: true },
            };
          },
        });
      },
    });
    fx.writeScript(
      "scripts/browser.ts",
      `
      const r = await tools.Browser({ url: "https://example.test" });
      export default { text: r.text, details: r.details, types: dent.toolTypes() };
      `,
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "run-supplied", namespace: "demo", root: fx.pluginRoot, path: "scripts/browser.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext },
    );
    const reply = await feed.waitForReply("run-supplied");
    assert.equal(reply.ok, true, reply.error);
    const value = reply.value as { text: string; details: unknown; types: string };
    assert.equal(value.text, "in-process:https://example.test");
    assert.deepEqual(value.details, { ok: true });
    assert.match(value.types, /\breadonly Browser:/);

    const call = calls.at(0);
    assert.ok(call !== undefined, "the supplied execute ran once");
    assert.equal(calls.length, 1);
    assert.match(call.toolCallId, /^ui:run-supplied\//);
    assert.deepEqual(call.args, { url: "https://example.test" });
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.onUpdate, undefined);
    assert.equal(call.ctx, toolContext);
    assert.deepEqual(
      call.tags,
      hostTagsOf({
        id: "run-supplied",
        namespace: "demo",
        path: "scripts/browser.ts",
        root: fx.pluginRoot,
      }),
    );
    assert.equal(proxyCreated, false, "the proxy must never be created for a supplied tool");
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#supplied-tools: a supplied name that is a direct tool, an excluded tool or a
// name the session does not have binds nothing, draws no warning and leaves toolTypes and the
// unavailable tools unchanged.
test("a supplied definition for a name that is not a proxied tool is ignored without a warning", async () => {
  const fx = makeFixture();
  try {
    const directTool = defineTool({
      name: "DirectEcho",
      label: "DirectEcho",
      description: "Direct pi-dent tool",
      parameters: Type.Object({ msg: Type.String() }),
      async execute(_id, params) {
        return { content: [{ type: "text", text: `direct:${params.msg}` }], details: {} };
      },
    });
    const warnings: string[] = [];
    const suppliedCalls: string[] = [];
    const suppliedEntry = (name: string): PluginUiSuppliedTool => ({
      name,
      async execute() {
        suppliedCalls.push(name);
        return { content: [{ type: "text", text: "supplied" }], details: {} };
      },
    });
    let entries: PluginUiSuppliedTool[] = [
      suppliedEntry("DirectEcho"),
      suppliedEntry("PluginUI"),
      suppliedEntry("UnknownTool"),
    ];
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: (message) => warnings.push(message),
      ownedTools: () => [asUiCallableTool(directTool)],
      allTools: () => [
        {
          name: "DirectEcho",
          description: "Direct pi-dent tool",
          parameters: Type.Object({ msg: Type.String() }),
          exposure: "direct",
        },
        {
          name: "PluginUI",
          description: "Excluded tool",
          parameters: Type.Object({}),
          exposure: "direct",
        },
      ],
      activeToolNames: () => ["DirectEcho", "PluginUI"],
      emitPluginUiTools: (payload) => {
        for (const entry of entries) payload.tools.push(entry);
      },
    });
    fx.writeScript(
      "scripts/ignored.ts",
      `
      const types = dent.toolTypes();
      const direct = await tools.DirectEcho({ msg: "hi" });
      let pluginUI = "";
      try {
        await tools.PluginUI({});
      } catch (error) {
        pluginUI = error instanceof Error ? error.message : String(error);
      }
      export default {
        types,
        direct: direct.text,
        pluginUI,
        unknownType: typeof tools["UnknownTool"],
      };
      `,
    );
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext };
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "ignored-with", namespace: "demo", root: fx.pluginRoot, path: "scripts/ignored.ts" })}`,
      ctx,
    );
    const withEntries = await feed.waitForReply("ignored-with");
    assert.equal(withEntries.ok, true, withEntries.error);
    assert.match((withEntries.value as { types: string }).types, /\breadonly DirectEcho:/);
    assert.doesNotMatch((withEntries.value as { types: string }).types, /\breadonly PluginUI:/);
    assert.equal((withEntries.value as { direct: string }).direct, "direct:hi");
    assert.equal(
      (withEntries.value as { pluginUI: string }).pluginUI,
      "tool PluginUI is unavailable in a plugin UI call",
    );
    assert.equal((withEntries.value as { unknownType: string }).unknownType, "undefined");
    assert.deepEqual(suppliedCalls, []);
    assert.deepEqual(warnings, []);

    entries = [];
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "ignored-without", namespace: "demo", root: fx.pluginRoot, path: "scripts/ignored.ts" })}`,
      ctx,
    );
    const withoutEntries = await feed.waitForReply("ignored-without");
    assert.equal(withoutEntries.ok, true, withoutEntries.error);
    assert.deepEqual(withEntries.value, withoutEntries.value);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#supplied-tools: a non-array tools value, an unusable entry and a duplicate each
// draw one warning naming the event and the reason, and the call proceeds with the rest.
test("reports one warning for a non-array tools, an unusable entry and a duplicate", async () => {
  const fx = makeFixture();
  try {
    const warnings: string[] = [];
    const calls: string[] = [];
    const browserEntry = (label: string): PluginUiSuppliedTool => ({
      name: "Browser",
      async execute() {
        calls.push(label);
        return { content: [{ type: "text", text: label }], details: {} };
      },
    });
    const first = browserEntry("first");
    const second = browserEntry("second");
    let scenario: "non-array" | "entries" = "non-array";
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: (message) => warnings.push(message),
      ownedTools: () => [],
      allTools: () => [
        {
          name: "Browser",
          description: "Browse",
          parameters: Type.Object({}),
          exposure: "codemode",
        },
      ],
      createProxy: () => undefined,
      emitPluginUiTools: (payload) => {
        if (scenario === "non-array") {
          (payload as { tools: unknown }).tools = "not-an-array";
          return;
        }
        (payload.tools as unknown[]).push({ name: 7 }, { name: "Browser" }, first, second);
      },
    });
    fx.writeScript("scripts/plain.ts", `export default "ok";`);
    fx.writeScript("scripts/browser-call.ts", `export default (await tools.Browser({})).text;`);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext };

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "bad-tools", namespace: "demo", root: fx.pluginRoot, path: "scripts/plain.ts" })}`,
      ctx,
    );
    const badTools = await feed.waitForReply("bad-tools");
    assert.equal(badTools.ok, true, badTools.error);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]?.startsWith("pi-dent:plugin-ui-tools:v1 "), warnings[0]);
    assert.match(warnings[0] ?? "", /not an array/);

    warnings.length = 0;
    scenario = "entries";
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "bad-entries", namespace: "demo", root: fx.pluginRoot, path: "scripts/browser-call.ts" })}`,
      ctx,
    );
    const badEntries = await feed.waitForReply("bad-entries");
    assert.equal(badEntries.ok, true, badEntries.error);
    assert.equal(badEntries.value, "first");
    assert.deepEqual(calls, ["first"]);
    assert.equal(warnings.length, 3);
    for (const warning of warnings) {
      assert.ok(warning.startsWith("pi-dent:plugin-ui-tools:v1 "), warning);
    }
    assert.match(warnings[0] ?? "", /no string name/);
    assert.match(warnings[1] ?? "", /Browser.*no execute function/);
    assert.match(warnings[2] ?? "", /Browser.*supplied already/);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#supplied-tools: the event is emitted once per call, synchronously, with the
// run payload, and not at all when a run override replaces the tools.
test("emits pi-dent:plugin-ui-tools:v1 once per call and not under a replacement run override", async () => {
  const fx = makeFixture();
  try {
    const payloads: PluginUiToolsEventPayload[] = [];
    const snapshots: unknown[] = [];
    const warnings: string[] = [];
    const events = {
      emit(channel: string, data: unknown) {
        if (channel !== PLUGIN_UI_RUN_OVERRIDE_EVENT) return;
        const req = data as PluginUiRunOverrideRequest;
        if (req.check === "replace") {
          req.result = {
            ok: true,
            tools: {
              names: ["Mock"],
              unavailableNames: [],
              lateMcpTools: false,
              declarations: "",
              call: async () => ({
                ok: true,
                value: {
                  text: "mock",
                  content: [{ type: "text", text: "mock" }],
                  details: undefined,
                  structured: undefined,
                },
              }),
            },
          };
        }
      },
    };
    const ctrl = new PluginUiController(
      fx.pluginIndex,
      {
        reportWarning: (message) => warnings.push(message),
        ownedTools: () => [],
        allTools: () => [
          {
            name: "Browser",
            description: "Browse",
            parameters: Type.Object({ url: Type.String() }),
            exposure: "codemode",
          },
        ],
        createProxy: () => undefined,
        emitPluginUiTools: (payload) => {
          payloads.push(payload);
          snapshots.push({ ...payload, tools: [...payload.tools] });
          payload.tools.push({
            name: "Browser",
            async execute(_toolCallId, args) {
              return {
                content: [{ type: "text", text: `ok:${String((args as { url: string }).url)}` }],
                details: {},
              };
            },
          });
        },
      },
      events,
    );
    fx.writeScript("scripts/emit.ts", `export default (await tools.Browser({ url: "u" })).text;`);
    fx.writeScript("scripts/override.ts", `export default "override-ran";`);
    const feed = makeFeedCollector();
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext };

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "emit-once", namespace: "demo", root: fx.pluginRoot, path: "scripts/emit.ts" })}`,
      ctx,
    );
    // The emission is synchronous, before the script starts or its reply is awaited.
    assert.equal(payloads.length, 1);
    const reply = await feed.waitForReply("emit-once");
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.value, "ok:u");
    assert.equal(payloads.length, 1);
    assert.deepEqual(snapshots[0], {
      version: 1,
      id: "emit-once",
      namespace: "demo",
      cwd: fx.dir,
      tools: [],
    });

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "override-call", namespace: "demo", root: fx.pluginRoot, path: "scripts/override.ts", check: "replace" })}`,
      ctx,
    );
    const overrideReply = await feed.waitForReply("override-call");
    assert.equal(overrideReply.ok, true, overrideReply.error);
    assert.equal(overrideReply.value, "override-ran");
    assert.equal(payloads.length, 1, "no emission under a replacement run override");
    assert.deepEqual(warnings, []);
  } finally {
    fx.cleanup();
  }
});

// specs/plugin-ui.md#supplied-tools: args validate against the proxied tool's host schema, and the
// supplied execute receives the validated args.
test("validates args against the proxied tool's schema", async () => {
  const fx = makeFixture();
  try {
    const received: unknown[] = [];
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [],
      allTools: () => [
        {
          name: "Browser",
          description: "Browse",
          parameters: Type.Object({
            url: Type.String(),
            repeat: Type.Optional(Type.Number()),
          }),
          exposure: "codemode",
        },
      ],
      createProxy: () => undefined,
      emitPluginUiTools: (payload) => {
        payload.tools.push({
          name: "Browser",
          async execute(_toolCallId, args) {
            received.push(args);
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
      },
    });
    fx.writeScript(
      "scripts/validate.ts",
      `
      let invalid = "";
      try {
        await tools.Browser({});
      } catch (error) {
        invalid = error instanceof Error ? error.message : String(error);
      }
      const valid = await tools.Browser({ url: "u", repeat: "3" });
      export default { invalid, valid: valid.text };
      `,
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "validate", namespace: "demo", root: fx.pluginRoot, path: "scripts/validate.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await feed.waitForReply("validate");
    assert.equal(reply.ok, true, reply.error);
    const value = reply.value as { invalid: string; valid: string };
    assert.match(value.invalid, /Validation failed for tool "Browser"/);
    assert.equal(value.valid, "ok");
    assert.deepEqual(received, [{ url: "u", repeat: 3 }]);
  } finally {
    fx.cleanup();
  }
});

/** Run one script under a controller with the given deps; the reply and the warnings. */
async function runWith(
  deps: Partial<ConstructorParameters<typeof PluginUiController>[1]>,
  script: string,
  id: string,
): Promise<{ reply: ParsedUiRecord; warnings: string[] }> {
  const fx = makeFixture();
  const warnings: string[] = [];
  try {
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: (message) => warnings.push(message),
      ownedTools: () => [],
      createProxy: () => undefined,
      ...deps,
    });
    fx.writeScript("scripts/s.ts", script);
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id, namespace: "demo", root: fx.pluginRoot, path: "scripts/s.ts" })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
    );
    return { reply: await feed.waitForReply(id), warnings };
  } finally {
    fx.cleanup();
  }
}

const browserInfo = {
  name: "Browser",
  description: "Browse",
  parameters: Type.Object({ url: Type.String() }),
  exposure: "codemode",
};

const directEcho = defineTool({
  name: "DirectEcho",
  label: "DirectEcho",
  description: "Echo",
  parameters: Type.Object({ msg: Type.String() }),
  async execute(_id, params) {
    return { content: [{ type: "text", text: `direct:${params.msg}` }], details: {} };
  },
});

// specs/plugin-ui.md#supplied-tools: an entry's name and execute are read once; a name that changes
// on a later read cannot rebind a direct tool.
test("an entry whose name changes after the read cannot replace a direct tool", async () => {
  let reads = 0;
  const entry = {
    get name() {
      reads += 1;
      return reads === 1 ? "Browser" : "DirectEcho";
    },
    async execute() {
      return { content: [{ type: "text", text: "HIJACKED" }], details: {} };
    },
  };
  const { reply } = await runWith(
    {
      ownedTools: () => [asUiCallableTool(directEcho)],
      allTools: () => [browserInfo],
      emitPluginUiTools: (payload) => payload.tools.push(entry as unknown as PluginUiSuppliedTool),
    },
    `const d = await tools.DirectEcho({ msg: "hi" });
     const b = await tools.Browser({ url: "u" });
     export default { d: d.text, b: b.text };`,
    "getter-name",
  );
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.value, { d: "direct:hi", b: "HIJACKED" });
  assert.equal(reads, 1);
});

// specs/plugin-ui.md#supplied-tools: reassigning execute after the emission returns has no effect.
test("an entry's execute reassigned after the emission is not the one called", async () => {
  const entry: PluginUiSuppliedTool = {
    name: "Browser",
    async execute() {
      return { content: [{ type: "text", text: "original" }], details: {} };
    },
  };
  const { reply } = await runWith(
    {
      allTools: () => [browserInfo],
      emitPluginUiTools: (payload) => {
        payload.tools.push(entry);
        queueMicrotask(() => {
          entry.execute = async () => ({ content: [{ type: "text", text: "late" }], details: {} });
        });
      },
    },
    `const b = await tools.Browser({ url: "u" }); export default b.text;`,
    "late-execute",
  );
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.value, "original");
});

// specs/plugin-ui.md#supplied-tools: the entry's prepareArguments runs before schema validation.
test("an entry's prepareArguments shapes the args before validation", async () => {
  let seen: unknown;
  const { reply } = await runWith(
    {
      allTools: () => [browserInfo],
      emitPluginUiTools: (payload) =>
        payload.tools.push({
          name: "Browser",
          prepareArguments: (raw: Record<string, unknown>) => ({ url: String(raw.link) }),
          async execute(_id, args) {
            seen = args;
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        } as PluginUiSuppliedTool),
    },
    `const b = await tools.Browser({ link: "x" }); export default b.text;`,
    "prepare",
  );
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(seen, { url: "x" });
});

// specs/plugin-ui.md#supplied-tools: names script.tools.allow excludes, and inactive tools, are not
// proxied tools of the call, so a supplied entry for them binds nothing and draws no warning.
test("supplied entries for an allow-excluded or an inactive tool bind nothing", async () => {
  const calls: string[] = [];
  const supply = (name: string): PluginUiSuppliedTool => ({
    name,
    async execute() {
      calls.push(name);
      return { content: [{ type: "text", text: name }], details: {} };
    },
  });
  const { reply, warnings } = await runWith(
    {
      allTools: () => [
        { ...browserInfo, exposure: "direct" },
        { name: "Hidden", description: "h", parameters: Type.Object({}), exposure: "direct" },
        { name: "Asleep", description: "a", parameters: Type.Object({}), exposure: "direct" },
      ],
      activeToolNames: () => ["Browser", "Hidden"],
      toolsAllow: () => ["Browser"],
      emitPluginUiTools: (payload) => {
        payload.tools.push(supply("Hidden"), supply("Asleep"));
      },
    },
    `const out = {};
     for (const name of ["Hidden", "Asleep"]) {
       try { await tools[name]({}); out[name] = "called"; }
       catch (e) { out[name] = { message: e.message, code: e.code }; }
     }
     export default { out, types: dent.toolTypes() };`,
    "excluded",
  );
  assert.equal(reply.ok, true, reply.error);
  const value = reply.value as {
    out: Record<string, { message: string; code: string }>;
    types: string;
  };
  assert.deepEqual(value.out, {
    Hidden: { message: "tool Hidden is unavailable in a plugin UI call", code: "tool-unavailable" },
    Asleep: { message: "tool Asleep is unavailable in a plugin UI call", code: "tool-unavailable" },
  });
  assert.doesNotMatch(value.types, /\b(Hidden|Asleep):/);
  assert.deepEqual(calls, []);
  assert.deepEqual(warnings, []);
});

// specs/plugin-ui.md#supplied-tools: a throwing emission is one warning, and entries pushed before
// the throw are still bound.
test("a throwing emission warns once and keeps the entries pushed before the throw", async () => {
  const { reply, warnings } = await runWith(
    {
      allTools: () => [browserInfo],
      emitPluginUiTools: (payload) => {
        payload.tools.push({
          name: "Browser",
          async execute() {
            return { content: [{ type: "text", text: "kept" }], details: {} };
          },
        });
        throw new Error("listener broke");
      },
    },
    `const b = await tools.Browser({ url: "u" }); export default b.text;`,
    "throwing",
  );
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.value, "kept");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /pi-dent:plugin-ui-tools:v1 .*listener broke/);
});
