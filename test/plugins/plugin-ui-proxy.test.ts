import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  createMcpExtension,
  defineTool,
  AgentSession,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { asUiCallableTool, PLUGIN_UI_WIDGET_KEY, PluginUiController } from "../../lib/plugin-ui.ts";
import { PluginUiToolProxy } from "../../lib/plugin-ui-proxy.ts";
import type { PluginEntry } from "../../lib/plugins.ts";
import { pluginMcpExtensionFactory } from "../../lib/plugin-mcp.ts";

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-ui-proxy-")));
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

/** The message and code of a rejected call. */
async function rejectionOf(
  promise: Promise<unknown>,
): Promise<{ code?: unknown; message: string }> {
  try {
    await promise;
  } catch (error) {
    return {
      code: error instanceof Error ? (error as { code?: unknown }).code : undefined,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  assert.fail("expected the call to reject");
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

test("proxies built-in host tools lazily, declares direct + proxied in dent.toolTypes(), and keeps excluded tools unavailable", async () => {
  const fx = makeFixture();
  let proxyRef: PluginUiToolProxy | undefined;
  try {
    writeFileSync(join(fx.dir, "hello.txt"), "line-one\nline-two\nline-three\n", "utf8");

    const directTool = defineTool({
      name: "DirectEcho",
      label: "DirectEcho",
      description: "Direct pi-dent tool",
      parameters: Type.Object({ msg: Type.String() }),
      async execute(_id, params) {
        return { content: [{ type: "text", text: `direct:${params.msg}` }], details: {} };
      },
    });

    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(directTool)],
      allTools: () => [
        {
          name: "DirectEcho",
          description: "Direct pi-dent tool",
          parameters: Type.Object({ msg: Type.String() }),
          exposure: "direct",
        },
        {
          name: "read",
          description: "Read a file",
          parameters: Type.Object({
            path: Type.String(),
            limit: Type.Optional(Type.Number()),
          }),
          exposure: "direct",
        },
        {
          name: "bash",
          description: "Inactive built-in bash",
          parameters: Type.Object({ command: Type.String() }),
          exposure: "direct",
        },
        {
          name: "Script",
          description: "Script tool",
          parameters: Type.Object({ code: Type.String() }),
          exposure: "direct",
        },
        {
          name: "AskUserQuestion",
          description: "Ask user",
          parameters: Type.Object({}),
          exposure: "direct",
        },
      ],
      activeToolNames: () => ["DirectEcho", "read", "Script", "AskUserQuestion"],
      createProxy: () => {
        proxyRef = new PluginUiToolProxy({
          reportWarning: () => {},
          cwd: fx.dir,
          isProjectTrusted: true,
          extensions: { sources: [], tools: [] },
          excludeTools: ["bash"],
          builtinExtensions: [],
        });
        return proxyRef;
      },
    });

    // First UI call touches only DirectEcho: proxy must NOT be started.
    fx.writeScript(
      "scripts/direct-only.ts",
      `
      const r = await tools.DirectEcho({ msg: "hi" });
      export default r.text;
      `,
    );
    const feed = makeFeedCollector();
    const ctx = {
      cwd: fx.dir,
      setWidget: feed.setWidget,
      toolContext: {} as ExtensionToolContext,
    };

    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r1", namespace: "demo", root: fx.pluginRoot, path: "scripts/direct-only.ts", data: null })}`,
      ctx,
    );
    const r1 = await feed.waitForReply("r1");
    assert.equal(r1.ok, true);
    assert.equal(r1.value, "direct:hi");
    assert.equal(
      proxyRef,
      undefined,
      "proxy must not be created when only direct tools are called",
    );

    // Second UI call invokes built-in `read` (proxied), checks dent.toolTypes(), and tests excluded tools.
    fx.writeScript(
      "scripts/proxied-read.ts",
      `
      const types = dent.toolTypes();
      const file = await tools.read({ path: "hello.txt", limit: 2 });
      const unavailable: Record<string, { message: string; code: unknown }> = {};
      for (const name of ["Script", "AskUserQuestion", "bash"]) {
        try {
          await tools[name]({});
        } catch (err) {
          unavailable[name] = {
            message: err instanceof Error ? err.message : String(err),
            code: err instanceof Error ? (err as { code?: unknown }).code : undefined,
          };
        }
      }
      export default { types, text: file.text, unavailable };
      `,
    );
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r2", namespace: "demo", root: fx.pluginRoot, path: "scripts/proxied-read.ts", data: null })}`,
      ctx,
    );
    const r2 = await feed.waitForReply("r2");
    assert.equal(r2.ok, true);
    const val = r2.value as {
      types: string;
      text: string;
      unavailable: Record<string, { message: string; code: unknown }>;
    };
    assert.match(val.text, /line-one/);
    assert.match(val.text, /line-two/);
    assert.doesNotMatch(val.text, /line-three/);
    assert.match(val.types, /\breadonly DirectEcho:/);
    assert.match(val.types, /\breadonly read:/);
    assert.doesNotMatch(val.types, /\breadonly Script:/);
    assert.doesNotMatch(val.types, /\breadonly AskUserQuestion:/);
    assert.doesNotMatch(val.types, /\breadonly bash:/);
    for (const name of ["Script", "AskUserQuestion", "bash"]) {
      assert.equal(
        val.unavailable[name]?.message,
        `tool ${name} is unavailable in a plugin UI call`,
      );
      assert.equal(val.unavailable[name]?.code, "tool-unavailable");
    }
    assert.ok(proxyRef !== undefined, "proxy should have been created");
    assert.equal((proxyRef as PluginUiToolProxy).isStarted(), true);

    await ctrl.disposeProxy();
  } finally {
    await proxyRef?.dispose();
    fx.cleanup();
  }
});

