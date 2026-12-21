import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "../../lib/engine.ts";
import type { HostSession } from "../../lib/host.ts";
import { TaskRegistry } from "../../lib/registry.ts";
import { makeScriptTool } from "../../lib/script-tool.ts";
import { selectTools, toolDeclarations } from "../../lib/script-tool-types.ts";
import { at } from "../support/must.ts";
import {
  cleanupRoots,
  fixture as searchFixture,
  harness,
  hitAddresses,
  testClock,
} from "../search-tool/support.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";

/**
 * Script tool functions (specs/script-tool.md#calling-tool) through `execute`, against a real
 * worker and a fake host `executeTool`.
 */

interface FakeTool {
  name: string;
  description: string;
  parameters: unknown;
  outputSchema?: unknown;
}

interface Outcome {
  result: {
    content: unknown[];
    details?: unknown;
    structuredContent?: unknown;
    structured?: unknown;
  };
  isError: boolean;
}

interface NestedCall {
  name: string;
  args: unknown;
  signal: AbortSignal | undefined;
}

interface Fixture {
  run: (params: Record<string, unknown>) => Promise<ToolResult>;
  calls: NestedCall[];
  registry: TaskRegistry;
  /** The invoking session's agent directory. */
  agentDir: string;
  cleanup: () => void;
}

const objectTool = (name: string, extra: Partial<FakeTool> = {}): FakeTool => ({
  name,
  description: `${name} tool`,
  parameters: { type: "object", properties: { q: { type: "string" } } },
  ...extra,
});

