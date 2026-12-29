import "../support/no-pi-dent-dir.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../../index.ts";
import { isolateTaskLedger } from "../support/task-ledger-env.ts";

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface Notification {
  message: string;
  level: string | undefined;
}

function makeProject(): { project: string; fleetDb: string; restore: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-session-shutdown-handler-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const fleetDb = join(root, "fleet.sqlite");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const prevHome = process.env.HOME;
  const prevTmpdir = process.env.TMPDIR;
  const prevDb = process.env.PI_DENT_FLEET_DB;
  const prevCwd = process.cwd();
  process.env.HOME = home;
  process.env.TMPDIR = join(root, "tmp");
  process.env.PI_DENT_FLEET_DB = fleetDb;
  process.chdir(project);
  const restoreLedger = isolateTaskLedger(home);
  return {
    project,
    fleetDb,
    restore: () => {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevDb === undefined) delete process.env.PI_DENT_FLEET_DB;
      else process.env.PI_DENT_FLEET_DB = prevDb;
      restoreLedger();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]> } {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerShortcut: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [],
    getSettings: () => ({}),
    sendMessage: () => {},
    sendUserMessage: async () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function makeCtx(
  project: string,
  notifications: Notification[],
  opts: { sessionId?: string | undefined; sessionFileThrows?: boolean; footerThrows?: boolean },
): ExtensionContext {
  const sessionFile = join(project, "session.jsonl");
  return {
    cwd: project,
    mode: opts.footerThrows ? "tui" : "print",
    hasUI: opts.footerThrows === true,
    ui: {
      notify: (message: string, level: string | undefined) =>
        notifications.push({ message, level }),
      setWidget: () => {},
      setStatus: () => {},
      setFooter: (footer: unknown) => {
        if (footer === undefined) throw new Error("footer gone");
      },
      custom: () => {},
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => opts.sessionId,
      getEntries: () => [],
      getHeader: () => null,
      getSessionFile: opts.sessionFileThrows
        ? () => {
            throw new Error("session file gone");
          }
        : () => sessionFile,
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

async function fire(
  handlers: Map<string, Handler[]>,
  event: string,
  payload: unknown,
  ctx: ExtensionContext,
): Promise<void> {
  const list = handlers.get(event) ?? [];
  assert.ok(list.length > 0, `a ${event} handler is registered`);
  for (const handler of list) await handler(payload, ctx);
}

function readFleet<T>(dbPath: string, body: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return body(db);
  } finally {
    db.close();
  }
}

function queuePendingMessage(dbPath: string, sessionId: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO fleet_messages
         (sender_session_id, target_session_id, boot_id, kind, subject, body,
          deliver, abort, correlation_id, status, rejection_reason,
          created_at, delivered_at, deliver_text)
       VALUES ('peer-session', ?, 'peer-boot', 'send', NULL, 'ping',
          'followUp', 0, NULL, 'pending', NULL,
          ?, NULL, NULL)`,
    ).run(sessionId, Date.now());
  } finally {
    db.close();
  }
}

function shutdownReports(notifications: Notification[]): Notification[] {
  return notifications.filter((call) => call.message.startsWith("pi-dent: session shutdown: "));
}

// Why: no async shutdown step can reject here: "disposing plugin MCP servers" never rejects, its
// disposer reporting each unregister error as a diagnostic (specs/plugin.md#mcp-servers), and
// "disposing the plugin UI tool proxy" disposes only a proxy a plugin UI call created
// (specs/plugin-ui.md#lifecycle), which needs on-disk plugin scaffolding, not a host fake.
test("a failing step is reported once in the table's words and the steps after it still run", async () => {
  // specs/package.md#session-shutdown
  const { project, fleetDb, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const startCtx = makeCtx(project, notifications, { sessionId: "shutdown-session" });
    await fire(handlers, "session_start", { reason: "startup" }, startCtx);
    assert.equal(
      readFleet(
        fleetDb,
        (db) =>
          db
            .prepare("SELECT COUNT(*) AS n FROM fleet_sessions WHERE session_id = ?")
            .get("shutdown-session")?.n,
      ),
      1,
      "the session is a fleet endpoint after session_start",
    );
    queuePendingMessage(fleetDb, "shutdown-session");

    const endCtx = makeCtx(project, notifications, {
      sessionId: "shutdown-session",
      sessionFileThrows: true,
    });
    await fire(handlers, "session_shutdown", { reason: "quit" }, endCtx);

    assert.deepEqual(shutdownReports(notifications), [
      {
        message:
          "pi-dent: session shutdown: closing the session's agent directory failed: session file gone",
        level: "warning",
      },
    ]);
    // specs/session-store.md#membership-lifecycle: a session that ends has its record deleted at
    // once, by the boot window that owns it — the step after the failed one ran.
    assert.equal(
      readFleet(
        fleetDb,
        (db) =>
          db
            .prepare("SELECT COUNT(*) AS n FROM fleet_sessions WHERE session_id = ?")
            .get("shutdown-session")?.n,
      ),
      0,
      "the failed step did not skip unregistering the fleet endpoint",
    );
    // specs/fleet-tool.md#status: the deleted record's pending message ends `rejected`, with the
    // reason set.
    assert.deepEqual(
      {
        ...readFleet(fleetDb, (db) =>
          db
            .prepare(
              "SELECT status, rejection_reason FROM fleet_messages WHERE target_session_id = ?",
            )
            .get("shutdown-session"),
        ),
      },
      { status: "rejected", rejection_reason: "target session ended before delivery" },
    );
  } finally {
    restore();
  }
});

test("a shutdown whose steps all succeed reports nothing", async () => {
  // specs/package.md#session-shutdown
  const { project, fleetDb, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const ctx = makeCtx(project, notifications, { sessionId: "clean-session" });
    await fire(handlers, "session_start", { reason: "startup" }, ctx);
    await fire(handlers, "session_shutdown", { reason: "quit" }, ctx);
    assert.deepEqual(shutdownReports(notifications), []);
    assert.equal(
      readFleet(
        fleetDb,
        (db) =>
          db
            .prepare("SELECT COUNT(*) AS n FROM fleet_sessions WHERE session_id = ?")
            .get("clean-session")?.n,
      ),
      0,
      "the quit unregistered the endpoint",
    );
  } finally {
    restore();
  }
});

test("a reload keeps the session's fleet record idle and its pending messages", async () => {
  // specs/session-store.md#membership-lifecycle, specs/fleet-tool.md#status
  const { project, fleetDb, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const ctx = makeCtx(project, notifications, { sessionId: "reload-session" });
    await fire(handlers, "session_start", { reason: "startup" }, ctx);
    queuePendingMessage(fleetDb, "reload-session");

    await fire(handlers, "session_shutdown", { reason: "reload" }, ctx);

    assert.deepEqual(shutdownReports(notifications), []);
    assert.deepEqual(
      {
        ...readFleet(fleetDb, (db) =>
          db
            .prepare("SELECT state, owner_boot FROM fleet_sessions WHERE session_id = ?")
            .get("reload-session"),
        ),
      },
      { state: "idle", owner_boot: null },
      "the reload released the endpoint: the record stays, idle and owner-less",
    );
    assert.equal(
      readFleet(
        fleetDb,
        (db) =>
          db
            .prepare(
              "SELECT status, rejection_reason FROM fleet_messages WHERE target_session_id = ?",
            )
            .get("reload-session")?.status,
      ),
      "pending",
      "a reload leaves the session's pending messages untouched",
    );
  } finally {
    restore();
  }
});

test("a session with no ID does not run the steps that need one", async () => {
  // specs/package.md#session-shutdown: with no session ID the throwing session file is never read.
  const { project, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const ctx = makeCtx(project, notifications, { sessionId: undefined, sessionFileThrows: true });
    await fire(handlers, "session_shutdown", { reason: "quit" }, ctx);

    assert.deepEqual(shutdownReports(notifications), []);
  } finally {
    restore();
  }
});

test("failing steps are reported in table order, the schedules' before anything awaited", async () => {
  // specs/package.md#session-shutdown: "ending the session's schedules" comes first, and "restoring the built-in footer" precedes "closing the
  // session's agent directory".
  const { project, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const ctx = makeCtx(project, notifications, {
      sessionId: "order-session",
      footerThrows: true,
    });
    await fire(handlers, "session_start", { reason: "startup" }, ctx);
    // The schedules' step reads the UI of the context the session started with.
    Object.defineProperty(ctx, "hasUI", {
      get: () => {
        throw new Error("context gone");
      },
    });
    const endCtx = makeCtx(project, notifications, {
      sessionId: "order-session",
      sessionFileThrows: true,
      footerThrows: true,
    });
    const schedulesFailed =
      "pi-dent: session shutdown: ending the session's schedules failed: context gone";
    const ended = fire(handlers, "session_shutdown", { reason: "quit" }, endCtx);
    assert.deepEqual(
      shutdownReports(notifications).map((call) => call.message),
      [schedulesFailed],
      "the schedules end before the handler first waits",
    );
    await ended;
    assert.deepEqual(
      shutdownReports(notifications).map((call) => call.message),
      [
        schedulesFailed,
        "pi-dent: session shutdown: restoring the built-in footer failed: footer gone",
        "pi-dent: session shutdown: closing the session's agent directory failed: session file gone",
      ],
    );
  } finally {
    restore();
  }
});