// specs/script-tool.md#calling-tool: a proxied extension tool's structured value reaches the script.
test("a proxied extension tool's structuredContent reaches the script as structured", async () => {
  const fx = makeFixture();
  let proxy: PluginUiToolProxy | undefined;
  try {
    const parameters = Type.Object({ kind: Type.String() });
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [],
      allTools: () => [{ name: "struct_tool", description: "S", parameters, exposure: "direct" }],
      activeToolNames: () => ["struct_tool"],
      createProxy: () => {
        proxy = new PluginUiToolProxy({
          reportWarning: () => {},
          cwd: fx.dir,
          isProjectTrusted: true,
          extensions: { sources: [], tools: [] },
          builtinExtensions: [],
          extraExtensionFactories: [
            (pi) => {
              pi.registerTool({
                name: "struct_tool",
                label: "struct_tool",
                description: "S",
                parameters,
                async execute(_id, params) {
                  return {
                    content: [{ type: "text", text: params.kind }],
                    details: {},
                    ...(params.kind === "with" ? { structuredContent: { n: 1 } } : {}),
                  };
                },
              });
            },
          ],
        });
        return proxy;
      },
    });
    fx.writeScript(
      "scripts/struct.ts",
      `export default [
        (await tools.struct_tool({ kind: "with" })).structured,
        (await tools.struct_tool({ kind: "without" })).structured,
      ];`,
    );
    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-s", namespace: "demo", root: fx.pluginRoot, path: "scripts/struct.ts", data: null })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await feed.waitForReply("r-s");
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual(reply.value, [{ n: 1 }, null]);
    await ctrl.disposeProxy();
  } finally {
    await proxy?.dispose();
    fx.cleanup();
  }
});

test("proxy serializes calls in FIFO order, aborts queued calls without running them, and aborts in-flight calls on cancel", async () => {
  const fx = makeFixture();
  let proxy: PluginUiToolProxy | undefined;
  try {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    let signalFirstEntered: (() => void) | undefined;
    let firstEntered = new Promise<void>((resolve) => {
      signalFirstEntered = resolve;
    });
    let firstAborted = false;

    proxy = new PluginUiToolProxy({
      reportWarning: () => {},
      cwd: fx.dir,
      isProjectTrusted: true,
      extensions: { sources: [], tools: [] },
      builtinExtensions: [],
      extraExtensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "slow_tool",
            label: "slow_tool",
            description: "Slow stand-in tool",
            parameters: Type.Object({ tag: Type.String() }),
            async execute(_id, params, signal) {
              order.push(`start:${params.tag}`);
              if (params.tag === "first") {
                await new Promise<void>((resolve) => {
                  releaseFirst = resolve;
                  signalFirstEntered?.();
                  signal?.addEventListener(
                    "abort",
                    () => {
                      firstAborted = true;
                      resolve();
                    },
                    { once: true },
                  );
                });
              }
              order.push(`end:${params.tag}`);
              return { content: [{ type: "text", text: `ok:${params.tag}` }], details: {} };
            },
          });
        },
      ],
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();

    const p1 = proxy.call("slow_tool", { tag: "first" }, ac1.signal, undefined);
    const p2 = proxy.call("slow_tool", { tag: "second-aborted" }, ac2.signal, undefined);
    const p3 = proxy.call("slow_tool", { tag: "third" }, ac3.signal, undefined);

    await firstEntered;

    // Abort queued second call before first finishes
    ac2.abort();
    const abortedQueued = await rejectionOf(p2);
    assert.equal(abortedQueued.code, "aborted");
    assert.match(abortedQueued.message, /Tool call aborted/);

    // Release first, third should run next
    releaseFirst?.();
    const [res1, res3] = await Promise.all([p1, p3]);
    assert.equal(res1.isError, false);
    assert.equal(res3.isError, false);
    assert.deepEqual(order, ["start:first", "end:first", "start:third", "end:third"]);
    assert.equal(firstAborted, false);

    // Now test aborting an in-flight call
    releaseFirst = undefined;
    firstEntered = new Promise<void>((resolve) => {
      signalFirstEntered = resolve;
    });
    const acInFlight = new AbortController();
    const pInFlight = proxy.call("slow_tool", { tag: "first" }, acInFlight.signal, undefined);
    await firstEntered;
    acInFlight.abort();
    const abortedInFlight = await rejectionOf(pInFlight);
    assert.equal(abortedInFlight.code, "aborted");
    assert.match(abortedInFlight.message, /Tool call aborted/);
    assert.equal(firstAborted, true);

    // Test dispose() rejecting queued calls and aborting in-flight call cleanly
    releaseFirst = undefined;
    firstEntered = new Promise<void>((resolve) => {
      signalFirstEntered = resolve;
    });
    const pActive = proxy.call(
      "slow_tool",
      { tag: "first" },
      new AbortController().signal,
      undefined,
    );
    const pQueued = proxy.call(
      "slow_tool",
      { tag: "queued-at-dispose" },
      new AbortController().signal,
      undefined,
    );
    await firstEntered;
    const disposePromise = proxy.dispose();
    const endedQueued = await rejectionOf(pQueued);
    assert.equal(endedQueued.code, "proxy-ended");
    assert.match(endedQueued.message, /Plugin UI proxy session ended/);
    await disposePromise;
    await pActive.catch(() => {});
  } finally {
    await proxy?.dispose();
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-proxy: a call rejected for an abort has message Tool call aborted and code aborted.
test("a call with an already aborted signal rejects as aborted", async () => {
  const proxy = new PluginUiToolProxy({
    reportWarning: () => {},
    cwd: "",
    isProjectTrusted: false,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
  });
  try {
    const controller = new AbortController();
    controller.abort(new Error("caller aborted"));
    const rejection = await rejectionOf(proxy.call("any_tool", {}, controller.signal, undefined));
    assert.equal(rejection.code, "aborted");
    assert.equal(rejection.message, "Tool call aborted");
  } finally {
    await proxy.dispose();
  }
});

// specs/config-file.md#disabled-tools
test("the proxy refuses a disabled tool without running it", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  let ran = false;
  const proxy = new PluginUiToolProxy({
    reportWarning: () => {},
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    disabledTools: new Set(["custom_disabled"]),
    extraExtensionFactories: [
      (pi) => {
        pi.registerTool({
          name: "custom_disabled",
          label: "custom_disabled",
          description: "A disabled tool",
          parameters: Type.Object({}),
          async execute() {
            ran = true;
            return { content: [{ type: "text", text: "ran" }], details: {} };
          },
        });
      },
    ],
  });
  t.after(async () => {
    await proxy.dispose();
  });
  const rejection = await rejectionOf(
    proxy.call("custom_disabled", {}, new AbortController().signal, undefined),
  );
  assert.equal(rejection.code, "tool-unavailable");
  assert.equal(rejection.message, "tool custom_disabled is unavailable in a plugin UI call");
  assert.equal(ran, false);
});

