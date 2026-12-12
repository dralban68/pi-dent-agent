import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { EXTENSION_TASK_CHANNEL } from "../../lib/extension/channel.ts";
import { must } from "../support/must.ts";
import { isolateTaskLedger } from "../support/task-ledger-env.ts";
import { settled, type Controller } from "./support.ts";

/**
 * The index.ts wiring of the extension task API: the subscription at load
 * (specs/extension-task-api.md#buses), the main session's registry from session_start
 * (specs/task-registry.md#ownership), and the session_shutdown wait
 * (specs/extension-task-api.md#session-end). index.ts is loaded through jiti.
 */

const entryDir = fileURLToPath(new URL(".", import.meta.url));
const jiti = createJiti(import.meta.url);
const factory = (
  await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> | void }>(
    join(entryDir, "..", "..", "index.ts"),
  )
).default;

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface Stub {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>;
  emit(request: Record<string, unknown>): Record<string, unknown> | undefined;
}

function makeStub(): Stub {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const events = createEventBus();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) =>
      tools.set(tool.name, tool),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerShortcut: () => {},
    getActiveTools: () => ["Task"],
    setActiveTools: () => {},
    getAllTools: () => [],
    getThinkingLevel: () => "off",
    sendMessage: () => {},
    sendUserMessage: async () => {},
    appendEntry: () => {},
    events,
  } as unknown as ExtensionAPI;
  const emit = (request: Record<string, unknown>) => {
    events.emit(EXTENSION_TASK_CHANNEL, request);
    return request.result as Record<string, unknown> | undefined;
  };
  return { pi, handlers, tools, emit };
}

