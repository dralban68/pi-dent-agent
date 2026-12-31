import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import { isolateTaskLedger } from "../support/task-ledger-env.ts";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { DatabaseSync } from "node:sqlite";
import {
  createExtensionRuntime,
  type ExtensionAPI,
  type ExtensionContext,
  ExtensionRunner,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { effectiveToolCap, type ToolResult } from "../../lib/engine.ts";
import { sessionNotes } from "../../lib/agent/session-notes.ts";
import { makeSearchTool, searchRuntime } from "../../lib/search-tool.ts";
import { openSessionIndex } from "../../lib/session-index.ts";
import { must } from "../support/must.ts";

/**
 * The wiring of specs/search-tool.md#registration and specs/agent-tool.md#tools, specs/agent-tool.md#child-session, and specs/agent-tool.md#retention-sweep: `SessionSearch` is registered for the main session, a child session
 * binds it when the tool cap includes it and carries its session-notes line, and
 * the index prune runs after the retention sweep. index.ts is loaded through
 * jiti, as in test/schedule-tool/wiring.test.ts.
 */

const entryDir = fileURLToPath(new URL(".", import.meta.url));
const jiti = createJiti(import.meta.url);
const factory = (
  await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> | void }>(
    join(entryDir, "..", "..", "index.ts"),
  )
).default;

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface StubPi {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  tools: {
    name: string;
    label?: string;
    parameters?: unknown;
    execute?: (id: string, params: unknown, ...rest: undefined[]) => Promise<ToolResult>;
  }[];
}

function makeStubPi(): StubPi {
  const handlers = new Map<string, Handler[]>();
  const stub: StubPi = { pi: undefined as unknown as ExtensionAPI, handlers, tools: [] };
  stub.pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: { name: string }) => stub.tools.push(tool),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerShortcut: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: async () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  return stub;
}

interface Sandbox {
  project: string;
  home: string;
  restore: () => void;
}