// specs/config-file.md#disabled-tools: a permitted proxied tool cannot run a disabled one nested,
// and the entries write* and * match only those exact names.
for (const target of ["custom_secret", "write"]) {
  for (const disabled of [true, false]) {
    test(`a proxied tool delegating to ${disabled ? "the disabled" : "the enabled"} ${target} ${disabled ? "gets an error" : "runs it, with write* and * disabled"}`, async (t) => {
      const fx = makeFixture();
      t.after(() => fx.cleanup());
      let ran = false;
      const proxy = new PluginUiToolProxy({
        reportWarning: () => {},
        cwd: fx.dir,
        isProjectTrusted: true,
        extensions: { sources: [], tools: [] },
        builtinExtensions: [],
        disabledTools: new Set(disabled ? ["custom_secret", "write"] : ["write*", "*"]),
        extraExtensionFactories: [
          (pi) => {
            pi.registerTool({
              name: "custom_secret",
              label: "custom_secret",
              description: "A disabled tool",
              parameters: Type.Object({}),
              exposure: "codemode",
              async execute() {
                ran = true;
                return { content: [{ type: "text", text: "ran" }], details: {} };
              },
            });
            pi.registerTool({
              name: "custom_delegate",
              label: "custom_delegate",
              description: "Delegates to another tool",
              parameters: Type.Object({}),
              exposure: "codemode",
              async execute(_id, _params, _signal, _update, ctx) {
                const outcome = await ctx.executeTool(target, {
                  path: join(fx.dir, "written.txt"),
                  content: "x",
                });
                return {
                  content: [{ type: "text", text: outcome.isError ? "refused" : "executed" }],
                  details: {},
                };
              },
            });
          },
        ],
      });
      t.after(async () => {
        await proxy.dispose();
      });
      const result = await proxy.call(
        "custom_delegate",
        {},
        new AbortController().signal,
        undefined,
      );
      assert.equal(result.isError, false, JSON.stringify(result.result.content));
      assert.deepEqual(result.result.content, [
        { type: "text", text: disabled ? "refused" : "executed" },
      ]);
      assert.equal(ran || existsSync(join(fx.dir, "written.txt")), !disabled);
    });
  }
}

// specs/plugin-ui.md#tool-proxy
for (const exposure of ["codemode", "deferred"] as const) {
  test(`a ${exposure} tool of no MCP server runs through the proxy`, async (t) => {
    const fx = makeFixture();
    t.after(() => fx.cleanup());
    const proxy = new PluginUiToolProxy({
      reportWarning: () => {},
      cwd: fx.dir,
      isProjectTrusted: true,
      extensions: { sources: [], tools: [] },
      builtinExtensions: [],
      extraExtensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "custom_codemode",
            label: "custom_codemode",
            description: "A tool of no MCP server",
            parameters: Type.Object({ text: Type.String() }),
            exposure,
            async execute(_id, params) {
              return {
                content: [{ type: "text", text: `${exposure}:${params.text}` }],
                details: {},
              };
            },
          });
        },
      ],
    });
    t.after(async () => {
      await proxy.dispose();
    });

    const result = await proxy.call(
      "custom_codemode",
      { text: "hi" },
      new AbortController().signal,
      undefined,
    );

    assert.equal(result.isError, false, JSON.stringify(result.result.content));
    assert.deepEqual(result.result.content, [{ type: "text", text: `${exposure}:hi` }]);
  });
}