function sandbox(): { project: string; restore: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-extension-task-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  writeFileSync(
    join(project, ".pi", "pi-dent", "pi-dent.conf"),
    JSON.stringify({ footer: { enabled: false } }),
  );
  const previous = {
    home: process.env.HOME,
    tmpdir: process.env.TMPDIR,
    fleet: process.env.PI_DENT_FLEET_DB,
    cwd: process.cwd(),
  };
  process.env.HOME = home;
  const restoreLedger = isolateTaskLedger(root);
  process.env.TMPDIR = root;
  process.env.PI_DENT_FLEET_DB = join(root, "fleet.sqlite");
  process.chdir(project);
  return {
    project,
    restore: () => {
      process.chdir(previous.cwd);
      restoreLedger();
      for (const [name, value] of [
        ["HOME", previous.home],
        ["TMPDIR", previous.tmpdir],
        ["PI_DENT_FLEET_DB", previous.fleet],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const SESSION_ID = "extension-task-wired";
const modelRegistry = {
  getAll: () => [],
  getAvailable: () => [],
  isUsingOAuth: () => false,
  getRegisteredProviderIds: () => [],
};

function makeCtx(project: string): ExtensionContext {
  return {
    cwd: project,
    mode: "tui",
    hasUI: true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      setFooter: () => {},
      theme: { fg: (_color: string, text: string) => text },
      custom: async () => {},
    },
    sessionManager: {
      getSessionId: () => SESSION_ID,
      getEntries: () => [],
      getHeader: () => ({ type: "session", id: SESSION_ID, timestamp: "2026-03-01T10:00:00.000Z" }),
      getSessionFile: () => join(project, "session.jsonl"),
      getSessionDir: () => project,
      getBranch: () => [],
      getLeafId: () => null,
      getSessionName: () => undefined,
    },
    model: undefined,
    modelRegistry,
    isIdle: () => true,
    abort: () => {},
    compact: () => {},
    getContextUsage: () => undefined,
    isProjectTrusted: () => false,
  } as unknown as ExtensionContext;
}

/** Resolves once `check` holds, letting pending callbacks run; fails after 1000 turns. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let turn = 0; !check(); turn++) {
    if (turn > 1000) throw new Error(`never reached ${what}`);
    await settled();
  }
}

async function fire(stub: Stub, event: string, payload: unknown, ctx: unknown): Promise<void> {
  for (const handler of stub.handlers.get(event) ?? []) await handler(payload, ctx);
}

// specs/extension-task-api.md#buses, specs/extension-task-api.md#register, and specs/extension-task-api.md#session-end
test("pi-dent answers on its bus from load, registers once the session started, and its shutdown waits for every job", async (t) => {
  const box = sandbox();
  const stub = makeStub();
  const ctx = makeCtx(box.project);
  let shutDown = false;
  try {
    await factory(stub.pi);
    assert.deepEqual(stub.emit({ action: "probe" }), { ok: true, api: 1 });
    const controllers: Controller[] = [];
    // Never stops: only the stop grace takes the job out of the job table.
    const run = (controller: unknown) => {
      controllers.push(controller as Controller);
      return new Promise(() => {});
    };
    const register = { action: "register", extension: "web-fetch", label: "reformat", run };
    assert.deepEqual(stub.emit({ ...register }), {
      ok: false,
      error: "task registry is not live: the session has not started",
    });

    await fire(stub, "session_start", { reason: "startup" }, ctx);
    const registered = must(stub.emit({ ...register }));
    assert.equal(registered.ok, true);
    await settled();
    assert.equal(controllers[0]?.modelRegistry, modelRegistry);
    const task = async (params: Record<string, unknown>) =>
      (await must(stub.tools.get("Task")).execute("tc", params, undefined, undefined, ctx)) as {
        content: Array<{ text: string }>;
        details: { status?: string; tasks?: Array<{ taskId: string; status: string }> };
      };
    const list = await task({ action: "list" });
    assert.deepEqual(
      list.details.tasks?.map((row) => [row.taskId, row.status]),
      [[registered.taskId, "running"]],
    );

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const shutdown = fire(stub, "session_shutdown", { reason: "quit" }, ctx);
    shutDown = true;
    const signal = must(controllers[0]).signal;
    await until(() => signal.aborted, "the job's cancel");
    assert.equal((signal.reason as Error).message, "its task registry ended");
    // The job never stops: the handlers return only once its stop grace took it out of the table.
    t.mock.timers.tick(1000);
    await shutdown;
    const read = await task({ action: "read", taskId: registered.taskId });
    assert.equal(read.details.status, "cancelled");
    assert.equal(
      read.content[0]?.text,
      "Extension task did not stop within 1000 ms of cancellation: its task registry ended",
    );
    assert.deepEqual(stub.emit({ ...register }), {
      ok: false,
      error: "task registry is not live: the session has ended",
    });
  } finally {
    if (!shutDown) await fire(stub, "session_shutdown", { reason: "quit" }, ctx);
    box.restore();
  }
});

// specs/extension-task-api.md#register: a tool call ID of an earlier main session names no tool
// execution of the current one.
test("a tool call of the previous main session draws the warning after a new session_start", async () => {
  const box = sandbox();
  const stub = makeStub();
  const ctx = makeCtx(box.project);
  let open = false;
  try {
    await factory(stub.pi);
    const register = {
      action: "register",
      extension: "web-fetch",
      label: "reformat",
      toolCallId: "call-1",
      run: async () => ({ status: "completed", result: "ok" }),
    };
    await fire(stub, "session_start", { reason: "startup" }, ctx);
    open = true;
    await fire(stub, "tool_execution_start", { toolCallId: "call-1", toolName: "Read" }, ctx);
    const known = must(stub.emit({ ...register }));
    assert.equal(known.ok, true);
    assert.equal(known.warning, undefined);
    await settled();

    await fire(stub, "session_shutdown", { reason: "new" }, ctx);
    await fire(stub, "session_start", { reason: "new" }, ctx);
    const stale = must(stub.emit({ ...register }));
    assert.equal(stale.ok, true);
    assert.equal(stale.warning, "toolCallId names no tool execution of the session");
    await settled();
  } finally {
    if (open) await fire(stub, "session_shutdown", { reason: "quit" }, ctx);
    box.restore();
  }
});