function makeFixture(
  tools: FakeTool[],
  respond: (call: NestedCall) => Promise<Outcome>,
  toolsAllow?: readonly string[],
  disabledTools?: ReadonlySet<string>,
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-script-tools-"));
  const host = {
    cwd: () => root,
    sessionId: () => "sess-tools",
    sessionFile: () => undefined,
    sessionDir: () => root,
    model: () => undefined,
    thinking: () => undefined,
    activeTools: () => ["Script"],
    inventory: () => [],
    configuredModels: () => [],
    contextWindow: () => undefined,
    compaction: () => undefined,
    notify: () => {},
  } as HostSession;
  const registry = new TaskRegistry(() => host);
  const tool = makeScriptTool({
    catalog: livePluginCatalog(),
    registry: () => registry,
    hostProvider: () => host,
    cohortFor: (id) => `cohort-${id}`,
    agentDir: () => join(root, "agent"),
    ...(toolsAllow === undefined ? {} : { toolsAllow: () => toolsAllow }),
    disabledTools,
  });
  const calls: NestedCall[] = [];
  const ctx = {
    tools: [...tools, objectTool("Script")],
    executeTool: (name: string, args: unknown, options?: { signal?: AbortSignal }) => {
      const call = { name, args, signal: options?.signal };
      calls.push(call);
      return respond(call);
    },
  } as unknown as ExtensionToolContext;
  return {
    run: (params) => tool.execute("call-1", params as never, undefined, undefined, ctx),
    calls,
    registry,
    agentDir: join(root, "agent"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ok = (text: string, extra: Partial<Outcome["result"]> = {}): Promise<Outcome> =>
  Promise.resolve({ result: { content: [{ type: "text", text }], ...extra }, isError: false });

function returnValue(result: ToolResult): unknown {
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return (result.details as { returnValue: unknown }).returnValue;
}

function textOf(result: ToolResult): string {
  const part = at(result.content, 0);
  return part.type === "text" ? part.text : "";
}

/** The JSON objects of a tool log's lines. */
function logLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function stderrOf(result: ToolResult): string {
  return String((result.details as { stderr: unknown }).stderr);
}

test("tool functions: a nested call resolves to a frozen ToolResult", async () => {
  const f = makeFixture([objectTool("echo"), objectTool("mcp__web__fetch")], () =>
    ok("line 1", {
      content: [
        { type: "text", text: "line 1", extra: true },
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "text", text: "line 2" },
        { type: "resource", uri: "file:///x" },
        { type: "text" },
        7,
      ],
      details: { n: 1, skip: undefined },
      structuredContent: { kept: true },
    }),
  );
  try {
    const result = await f.run({
      code: `
        const r = await tools.echo({ q: "hi" });
        export default {
          keys: Object.keys(tools),
          frozen: Object.isFrozen(tools) && Object.isFrozen(r) && Object.isFrozen(r.content),
          text: r.text,
          content: r.content,
          details: r.details,
          structured: r.structured,
        };`,
    });
    assert.deepEqual(returnValue(result), {
      keys: ["echo", "mcp__web__fetch", "Script"],
      frozen: true,
      text: "line 1\nline 2",
      content: [
        { type: "text", text: "line 1" },
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "text", text: "line 2" },
        { type: "other", kind: "resource" },
        { type: "other", kind: "text" },
        { type: "other", kind: "" },
      ],
      details: { n: 1 },
      structured: { kept: true },
    });
    assert.deepEqual(
      f.calls.map(({ name, args }) => ({ name, args })),
      [{ name: "echo", args: { q: "hi" } }],
    );
  } finally {
    f.cleanup();
  }
});

test("tool functions: dent.toolTypes() returns the call's declarations", async () => {
  const tools = [objectTool("echo"), objectTool("odd", { parameters: { type: "string" } })];
  const f = makeFixture(tools, () => ok(""));
  try {
    const result = await f.run({ code: "dent.toolTypes()" });
    assert.equal(
      returnValue(result),
      toolDeclarations(selectTools([...tools, objectTool("Script")], ["*"])),
    );
  } finally {
    f.cleanup();
  }
});

test("tool functions: script.tools.allow limits the bound tools", async () => {
  const f = makeFixture([objectTool("echo"), objectTool("mcp__a__x")], () => ok(""), ["mcp__*"]);
  try {
    const result = await f.run({ code: "Object.keys(tools)" });
    assert.deepEqual(returnValue(result), ["mcp__a__x", "Script"]);
  } finally {
    f.cleanup();
  }
});

test("tool functions: a nested call with isError rejects with a ToolError", async () => {
  const f = makeFixture([objectTool("fail"), objectTool("silent")], (call) =>
    Promise.resolve({
      result: { content: call.name === "fail" ? [{ type: "text", text: "boom" }] : [] },
      isError: true,
    }),
  );
  try {
    const result = await f.run({
      code: `
        const errors = [];
        for (const name of ["fail", "silent"]) {
          try { await tools[name]({}); } catch (e) { errors.push([e.name, e.message]); }
        }
        export default errors;`,
    });
    assert.deepEqual(returnValue(result), [
      ["ToolError", "boom"],
      ["ToolError", "tool silent failed"],
    ]);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool, step 2: the code is details.code, else details.failureCode, else tool-error.
test("tool functions: a failing tool's ToolError carries its code", async () => {
  const details: Record<string, unknown> = {
    coded: { code: "rate-limited" },
    agent: { failureCode: "invalid-plan" },
    both: { code: "first", failureCode: "second" },
    nonstring: { code: 5 },
  };
  const names = ["coded", "agent", "both", "nonstring", "plain"];
  const f = makeFixture(
    names.map((name) => objectTool(name)),
    (call) =>
      Promise.resolve({
        result: {
          content: [{ type: "text", text: `${call.name} failed` }],
          details: details[call.name],
        },
        isError: true,
      }),
  );
  try {
    const result = await f.run({
      code: `
        const codes = [];
        for (const name of ${JSON.stringify(names)}) {
          try { await tools[name]({}); } catch (e) { codes.push([e.name, e.code]); }
        }
        export default codes;`,
    });
    assert.deepEqual(returnValue(result), [
      ["ToolError", "rate-limited"],
      ["ToolError", "invalid-plan"],
      ["ToolError", "first"],
      ["ToolError", "tool-error"],
      ["ToolError", "tool-error"],
    ]);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool: the codes of the rejections the worker and the host build.
test("tool functions: the rejections of a call carry their codes", async () => {
  const typed = {
    ...objectTool("typed"),
    outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
  };
  const f = makeFixture([objectTool("echo"), typed], (call) =>
    call.name === "typed" ? ok("") : Promise.reject(new Error("host went away")),
  );
  try {
    const result = await f.run({
      code: `
        const codes = [];
        const seen = async (call) => {
          try { await call(); codes.push("resolved"); } catch (e) { codes.push(e.code); }
        };
        await seen(() => tools.echo([1]));
        await seen(() => tools.Script({}));
        await seen(() => tools.echo({}));
        await seen(() => tools.typed({}));
        export default codes;`,
    });
    assert.deepEqual(returnValue(result), [
      "invalid-args",
      "script-not-callable",
      "host-failed",
      "output-schema-mismatch",
    ]);
  } finally {
    f.cleanup();
  }
});

test("tool functions: args that are not a JSON-compatible object reject with no nested call", async () => {
  const f = makeFixture([objectTool("echo")], () => ok(""));
  try {
    const result = await f.run({
      code: `
        const messages = [];
        for (const args of [[1], null, "x", new Date(), { f: () => 1 }, { n: NaN }, undefined]) {
          try { await tools.echo(args); } catch (e) { messages.push(e.message); }
        }
        export default messages;`,
    });
    const expected = "tools.echo args must be a JSON-compatible object";
    assert.deepEqual(
      returnValue(result),
      Array.from({ length: 7 }, () => expected),
    );
    assert.equal(f.calls.length, 0);
  } finally {
    f.cleanup();
  }
});

// specs/config-file.md#disabled-tools
test("a disabled callable tool has no Script binding or declaration even when allowed", async () => {
  const f = makeFixture(
    [objectTool("write"), objectTool("Write")],
    () => ok("called"),
    ["*", "write"],
    new Set(["write"]),
  );
  try {
    const result = await f.run({
      code: `export default {
      keys: Object.keys(tools),
      type: typeof tools.write,
      declared: /\\bwrite\\b/.test(dent.toolTypes()),
      allowed: (await tools.Write({})).text,
    };`,
    });
    assert.deepEqual(returnValue(result), {
      keys: ["Write", "Script"],
      type: "undefined",
      declared: false,
      allowed: "called",
    });
    assert.deepEqual(
      f.calls.map(({ name }) => name),
      ["Write"],
    );
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#bound-tools: an own enumerable property, last, that rejects without a
// nested call, and no member of dent.toolTypes().
test("tool functions: tools.Script rejects with the bound-tools message and is no declaration", async () => {
  const f = makeFixture([objectTool("echo")], () => ok(""));
  try {
    const result = await f.run({
      code: `
        const error = await tools.Script({}).then(
          () => "resolved",
          (e) => ({ name: e.name, message: e.message, code: e.code, isError: e instanceof Error }),
        );
        export default {
          keys: Object.keys(tools),
          error,
          declared: dent.toolTypes().includes("Script"),
        };`,
    });
    assert.deepEqual(returnValue(result), {
      keys: ["echo", "Script"],
      error: {
        name: "Error",
        message: "tools.Script is not callable from a script; invoke the Script tool directly",
        code: "script-not-callable",
        isError: true,
      },
      declared: false,
    });
    assert.equal(f.calls.length, 0, "no nested call");
  } finally {
    f.cleanup();
  }
});

test("tool functions: a background run makes nested calls and names its tool log", async () => {
  const f = makeFixture([objectTool("echo")], () => ok("pong"));
  try {
    const started = await f.run({
      background: true,
      code: `console.log((await tools.echo({ q: "ping" })).text);`,
    });
    assert.equal(started.isError, undefined);
    const details = started.details as Record<string, unknown>;
    const taskId = String(details.taskId);
    const logPath = join(f.agentDir, `script-${taskId}.jsonl`);
    assert.equal(
      textOf(started),
      `Script started in background (taskId ${taskId}).\nTool calls, if the script makes any: ${logPath}`,
    );
    assert.equal(details.toolCalls, 0);
    const row = at(f.registry.list(), 0);
    const deadline = Date.now() + 10000;
    while (row.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(row.status, "completed");
    const block = `--- tool calls: 1; log: ${logPath}; read it with SessionSearch, session ${taskId} ---`;
    assert.match(String(row.result), /^pong\n/);
    assert.ok(String(row.result).includes(`ms ---\n${block}\n--- return metadata ---\n`));
    assert.ok(readFileSync(String(details.outputPath), "utf8").includes(`\n${block}\n`));
    assert.equal(f.calls.length, 1);
    assert.equal(logLines(logPath).length, 4);
  } finally {
    f.cleanup();
  }
});

test("tool log: the source and every nested call, readable by SessionSearch through the task ID", async () => {
  const f = makeFixture([objectTool("echo"), objectTool("fail")], (call) =>
    call.name === "fail"
      ? Promise.resolve({ result: { content: [{ type: "text", text: "boom" }] }, isError: true })
      : ok("pong", { details: { n: 1 } }),
  );
  try {
    const code = `await tools.echo({ q: "needle" });\ntry { await tools.fail({}); } catch {}\nexport default 1;`;
    const result = await f.run({ code });
    assert.equal(returnValue(result), 1);
    const details = result.details as Record<string, unknown>;
    const taskId = String(details.taskId);
    const logPath = join(f.agentDir, `script-${taskId}.jsonl`);
    assert.equal(details.toolCalls, 2);
    assert.equal(details.toolLogPath, logPath);
    assert.ok(
      textOf(result).includes(
        `ms ---\n--- tool calls: 2; log: ${logPath}; read it with SessionSearch, session ${taskId} ---\n--- return metadata ---\n`,
      ),
    );

    const [header, ...entries] = logLines(logPath);
    assert.equal(header?.type, "session");
    assert.equal(header?.id, taskId);
    assert.equal(typeof header?.cwd, "string");
    assert.ok(!Number.isNaN(Date.parse(String(header?.timestamp))));
    assert.deepEqual(
      entries.map((entry) => entry.message),
      [
        { role: "user", content: code },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { q: "needle" } }],
        },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "echo",
          content: [{ type: "text", text: "pong" }],
          details: { n: 1 },
          isError: false,
        },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-2", name: "fail", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "call-2",
          toolName: "fail",
          content: [{ type: "text", text: "boom" }],
          isError: true,
        },
      ],
    );
    entries.forEach((entry, index) => {
      assert.equal(entry.type, "message");
      assert.equal(entry.parentId, index === 0 ? null : at(entries, index - 1).id);
      assert.match(String(entry.timestamp), /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    });

    // The log is a member of the invoking session's tree, named by the task ID.
    const made = searchFixture("script-tool-log-");
    const h = harness({ db: made.db, clock: testClock(Date.now()) });
    const host = { sessionFile: undefined, agentDirectory: f.agentDir, main: true };
    const found = await h.call(host, { action: "find", session: taskId, query: "needle" });
    assert.equal(found.isError, false, found.text);
    const addresses = hitAddresses(found);
    assert.ok(addresses.length >= 2, found.text);
    for (const address of addresses) assert.ok(address.startsWith(`script-${taskId}:`), address);
    const results = await h.call(host, {
      action: "find",
      session: taskId,
      kinds: ["tool_result"],
      isError: true,
    });
    assert.equal(hitAddresses(results).length, 1, results.text);
    assert.ok(results.text.includes("boom"), results.text);
  } finally {
    cleanupRoots();
    f.cleanup();
  }
});

test("tool log: a run with no nested call creates none", async () => {
  const f = makeFixture([objectTool("echo")], () => ok(""));
  try {
    const result = await f.run({ code: "export default 1;" });
    const details = result.details as Record<string, unknown>;
    assert.equal(details.toolCalls, 0);
    assert.equal("toolLogPath" in details, false);
    assert.equal(textOf(result).includes("--- tool calls"), false);
    assert.equal(existsSync(join(f.agentDir, `script-${String(details.taskId)}.jsonl`)), false);
  } finally {
    f.cleanup();
  }
});

test("tool log: a failure to create it is reported once on stderr and fails nothing", async () => {
  const f = makeFixture([objectTool("echo")], () => ok("pong"));
  try {
    // The agent directory is a file: the log cannot be created.
    writeFileSync(f.agentDir, "");
    const result = await f.run({
      code: `const a = await tools.echo({}); const b = await tools.echo({}); export default a.text + b.text;`,
    });
    assert.equal(returnValue(result), "pongpong");
    const details = result.details as Record<string, unknown>;
    assert.equal(details.toolCalls, 2);
    assert.equal("toolLogPath" in details, false);
    assert.match(stderrOf(result), /^pi-dent: tool log write failed: [^\n]+\n$/);
    assert.ok(textOf(result).includes("\n--- tool calls: 2; log: "));
  } finally {
    f.cleanup();
  }
});

test("tool functions: structured content is checked against the output schema", async () => {
  const outputSchema = {
    type: "object",
    properties: { hits: { type: "array", items: { type: "string" } } },
    required: ["hits"],
  };
  const f = makeFixture(
    [
      objectTool("good", { outputSchema }),
      objectTool("bad", { outputSchema }),
      objectTool("none", { outputSchema }),
    ],
    (call) =>
      ok("t", {
        ...(call.name === "good" ? { structuredContent: { hits: ["a"] } } : {}),
        ...(call.name === "bad" ? { structuredContent: { hits: [1] } } : {}),
      }),
  );
  try {
    const result = await f.run({
      code: `
        const out = [(await tools.good({})).structured];
        for (const name of ["bad", "none"]) {
          try { await tools[name]({}); } catch (e) { out.push(e.message); }
        }
        export default out;`,
    });
    assert.deepEqual(returnValue(result), [
      { hits: ["a"] },
      "tool bad returned structured content that does not match its output schema",
      "tool none returned structured content that does not match its output schema",
    ]);
  } finally {
    f.cleanup();
  }
});

test("tool functions: settlement aborts a nested call still running and drops it", async () => {
  const f = makeFixture([objectTool("slow")], () => new Promise<Outcome>(() => {}));
  try {
    const timedOut = await f.run({
      timeout: 1500,
      code: `await tools.slow({}); console.log("late");`,
    });
    assert.equal((timedOut.details as { exitReason: unknown }).exitReason, "timeout");
    assert.equal(at(f.calls, 0).signal?.aborted, true);

    const ended = await f.run({ code: `void tools.slow({}); export default "done";` });
    assert.equal(returnValue(ended), "done");
    assert.equal(at(f.calls, 1).signal?.aborted, true);

    // Each run logs the call it left running as aborted at settlement.
    for (const result of [timedOut, ended]) {
      const details = result.details as Record<string, unknown>;
      const last = logLines(String(details.toolLogPath)).at(-1);
      assert.deepEqual(last?.message, {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "slow",
        content: [{ type: "text", text: "aborted: the script run settled" }],
        isError: true,
      });
    }
  } finally {
    f.cleanup();
  }
});

test("tool functions: a script awaiting a never-settling promise still ends unexpectedly", async () => {
  const f = makeFixture([objectTool("echo")], () => ok(""));
  try {
    // The port is referenced only while a nested call is pending.
    const result = await f.run({ code: `await tools.echo({}); await new Promise(() => {});` });
    assert.match(stderrOf(result), /script worker exited unexpectedly/);
  } finally {
    f.cleanup();
  }
});

test("tool functions: a host rejection is logged as an error and rejects the call", async () => {
  const f = makeFixture([objectTool("boom")], () => Promise.reject(new Error("host exploded")));
  try {
    const result = await f.run({
      code: `
        let out;
        try { await tools.boom({ q: "x" }); } catch (e) { out = [e.name, e.message]; }
        export default out;`,
    });
    assert.deepEqual(returnValue(result), ["Error", "host exploded"]);
    const details = result.details as Record<string, unknown>;
    const last = logLines(String(details.toolLogPath)).at(-1);
    assert.deepEqual(last?.message, {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "boom",
      content: [{ type: "text", text: "host exploded" }],
      isError: true,
    });
  } finally {
    f.cleanup();
  }
});

test("tool functions: non-serializable details become undefined", async () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  const f = makeFixture([objectTool("cyc")], () => ok("ok", { details: cyclic }));
  try {
    const result = await f.run({
      code: `const r = await tools.cyc({}); export default r.details === undefined;`,
    });
    assert.equal(returnValue(result), true);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool: `structured` is the JSON projection, validated in that form.
test("tool functions: structured is the JSON projection and is validated in that form", async () => {
  const f = makeFixture(
    [
      objectTool("weird", {
        outputSchema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
      }),
      objectTool("dated", { outputSchema: { type: "string" } }),
      objectTool("nan"),
    ],
    (call) =>
      ok("t", {
        structuredContent:
          call.name === "weird"
            ? { a: 1, fn: () => {}, gone: undefined }
            : call.name === "dated"
              ? new Date(Date.UTC(2026, 0, 2))
              : [Number.NaN, Infinity],
      }),
  );
  try {
    const result = await f.run({
      code: `export default [
        (await tools.weird({})).structured,
        (await tools.dated({})).structured,
        (await tools.nan({})).structured,
      ];`,
    });
    assert.deepEqual(returnValue(result), [{ a: 1 }, "2026-01-02T00:00:00.000Z", [null, null]]);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool, step 3
test("tool functions: structured content with no JSON form rejects with structured-not-json", async () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  const f = makeFixture(
    [
      objectTool("cyc"),
      objectTool("big", { outputSchema: { type: "null" } }),
      objectTool("fn"),
      objectTool("odd"),
    ],
    (call) =>
      ok("t", {
        ...(call.name === "cyc" ? { structuredContent: cyclic } : {}),
        ...(call.name === "big" ? { structuredContent: 10n } : {}),
        ...(call.name === "fn" ? { structured: () => 1 } : {}),
        ...(call.name === "odd"
          ? {
              structuredContent: {
                toJSON(): never {
                  throw Object.create(null);
                },
              },
            }
          : {}),
      }),
  );
  try {
    const result = await f.run({
      code: `
        const out = {};
        for (const name of ["cyc", "big", "fn", "odd"]) {
          try { await tools[name]({}); out[name] = "resolved"; }
          catch (e) { out[name] = [e.name, e.code, e.message]; }
        }
        export default out;`,
    });
    const out = returnValue(result) as Record<string, [string, string, string]>;
    for (const name of ["cyc", "big", "fn", "odd"]) {
      const [errorName, code, message] = out[name] ?? ["", "", ""];
      assert.equal(errorName, "ToolError", name);
      assert.equal(code, "structured-not-json", name);
      assert.ok(
        message.startsWith(`tool ${name} returned structured content that is not JSON: `),
        message,
      );
    }
    assert.match(at(Object.values(out), 0)[2], /circular/i);
    assert.match(at(Object.values(out), 1)[2], /BigInt/);
    assert.match(at(Object.values(out), 2)[2], /: got function$/);
    assert.match(at(Object.values(out), 3)[2], /: unprintable error$/);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool: only own properties are read, structured only as fallback.
test("tool functions: the structured source is an own property, read lazily", async () => {
  const inherited = Object.assign(
    Object.create({ structuredContent: { from: "prototype" }, structured: { from: "proto" } }),
    { content: [{ type: "text", text: "t" }] },
  ) as Outcome["result"];
  const lazy = {
    content: [{ type: "text", text: "t" }],
    structuredContent: { from: "structuredContent" },
    get structured(): never {
      throw new Error("structured was read");
    },
  };
  const f = makeFixture([objectTool("inh"), objectTool("lazy")], (call) =>
    Promise.resolve({ result: call.name === "inh" ? inherited : lazy, isError: false }),
  );
  try {
    // Why: a polluted Object.prototype must not supply the fallback either.
    Object.defineProperty(Object.prototype, "structured", {
      value: "inherited",
      configurable: true,
      writable: true,
    });
    let result;
    try {
      result = await f.run({
        code: `export default [(await tools.inh({})).structured, (await tools.lazy({})).structured];`,
      });
    } finally {
      Reflect.deleteProperty(Object.prototype, "structured");
    }
    assert.deepEqual(returnValue(result), [null, { from: "structuredContent" }]);
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#calling-tool
test("tool functions: structured is forwarded for a tool without an output schema", async () => {
  const f = makeFixture(
    [objectTool("content"), objectTool("fallback"), objectTool("neither"), objectTool("both")],
    (call) =>
      ok("t", {
        ...(call.name === "content" ? { structuredContent: { from: "structuredContent" } } : {}),
        ...(call.name === "fallback" ? { structured: { from: "structured" } } : {}),
        ...(call.name === "both"
          ? { structuredContent: { from: "structuredContent" }, structured: { from: "structured" } }
          : {}),
      }),
  );
  try {
    const result = await f.run({
      code: `
        const out = {};
        for (const name of ["content", "fallback", "neither", "both"]) {
          out[name] = (await tools[name]({})).structured;
        }
        export default out;`,
    });
    assert.deepEqual(returnValue(result), {
      content: { from: "structuredContent" },
      fallback: { from: "structured" },
      neither: null,
      both: { from: "structuredContent" },
    });
  } finally {
    f.cleanup();
  }
});

// specs/script-tool.md#execution-model
test("dent.apiVersion is the read-only number 1", async () => {
  const f = makeFixture([], () => ok(""));
  try {
    const result = await f.run({
      code: `
        const descriptor = Object.getOwnPropertyDescriptor(dent, "apiVersion");
        let threw = false;
        try { (() => { "use strict"; dent.apiVersion = 2; })(); } catch { threw = true; }
        export default {
          value: dent.apiVersion,
          writable: descriptor.writable,
          configurable: descriptor.configurable,
          frozen: Object.isFrozen(dent),
          threw,
          after: dent.apiVersion,
        };`,
    });
    assert.deepEqual(returnValue(result), {
      value: 1,
      writable: false,
      configurable: false,
      frozen: true,
      threw: true,
      after: 1,
    });
  } finally {
    f.cleanup();
  }
});

test("tool log: concurrent nested calls interleave in start and settlement order", async () => {
  const pending = new Map<string, (outcome: Outcome) => void>();
  const f = makeFixture(
    [objectTool("slow"), objectTool("fast")],
    (call) =>
      new Promise<Outcome>((resolve) => {
        pending.set(call.name, resolve);
        if (pending.size === 2) {
          queueMicrotask(() => {
            pending.get("fast")?.({
              result: { content: [{ type: "text", text: "f" }] },
              isError: false,
            });
            queueMicrotask(() => {
              pending.get("slow")?.({
                result: { content: [{ type: "text", text: "s" }] },
                isError: false,
              });
            });
          });
        }
      }),
  );
  try {
    const result = await f.run({
      code: `const [s, f] = await Promise.all([tools.slow({}), tools.fast({})]); export default [s.text, f.text];`,
    });
    assert.deepEqual(returnValue(result), ["s", "f"]);
    const details = result.details as Record<string, unknown>;
    const [, ...entries] = logLines(String(details.toolLogPath));
    assert.deepEqual(
      entries.slice(1).map((entry) => {
        const msg = entry.message as Record<string, unknown>;
        if (msg.role === "assistant") {
          const part = (msg.content as Record<string, unknown>[])[0];
          return `start:${String(part?.id)}:${String(part?.name)}`;
        }
        return `settle:${String(msg.toolCallId)}:${String(msg.toolName)}`;
      }),
      ["start:call-1:slow", "start:call-2:fast", "settle:call-2:fast", "settle:call-1:slow"],
    );
  } finally {
    f.cleanup();
  }
});

test("tool functions: the Script tool reaches every tool", () => {
  const tool = makeScriptTool({
    catalog: livePluginCatalog(),
    registry: () => new TaskRegistry(() => undefined),
    hostProvider: () => undefined,
    cohortFor: (id) => id,
    agentDir: () => tmpdir(),
  });
  assert.equal(tool.reachesTools?.({}), "all");
});