// specs/plugin-ui.md#tool-proxy: a failed restore of a tool's activation after a proxied call is
// one warning of the parent session, never a stderr write that would corrupt an interactive
// terminal UI, and it leaves the call's outcome alone.
test("a failed restore of a tool's activation reaches the warning reporter", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const warnings: string[] = [];
  const proxy = new PluginUiToolProxy({
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    reportWarning: (message) => warnings.push(message),
    extraExtensionFactories: [
      (pi) => {
        pi.registerTool({
          name: "custom_codemode",
          label: "custom_codemode",
          description: "A codemode tool of no MCP server",
          parameters: Type.Object({}),
          exposure: "codemode",
          async execute() {
            return { content: [{ type: "text", text: "ran" }], details: {} };
          },
        });
      },
    ],
  });
  t.after(async () => {
    await proxy.dispose();
  });

  const realSetActiveToolsByName = AgentSession.prototype.setActiveToolsByName;
  const stderrWrites: string[] = [];
  const realStderrWrite = process.stderr.write;
  let activated = false;
  let outcome: Awaited<ReturnType<PluginUiToolProxy["call"]>>;
  try {
    process.stderr.write = ((chunk: unknown): boolean => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    // The host API's own way to fail: the restore is the call that drops the tool again.
    AgentSession.prototype.setActiveToolsByName = function (
      this: AgentSession,
      toolNames: string[],
    ): void {
      if (toolNames.includes("custom_codemode")) {
        activated = true;
        realSetActiveToolsByName.call(this, toolNames);
        return;
      }
      if (activated) throw new Error("restore exploded");
      realSetActiveToolsByName.call(this, toolNames);
    };

    outcome = await proxy.call("custom_codemode", {}, new AbortController().signal, undefined);
  } finally {
    AgentSession.prototype.setActiveToolsByName = realSetActiveToolsByName;
    process.stderr.write = realStderrWrite;
  }

  assert.equal(outcome.isError, false, JSON.stringify(outcome.result.content));
  assert.deepEqual(outcome.result.content, [{ type: "text", text: "ran" }]);
  assert.deepEqual(warnings, [
    'Plugin UI proxy failed to restore tools after "custom_codemode": restore exploded',
  ]);
  assert.deepEqual(stderrWrites, []);
});

// specs/plugin-ui.md#tool-proxy
test("an inactive tool is inactive again after its proxied call, whether it returns or fails", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const proxy = new PluginUiToolProxy({
    reportWarning: () => {},
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    extraExtensionFactories: [
      (pi) => {
        const activeNames = (): string => pi.getActiveTools().toSorted().join(",");
        const report = async () => ({
          content: [{ type: "text" as const, text: activeNames() }],
          details: {},
        });
        pi.registerTool({
          name: "active_names",
          label: "active_names",
          description: "The tools the proxy session declares",
          parameters: Type.Object({}),
          execute: report,
        });
        pi.registerTool({
          name: "custom_codemode",
          label: "custom_codemode",
          description: "A codemode tool of no MCP server",
          parameters: Type.Object({}),
          exposure: "codemode",
          execute: report,
        });
        pi.registerTool({
          name: "custom_deferred",
          label: "custom_deferred",
          description: "A deferred tool of no MCP server",
          parameters: Type.Object({}),
          exposure: "deferred",
          async execute() {
            throw new Error("deferred tool failed on purpose");
          },
        });
      },
    ],
  });
  t.after(async () => {
    await proxy.dispose();
  });
  const signal = new AbortController().signal;
  const textOf = (outcome: Awaited<ReturnType<PluginUiToolProxy["call"]>>): string => {
    for (const part of outcome.result.content) {
      if (typeof part === "object" && part !== null && "text" in part) {
        if (typeof part.text === "string") return part.text;
      }
    }
    assert.fail(`no text part in ${JSON.stringify(outcome.result.content)}`);
  };
  const activeNames = async (): Promise<string> =>
    textOf(await proxy.call("active_names", {}, signal, undefined));

  const baseline = await activeNames();
  assert.doesNotMatch(baseline, /custom_codemode|custom_deferred/);

  const during = textOf(await proxy.call("custom_codemode", {}, signal, undefined));
  assert.match(during, /custom_codemode/, "the tool is active for its own call");
  assert.equal(await activeNames(), baseline, "the successful call restores the tool set");

  const failed = await proxy.call("custom_deferred", {}, signal, undefined);
  assert.equal(failed.isError, true, JSON.stringify(failed.result.content));
  assert.equal(await activeNames(), baseline, "the failed call restores the tool set");
});