/** A throwaway project, home, and temporary directory. */
function makeSandbox(prefix = "pi-dent-search-wiring-"): Sandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const previous = {
    home: process.env.HOME,
    tmpdir: process.env.TMPDIR,
    db: process.env.PI_DENT_SEARCH_DB,
    cwd: process.cwd(),
  };
  process.env.HOME = home;
  const restoreLedger = isolateTaskLedger(home);
  process.env.TMPDIR = join(root, "tmp");
  delete process.env.PI_DENT_SEARCH_DB;
  process.chdir(project);
  return {
    project,
    home,
    restore: () => {
      process.chdir(previous.cwd);
      restoreLedger();
      for (const [name, value] of [
        ["HOME", previous.home],
        ["TMPDIR", previous.tmpdir],
        ["PI_DENT_SEARCH_DB", previous.db],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The live session context of a main session. */
function makeCtx(project: string, sessionFile: string): ExtensionContext {
  return {
    cwd: project,
    mode: "tui",
    hasUI: true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      custom: async () => {},
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => "search-main-session",
      getEntries: () => [],
      getHeader: () => null,
      getSessionFile: () => sessionFile,
      getSessionDir: () => project,
      getBranch: () => [],
    },
    model: undefined,
    thinkingLevel: undefined,
    modelRegistry: { getAll: () => [], getAvailable: () => [] },
    isIdle: () => true,
    abort: () => {},
    compact: () => {},
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
}

test("SessionSearch is registered for the main session with its label and parameter schema", async () => {
  const sandbox = makeSandbox();
  try {
    const stub = makeStubPi();
    await factory(stub.pi);
    const tools = stub.tools.filter((tool) => tool.name === "SessionSearch");
    assert.equal(tools.length, 1);
    assert.equal(
      stub.tools.some((tool) => tool.name === "Search"),
      false,
    );
    const tool = must(tools[0]);
    assert.equal(tool.label, "SessionSearch");
    const schema = tool.parameters;
    assert.equal(typeof schema, "object");
    assert.equal((schema as { type?: string }).type, "object");
    assert.equal((schema as { additionalProperties?: boolean }).additionalProperties, false);
    assert.deepEqual((schema as { required?: string[] }).required, ["action"]);
    const properties = (schema as { properties?: Record<string, unknown> }).properties ?? {};
    assert.equal("action" in properties, true);
    for (const field of [
      "query",
      "regex",
      "caseSensitive",
      "kinds",
      "tool",
      "isError",
      "since",
      "until",
      "session",
      "scope",
      "branches",
      "order",
      "after",
      "limit",
      "address",
      "offset",
      "context",
      "fullOutput",
    ]) {
      assert.equal(field in properties, true, field);
    }
  } finally {
    sandbox.restore();
  }
});

// specs/search-tool.md#summary-line
test("a main session's compaction summary ends with the search line only while SessionSearch is active", async () => {
  const sandbox = makeSandbox();
  try {
    const stub = makeStubPi();
    let active = ["read", "SessionSearch"];
    stub.pi.getActiveTools = () => active;
    await factory(stub.pi);
    const user = { role: "user", content: "next", timestamp: 2 };
    const summary = { role: "compactionSummary", summary: "S", tokensBefore: 9, timestamp: 1 };
    const runner = new ExtensionRunner(
      [{ path: "pi-dent", handlers: stub.handlers }] as never,
      createExtensionRuntime(),
      sandbox.project,
      SessionManager.inMemory(),
      {} as never,
    );
    const errors: unknown[] = [];
    runner.onError((error) => errors.push(error));
    const request = async (messages: unknown[]): Promise<unknown> =>
      runner.emitContext(messages as never);
    const line =
      "Earlier messages and tool results are hidden, not lost. Before you say a detail is unknown, guess it, or redo work, look it up with `SessionSearch` `find`, then `get`.";
    const ended = { ...summary, summary: `S\n\n${line}` };
    assert.deepEqual(await request([summary, user]), [ended, user]);
    assert.equal(summary.summary, "S", "the session's own message is untouched");
    assert.deepEqual(await request([ended, user]), [ended, user], "the line is not repeated");
    const prompt = { role: "system", content: "prompt", timestamp: 0 };
    const update = { role: "system", content: "update", timestamp: 3 };
    assert.deepEqual(
      await request([prompt, summary, user, update]),
      [prompt, ended, user, update],
      "system messages keep their place",
    );
    assert.deepEqual(await request([user]), [user]);
    active = ["read"];
    assert.deepEqual(await request([summary, user]), [summary, user]);
    assert.deepEqual(errors, []);
  } finally {
    sandbox.restore();
  }
});

test("a child session binds SessionSearch when the tool cap includes it, and carries its notes line", () => {
  const tool = makeSearchTool({
    runtime: searchRuntime({ zone: "UTC" }),
    host: () => ({ sessionFile: undefined, agentDirectory: "/tmp/pi-dent-test", main: false }),
  });
  assert.equal(tool.name, "SessionSearch");
  // The effective tool cap is the cap filtered to the tools the child binds in process.
  assert.deepEqual(effectiveToolCap(["SessionSearch", "Bash", "Schedule", "read"], [tool], []), [
    "SessionSearch",
    "read",
  ]);
  // A child whose cap omits SessionSearch does not bind it.
  assert.deepEqual(effectiveToolCap(["Bash"], [tool], []), []);
  // The line is for a child that can both search and dispatch (specs/agent-tool.md#child-session).
  const line =
    "- Everything an agent you dispatched ran, printed, or said is in its transcript, not only its final message: `SessionSearch` `find` with `session` set to its task ID, or to its session file path for a resumed agent, then `get` the hit by its address. A bare `find` searches this session; use it before redoing work and after a summary replaced earlier turns. Never read session files through `Bash`.";
  const notes = sessionNotes("/tmp/pi-dent-test", ["SessionSearch", "Agent"]);
  assert.equal(notes.includes(line), true, notes);
  // Without Agent nothing it could search for exists; without SessionSearch it cannot look back.
  assert.equal(
    sessionNotes("/tmp/pi-dent-test", ["SessionSearch"]).includes("`SessionSearch` `find`"),
    false,
  );
  assert.equal(
    sessionNotes("/tmp/pi-dent-test", ["Agent"]).includes("`SessionSearch` `find`"),
    false,
  );
  assert.equal(sessionNotes("/tmp/pi-dent-test", ["read"]).includes("`SessionSearch`"), false);
});

test("the index prune runs after the retention sweep", async () => {
  const sandbox = makeSandbox("pi-dent-search-prune-");
  const db = join(sandbox.project, "search-v3.sqlite");
  const sessionFile = join(sandbox.project, "gone.jsonl");
  try {
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "gone-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: sandbox.project })}\n`,
    );
    const opened = openSessionIndex({ path: db });
    if (!opened.ok) throw new Error(opened.reason);
    assert.equal((await opened.index.catchUp(sessionFile)).status, "complete");
    opened.index.close();
    // The session file is gone: only a prune removes its rows.
    rmSync(sessionFile);
    process.env.PI_DENT_SEARCH_DB = db;
    const stub = makeStubPi();
    const ctx = makeCtx(sandbox.project, join(sandbox.project, "main.jsonl"));
    await factory(stub.pi);
    for (const handler of stub.handlers.get("session_start") ?? []) {
      await handler({ reason: "startup" }, ctx);
    }
    // The prune is asynchronous and starts no timer of its own: poll for it.
    const deadline = Date.now() + 5000;
    for (;;) {
      const handle = new DatabaseSync(db);
      const row = handle.prepare("SELECT count(*) AS n FROM files").get();
      handle.close();
      const rows =
        typeof row === "object" && row !== null && "n" in row && typeof row.n === "number"
          ? row.n
          : -1;
      if (rows === 0) break;
      if (Date.now() > deadline) throw new Error(`the prune left ${rows} files rows`);
      await new Promise((done) => setTimeout(done, 5));
    }
    // The prune deletes no file.
    assert.equal(existsSync(db), true);
  } finally {
    sandbox.restore();
  }
});

// specs/search-tool.md#full-output
test("the main session's Bash and Task texts name SessionSearch, which returns the output", async () => {
  const sandbox = makeSandbox();
  try {
    const stub = makeStubPi();
    stub.pi.getActiveTools = () => ["Bash", "Task", "SessionSearch"];
    await factory(stub.pi);
    const ctx = makeCtx(sandbox.project, join(sandbox.project, "main.jsonl"));
    for (const handler of stub.handlers.get("session_start") ?? []) {
      await handler({ reason: "startup" }, ctx);
    }
    const run = async (name: string, params: Record<string, unknown>): Promise<ToolResult> => {
      const tool = must(stub.tools.find((one) => one.name === name));
      return must(tool.execute)("c1", params, undefined, undefined, ctx as never);
    };
    const textOf = (result: ToolResult): string =>
      result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    const cut = await run("Bash", { command: "seq 1 300" });
    const address = String(cut.details.taskId);
    const hint = `use SessionSearch with action: "get", address: "${address}", fullOutput: true`;
    assert.equal(textOf(cut).includes(`, or ${hint}.]`), true, textOf(cut));
    const full = await run("SessionSearch", { action: "get", address, fullOutput: true });
    assert.match(textOf(full), /· 300 lines ·/);
    const started = await run("Bash", { command: "echo hi", background: true });
    const taskId = String(started.details.taskId);
    const waited = await run("Task", { action: "wait", taskId });
    assert.equal(
      textOf(waited).endsWith(`(or ${hint.replace(address, taskId)})`),
      true,
      textOf(waited),
    );
  } finally {
    sandbox.restore();
  }
});
