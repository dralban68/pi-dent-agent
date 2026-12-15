import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../../index.ts";

/**
 * The session_shutdown handler of index.ts reports a failing table step with the step's name
 * from specs/package.md#session-shutdown and level warning, without rejecting.
 */

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface Notification {
  message: string;
  level: string | undefined;
}

function makeProject(): { project: string; restore: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-session-shutdown-handler-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const prevHome = process.env.HOME;
  const prevTmpdir = process.env.TMPDIR;
  const prevDb = process.env.PI_DENT_FLEET_DB;
  const prevCwd = process.cwd();
  process.env.HOME = home;
  process.env.TMPDIR = join(root, "tmp");
  process.env.PI_DENT_FLEET_DB = join(root, "fleet.sqlite");
  process.chdir(project);
  return {
    project,
    restore: () => {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevDb === undefined) delete process.env.PI_DENT_FLEET_DB;
      else process.env.PI_DENT_FLEET_DB = prevDb;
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

test("a failing session_shutdown step reports its table name at warning level", async () => {
  const { project, restore } = makeProject();
  try {
    const { pi, handlers } = makePi();
    extension(pi);
    const notifications: Notification[] = [];
    const ctx = {
      cwd: project,
      ui: {
        notify: (message: string, level: string | undefined) =>
          notifications.push({ message, level }),
        setStatus: () => {},
      },
      sessionManager: {
        getSessionId: () => "shutdown-session",
        getSessionFile: () => {
          throw new Error("session file gone");
        },
      },
    } as unknown as ExtensionContext;
    const shutdownHandlers = handlers.get("session_shutdown") ?? [];
    assert.ok(shutdownHandlers.length > 0, "a session_shutdown handler is registered");
    for (const handler of shutdownHandlers) await handler({ reason: "quit" }, ctx);
    const reported = notifications.filter((call) =>
      call.message.startsWith("pi-dent: session shutdown: "),
    );
    assert.deepEqual(reported, [
      {
        message:
          "pi-dent: session shutdown: closing the session's agent directory failed: session file gone",
        level: "warning",
      },
    ]);
  } finally {
    restore();
  }
});