test("extension load failure in proxy rejects only its tool and does not break direct tools", async () => {
  const fx = makeFixture();
  let proxy: PluginUiToolProxy | undefined;
  try {
    const missingExt = join(fx.dir, "does-not-exist-ext.ts");
    const directTool = defineTool({
      name: "DirectOk",
      label: "DirectOk",
      description: "Direct tool",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "direct-ok" }], details: {} };
      },
    });

    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [asUiCallableTool(directTool)],
      allTools: () => [
        {
          name: "DirectOk",
          description: "Direct",
          parameters: Type.Object({}),
          exposure: "direct",
        },
        {
          name: "broken_ext_tool",
          description: "From broken ext",
          parameters: Type.Object({}),
          exposure: "direct",
        },
      ],
      activeToolNames: () => ["DirectOk", "broken_ext_tool"],
      createProxy: () => {
        proxy = new PluginUiToolProxy({
          reportWarning: () => {},
          cwd: fx.dir,
          isProjectTrusted: true,
          extensions: {
            sources: [missingExt],
            tools: [{ name: "broken_ext_tool", source: missingExt }],
          },
          builtinExtensions: [],
        });
        return proxy;
      },
    });

    fx.writeScript(
      "scripts/fail-ext.ts",
      `
      let proxyErr = "";
      let proxyErrCode = "";
      try {
        await tools.broken_ext_tool({});
      } catch (err) {
        proxyErr = err instanceof Error ? err.message : String(err);
        proxyErrCode = err instanceof Error ? String((err as { code?: unknown }).code) : "";
      }
      const direct = await tools.DirectOk({});
      export default { proxyErr, proxyErrCode, direct: direct.text };
      `,
    );

    const feed = makeFeedCollector();
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: "r-fail", namespace: "demo", root: fx.pluginRoot, path: "scripts/fail-ext.ts", data: null })}`,
      { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
    );
    const reply = await feed.waitForReply("r-fail");
    assert.equal(reply.ok, true);
    const val = reply.value as { proxyErr: string; proxyErrCode: string; direct: string };
    assert.match(val.proxyErr, /Extension for tool "broken_ext_tool" failed to load in proxy/);
    assert.equal(val.proxyErrCode, "proxy-failed");
    assert.equal(val.direct, "direct-ok");

    await ctrl.disposeProxy();
  } finally {
    await proxy?.dispose();
    fx.cleanup();
  }
});

/** Minimal real JSON-RPC 2.0 MCP server over stdio, answering `ping` with `pong:<msg>`. */
function writeEchoMcpServer(dir: string): string {
  const serverPath = join(dir, "echo-mcp-server.mjs");
  writeFileSync(
    serverPath,
    `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "echo-mcp", version: "1.0.0" },
          },
        }) + "\\n");
      } else if (req.method === "tools/list") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            tools: [{
              name: "ping",
              description: "Echo a message",
              inputSchema: {
                type: "object",
                properties: { msg: { type: "string" } },
                required: ["msg"],
              },
            }],
          },
        }) + "\\n");
      } else if (req.method === "tools/call") {
        const msg = req.params?.arguments?.msg ?? "";
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "pong:" + msg }] },
        }) + "\\n");
      }
    });
    `,
    "utf8",
  );
  return serverPath;
}

// specs/plugin-ui.md#tool-functions, specs/plugin-ui.md#tool-proxy
test("the first UI call waits for MCP registration in both sessions", async () => {
  const fx = makeFixture();
  let proxy: PluginUiToolProxy | undefined;
  try {
    const serverPath = writeEchoMcpServer(fx.dir);

    // User-global MCP config under an isolated PI_CODING_AGENT_DIR so pi's built-in MCP
    // extension connects to the real stdio MCP server without needing interactive project
    // approval.
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const tempAgentDir = join(fx.dir, "agent-dir");
    mkdirSync(tempAgentDir, { recursive: true });
    writeFileSync(
      join(tempAgentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: {
            command: process.execPath,
            args: [serverPath],
          },
        },
      }),
      "utf8",
    );
    process.env.PI_CODING_AGENT_DIR = tempAgentDir;

    try {
      const name = "mcp__echo__ping";
      const hostTool = {
        name,
        description: "Echo a message",
        parameters: Type.Object({ msg: Type.String() }),
        exposure: "codemode",
      };
      let notifyLookup: (() => void) | undefined;
      const lookupStarted = new Promise<void>((resolve) => {
        notifyLookup = resolve;
      });
      let notifyChildStart: (() => void) | undefined;
      const childStarting = new Promise<void>((resolve) => {
        notifyChildStart = resolve;
      });
      let childActiveTools: (() => readonly string[]) | undefined;
      let hostSnapshotRead = false;
      let hostConnected = false;
      const ctrl = new PluginUiController(fx.pluginIndex, {
        reportWarning: () => {},
        ownedTools: () => [],
        allTools: () => {
          if (hostSnapshotRead) notifyLookup?.();
          hostSnapshotRead = true;
          return hostConnected ? [hostTool] : [];
        },
        builtinMcpEnabled: () => true,
        activeToolNames: () => [],
        createProxy: () => {
          proxy = new PluginUiToolProxy({
            reportWarning: () => {},
            cwd: fx.dir,
            isProjectTrusted: true,
            extensions: {
              sources: ["builtin:mcp"],
              tools: [{ name: "mcp__echo__ping", source: "builtin:mcp" }],
            },
            builtinExtensions: [{ name: "mcp", factory: createMcpExtension(), builtin: true }],
            extraExtensionFactories: [
              (pi) => {
                pi.on("session_start", () => {
                  childActiveTools = () => pi.getActiveTools();
                  notifyChildStart?.();
                });
              },
            ],
          });
          return proxy;
        },
      });

      fx.writeScript(
        "scripts/call-mcp.ts",
        `
        const ping = tools["mcp__echo__ping"];
        if (typeof ping !== "function") throw new Error("first lookup missed MCP tool");
        const declared = dent.toolTypes().includes("mcp__echo__ping");
        const enumerated = Object.keys(tools).includes("mcp__echo__ping");
        const inTools = "mcp__echo__ping" in tools;
        const unrelated = typeof tools.NotATool;
        const sameFunction = ping === tools["mcp__echo__ping"];
        const res = await ping({ msg: "from-ui" });
        export default {
          text: res.text,
          structured: res.structured,
          declared,
          enumerated,
          inTools,
          unrelated,
          sameFunction,
        };
        `,
      );

      const feed = makeFeedCollector();
      ctrl.handleCommand(
        `run ${JSON.stringify({ id: "r-mcp", namespace: "demo", root: fx.pluginRoot, path: "scripts/call-mcp.ts", data: null })}`,
        { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
      );

      const replyPending = feed.waitForReply("r-mcp");
      await Promise.race([
        Promise.all([lookupStarted, childStarting]),
        replyPending.then((reply) =>
          assert.fail(
            `reply before both sessions started MCP registration: ${JSON.stringify(reply)}`,
          ),
        ),
      ]);
      hostConnected = true;
      const reply = await replyPending;
      assert.equal(reply.ok, true, `expected ok reply, got: ${JSON.stringify(reply)}`);
      assert.deepEqual(reply.value, {
        text: "pong:from-ui",
        // specs/script-tool.md#calling-tool: pi's MCP extension's structuredContent, forwarded.
        structured: { content: [{ type: "text", text: "pong:from-ui" }] },
        declared: false,
        enumerated: false,
        inTools: false,
        unrelated: "undefined",
        sameFunction: true,
      });
      assert.equal(childActiveTools?.().includes(name), false);

      await ctrl.disposeProxy();
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  } finally {
    await proxy?.dispose();
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-functions
test("late MCP lookup still refuses tools that are not eligible", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  fx.writeScript(
    "scripts/gated-mcp.ts",
    `
    const errors = {};
    for (const name of ["mcp__slow__unallowed", "mcp__slow__hidden", "mcp__slow__inactive", "mcp__slow__schema"]) {
      try { await tools[name]({}); }
      catch (err) { errors[name] = { message: err.message, code: err.code }; }
    }
    export default errors;
  `,
  );
  let pending = true;
  const allowed = ["mcp__slow__hidden", "mcp__slow__inactive", "mcp__slow__schema"];
  const feed = makeFeedCollector();
  const ctrl = new PluginUiController(fx.pluginIndex, {
    reportWarning: () => {},
    ownedTools: () => [],
    allTools: () => {
      if (pending) {
        pending = false;
        return [];
      }
      return [
        {
          name: "mcp__slow__hidden",
          description: "Hidden",
          exposure: "hidden",
          parameters: Type.Object({}),
        },
        {
          name: "mcp__slow__inactive",
          description: "Inactive",
          exposure: "direct",
          parameters: Type.Object({}),
        },
        {
          name: "mcp__slow__schema",
          description: "Array",
          exposure: "codemode",
          parameters: Type.Array(Type.String()),
        },
      ];
    },
    activeToolNames: () => [],
    builtinMcpEnabled: () => true,
    toolsAllow: () => allowed,
    createProxy: () => undefined,
  });
  ctrl.handleCommand(
    `run ${JSON.stringify({ id: "gates", namespace: "demo", root: fx.pluginRoot, path: "scripts/gated-mcp.ts" })}`,
    { cwd: fx.dir, setWidget: feed.setWidget },
  );
  const reply = await feed.waitForReply("gates");
  assert.deepEqual(
    reply.value,
    Object.fromEntries(
      ["mcp__slow__unallowed", ...allowed].map((name) => [
        name,
        {
          message: `tool ${name} is unavailable in a plugin UI call`,
          code: "tool-unavailable",
        },
      ]),
    ),
  );
});

// specs/plugin-ui.md#tool-proxy
test("a tool missing in the proxy times out without delaying a ready call", async (t) => {
  const fx = makeFixture();
  const proxy = new PluginUiToolProxy({
    reportWarning: () => {},
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
  });
  t.after(async () => {
    await proxy.dispose();
    fx.cleanup();
  });
  await proxy.warm();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  writeFileSync(join(fx.dir, "ready.txt"), "ready while MCP is pending\n");
  fx.writeScript(
    "scripts/pending-proxy.ts",
    `
    const pending = tools.mcp__x__y({}).catch((error) => ({ name: error.name, message: error.message }));
    const ready = await tools.read({ path: "ready.txt" });
    dent.ui.send(ready.text);
    export default await pending;
  `,
  );
  const ctrl = new PluginUiController(fx.pluginIndex, {
    reportWarning: () => {},
    ownedTools: () => [],
    allTools: () => [
      {
        name: "mcp__x__y",
        description: "Not in the proxy",
        exposure: "codemode",
        parameters: Type.Object({}),
      },
      {
        name: "read",
        description: "Read a file",
        parameters: Type.Object({ path: Type.String() }),
      },
    ],
    createProxy: () => proxy,
  });
  let onReady: ((record: ParsedUiRecord) => void) | undefined;
  const ready = new Promise<ParsedUiRecord>((resolve) => {
    onReady = resolve;
  });
  const feed = makeFeedCollector();
  ctrl.handleCommand(
    `run ${JSON.stringify({ id: "pending-proxy", namespace: "demo", root: fx.pluginRoot, path: "scripts/pending-proxy.ts" })}`,
    {
      cwd: fx.dir,
      setWidget(key, lines) {
        feed.setWidget(key, lines);
        const last = feed.records.at(-1);
        if (last?.type === "message") onReady?.(last);
      },
    },
  );
  const reply = feed.waitForReply("pending-proxy");
  const message = await Promise.race([
    ready,
    reply.then((record) => assert.fail(JSON.stringify(record))),
  ]);
  assert.match(String(message.data), /ready while MCP is pending/);
  t.mock.timers.tick(12_000);
  assert.deepEqual((await reply).value, {
    name: "ToolError",
    message:
      'MCP tool "mcp__x__y" was not registered in the plugin UI proxy session within 12000 ms; the host has it, but its server is slow to start or failed in the headless proxy.',
  });
});

// specs/plugin-ui.md#tool-functions
for (const ending of ["timeout", "cancel"] as const) {
  test(`an unregistered MCP tool stops waiting on ${ending}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const fx = makeFixture();
    t.after(() => fx.cleanup());
    fx.writeScript(
      "scripts/missing-mcp.ts",
      `
      let error;
      try { await tools.mcp__slow__ping({}); }
      catch (err) { error = { name: err.name, message: err.message }; }
      export default error;
    `,
    );
    const feed = makeFeedCollector();
    let onLookup: (() => void) | undefined;
    let readSnapshot = false;
    let readAfterReply = false;
    const lookup = new Promise<void>((resolve) => {
      onLookup = resolve;
    });
    const ctrl = new PluginUiController(fx.pluginIndex, {
      reportWarning: () => {},
      ownedTools: () => [],
      allTools: () => {
        if (feed.records.some((record) => record.type === "reply")) readAfterReply = true;
        if (readSnapshot) onLookup?.();
        readSnapshot = true;
        return [];
      },
      builtinMcpEnabled: () => true,
      createProxy: () => undefined,
    });
    const ctx = { cwd: fx.dir, setWidget: feed.setWidget };
    ctrl.handleCommand(
      `run ${JSON.stringify({ id: ending, namespace: "demo", root: fx.pluginRoot, path: "scripts/missing-mcp.ts" })}`,
      ctx,
    );
    const replyPending = feed.waitForReply(ending);
    await Promise.race([
      lookup,
      replyPending.then((reply) =>
        assert.fail(`reply before MCP lookup: ${JSON.stringify(reply)}`),
      ),
    ]);
    if (ending === "cancel") {
      ctrl.handleCommand(`cancel ${JSON.stringify({ ids: [ending] })}`, ctx);
      const reply = await replyPending;
      assert.equal(reply.ok, false);
      assert.match(reply.error ?? "", /cancel/i);
    } else {
      t.mock.timers.tick(12_000);
      const reply = await replyPending;
      assert.deepEqual(reply.value, {
        name: "ToolError",
        message:
          'MCP tool "mcp__slow__ping" was not registered in the host session within 12000 ms.',
      });
    }
    t.mock.timers.tick(12_000);
    assert.equal(readAfterReply, false, "settled UI calls must not keep looking up tools");
  });
}

test("proxy registers plugin-declared mcpServers with the host's MCP support so plugin UI sessions load them", async () => {
  const fx = makeFixture();
  let proxy: PluginUiToolProxy | undefined;
  try {
    const agentDir = join(fx.dir, "agent-dir");
    mkdirSync(agentDir, { recursive: true });
    // One reachable stdio server boots the proxy session; the plugin servers themselves stay
    // unreachable, which their registrations survive (specs/plugin.md#mcp-servers).
    const serverPath = writeEchoMcpServer(fx.dir);
    writeFileSync(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          cfg: { command: process.execPath, args: [serverPath], exposure: "direct" },
        },
      }),
      "utf8",
    );

    const plugins: PluginEntry[] = [
      {
        name: "crm",
        root: fx.pluginRoot,
        commands: [],
        mcpServers: [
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
        ],
      },
      {
        name: "acme.crm",
        root: fx.pluginRoot,
        commands: [],
        mcpServers: [{ name: "bad-url", url: "https://unreachable.example/mcp" }],
      },
    ];

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const diagnostics: string[] = [];
      let extensionRegisteredNames: string[] | undefined;
      const ctrl = new PluginUiController(fx.pluginIndex, {
        reportWarning: () => {},
        ownedTools: () => [],
        allTools: () => [
          {
            name: "mcp__cfg__ping",
            description: "Echo a message",
            parameters: Type.Object({ msg: Type.Optional(Type.String()) }),
            exposure: "direct",
          },
        ],
        activeToolNames: () => ["mcp__cfg__ping"],
        createProxy: () => {
          proxy = new PluginUiToolProxy({
            reportWarning: () => {},
            cwd: fx.dir,
            isProjectTrusted: true,
            extensions: {
              sources: ["builtin:mcp"],
              tools: [{ name: "mcp__cfg__ping", source: "builtin:mcp" }],
            },
            builtinExtensions: [{ name: "mcp", factory: createMcpExtension(), builtin: true }],
            extraExtensionFactories: [
              pluginMcpExtensionFactory(plugins, (d) => diagnostics.push(d.message)),
              // Records what the host's registry holds once pi-dent's session_start ran.
              (pi) => {
                pi.on("session_start", () => {
                  extensionRegisteredNames = pi.getMcpServers().map((server) => server.name);
                });
              },
            ],
          });
          return proxy;
        },
      });

      fx.writeScript(
        "scripts/list-mcp.ts",
        `
        const res = await tools["mcp__cfg__ping"]({ msg: "boot" });
        export default res.text;
        `,
      );

      const feed = makeFeedCollector();
      ctrl.handleCommand(
        `run ${JSON.stringify({ id: "r-list-mcp", namespace: "demo", root: fx.pluginRoot, path: "scripts/list-mcp.ts", data: null })}`,
        { cwd: fx.dir, setWidget: feed.setWidget, toolContext: {} as ExtensionToolContext },
      );

      const reply = await feed.waitForReply("r-list-mcp");
      assert.equal(reply.ok, true, `expected ok reply, got: ${JSON.stringify(reply)}`);
      // The valid registration reached the host's registry and reports nothing; the dotted
      // namespace cannot register (the host allows only letters, digits, "_" and "-") and
      // warns exactly once, naming the registered name (specs/plugin.md#mcp-servers).
      assert.deepEqual(extensionRegisteredNames, ["crm-odoo-oauth"]);
      assert.equal(diagnostics.length, 1);
      assert.match(diagnostics[0] ?? "", /acme\.crm-bad-url.*failed to register/);

      await ctrl.disposeProxy();
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  } finally {
    await proxy?.dispose();
    fx.cleanup();
  }
});

// specs/plugin-ui.md#tool-proxy: a failed abort or dispose of the proxy session is one warning of
// the parent session, never a stderr write that would corrupt an interactive terminal UI.
test("a failed abort and a failed dispose of the proxy session reach the warning reporter", async () => {
  const fx = makeFixture();
  const warnings: string[] = [];
  const proxy = new PluginUiToolProxy({
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    shutdownTimeoutMs: 100,
    reportWarning: (message) => warnings.push(message),
  });
  const realAbort = AgentSession.prototype.abort;
  const realDispose = AgentSession.prototype.dispose;
  const disposed: { session: AgentSession | undefined } = { session: undefined };
  try {
    await proxy.warm();
    AgentSession.prototype.abort = async () => {
      throw new Error("abort exploded");
    };
    AgentSession.prototype.dispose = function (this: AgentSession): void {
      disposed.session = this;
      throw new Error("dispose exploded");
    };
    await proxy.dispose();
  } finally {
    AgentSession.prototype.abort = realAbort;
    AgentSession.prototype.dispose = realDispose;
    disposed.session?.dispose();
    fx.cleanup();
  }
  assert.deepEqual(warnings, [
    "Plugin UI proxy failed to abort the proxy session: abort exploded",
    "Plugin UI proxy failed to dispose the proxy session: dispose exploded",
  ]);
});

// specs/plugin-ui.md#tool-proxy: a reporter that throws cannot stop the remaining shutdown steps,
// and its own failure is reported nowhere rather than written to stderr.
test("a throwing warning reporter does not stop the shutdown steps", async (t) => {
  const fx = makeFixture();
  const proxy = new PluginUiToolProxy({
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    shutdownTimeoutMs: 100,
    reportWarning: () => {
      throw new Error("reporter exploded");
    },
  });
  const realAbort = AgentSession.prototype.abort;
  const realDispose = AgentSession.prototype.dispose;
  const steps: string[] = [];
  const stderrWrites: string[] = [];
  const disposed: { session: AgentSession | undefined } = { session: undefined };
  t.mock.method(process.stderr, "write", (chunk: unknown) => {
    stderrWrites.push(String(chunk));
    return true;
  });
  try {
    await proxy.warm();
    AgentSession.prototype.abort = async () => {
      steps.push("abort");
      throw new Error("abort exploded");
    };
    AgentSession.prototype.dispose = function (this: AgentSession): void {
      steps.push("dispose");
      disposed.session = this;
    };
    await proxy.dispose();
  } finally {
    AgentSession.prototype.abort = realAbort;
    AgentSession.prototype.dispose = realDispose;
    disposed.session?.dispose();
    fx.cleanup();
  }
  assert.deepEqual(steps, ["abort", "dispose"], "the dispose step still runs");
  assert.deepEqual(stderrWrites, [], "nothing is written to stderr");
});

// specs/plugin-ui.md#tool-proxy: a failed clearing of the proxy session's message history after a
// proxied call is one warning, and it MUST NOT change the call's outcome.
test("a failed clear of the proxy session's message history reaches the warning reporter", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const warnings: string[] = [];
  let armed = false;
  const proxy = new PluginUiToolProxy({
    cwd: fx.dir,
    isProjectTrusted: true,
    extensions: { sources: [], tools: [] },
    builtinExtensions: [],
    reportWarning: (message) => warnings.push(message),
    extraExtensionFactories: [
      (pi) => {
        pi.registerTool({
          name: "plain_tool",
          label: "plain_tool",
          description: "A tool of no MCP server",
          parameters: Type.Object({}),
          async execute() {
            // The clear the proxy runs after this call is the one that fails.
            armed = true;
            return { content: [{ type: "text", text: "ran" }], details: {} };
          },
        });
      },
    ],
  });
  t.after(async () => {
    await proxy.dispose();
  });

  const realState = Object.getOwnPropertyDescriptor(Agent.prototype, "state");
  const stderrWrites: string[] = [];
  const realStderrWrite = process.stderr.write;
  let outcome: Awaited<ReturnType<PluginUiToolProxy["call"]>>;
  try {
    process.stderr.write = ((chunk: unknown): boolean => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    // The host API's own way to fail: the message history assignment the proxy clears with.
    Object.defineProperty(Agent.prototype, "state", {
      configurable: true,
      get(this: Agent) {
        const state = realState?.get?.call(this) as Record<PropertyKey, unknown>;
        return new Proxy(state, {
          set(target, property, value) {
            if (property === "messages" && armed) throw new Error("message clear exploded");
            return Reflect.set(target, property, value);
          },
        });
      },
    });
    outcome = await proxy.call("plain_tool", {}, new AbortController().signal, undefined);
  } finally {
    if (realState !== undefined) Object.defineProperty(Agent.prototype, "state", realState);
    process.stderr.write = realStderrWrite;
  }

  assert.equal(outcome.isError, false, JSON.stringify(outcome.result.content));
  assert.deepEqual(outcome.result.content, [{ type: "text", text: "ran" }]);
  assert.deepEqual(warnings, [
    'Plugin UI proxy failed to clear messages after "plain_tool": message clear exploded',
  ]);
  assert.deepEqual(stderrWrites, []);
});

// specs/plugin-ui.md#tool-proxy: the proxy inherits the parent session's project trust, so an
// untrusted project's `.pi/settings.json` never decides the proxy session's built-in tools. The
// observable effect is the built-in `read` of a proxied call: active without the project file.
for (const trusted of [false, true]) {
  test(`a proxy of ${trusted ? "a trusted" : "an untrusted"} session ${trusted ? "applies" : "ignores"} the project's settings`, async () => {
    const fx = makeFixture();
    const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-ui-proxy-agent-")));
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    // pi's agent dir, so the global settings file is the test's, not the machine's.
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const proxy = new PluginUiToolProxy({
      cwd: fx.dir,
      isProjectTrusted: trusted,
      extensions: { sources: [], tools: [] },
      reportWarning: () => {},
    });
    let outcome: Awaited<ReturnType<PluginUiToolProxy["call"]>>;
    try {
      writeFileSync(join(fx.dir, "hello.txt"), "hello\n", "utf8");
      mkdirSync(join(fx.dir, ".pi"), { recursive: true });
      writeFileSync(join(fx.dir, ".pi", "settings.json"), JSON.stringify({ defaultTools: [] }));
      outcome = await proxy.call(
        "read",
        { path: "hello.txt" },
        new AbortController().signal,
        undefined,
      );
    } finally {
      await proxy.dispose();
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
      fx.cleanup();
    }

    if (trusted) {
      // The project's file took the built-in tools away, so the proxied call finds no `read`.
      assert.equal(outcome.isError, true, JSON.stringify(outcome.result.content));
      assert.doesNotMatch(JSON.stringify(outcome.result.content), /hello/);
      return;
    }
    assert.equal(outcome.isError, false, JSON.stringify(outcome.result.content));
    assert.match(JSON.stringify(outcome.result.content), /hello/);
  });
}
