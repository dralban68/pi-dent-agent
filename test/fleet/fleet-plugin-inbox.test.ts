import "../support/no-pi-dent-dir.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { FleetCoordinator } from "../../lib/fleet.ts";
import type { HostSession } from "../../lib/host.ts";
import { makeFleetTool } from "../../lib/fleet-tool.ts";
import { withScriptPluginCall } from "../../lib/fleet-plugin.ts";
import { withHostTagCall } from "../../lib/task-tags.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";
import { emptyBootSnapshot } from "../support/index-host.ts";

// specs/fleet-tool.md#plugin-address: plugin addresses, the inbox and ack, on a temporary database.

function stubHost(sessionId: string, cwd: string): HostSession {
  return {
    cwd: () => cwd,
    sessionId: () => sessionId,
    sessionFile: () => undefined,
    sessionDir: () => cwd,
    model: () => undefined,
    thinking: () => undefined,
    activeTools: () => ["Agent", "Task", "Plugin", "Fleet"],
    inventory: () => [],
    configuredModels: () => [],
    contextWindow: () => undefined,
    compaction: () => undefined,
  } as unknown as HostSession;
}

/** A live session endpoint that counts the turns it is delivered (specs/fleet-tool.md#result). */
function registerSession(
  fleet: FleetCoordinator,
  sessionId: string,
  cwd: string,
  turns: { count: number },
  runQuery?: (query: { body: string }) => Promise<{ text: string; isError: boolean }>,
): void {
  fleet.registerEndpoint(
    {
      sessionId,
      cwd: () => cwd,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {
        turns.count += 1;
      },
      ...(runQuery === undefined ? {} : { runQuery }),
    },
    "idle",
  );
}

function rows(dbPath: string, sql: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A stored message from plugin:acme, so the address is known (specs/fleet-tool.md#plugin-target). */
async function seedPluginSender(s: { tool: ReturnType<typeof makeFleetTool> }): Promise<void> {
  await pluginCall("acme", (id) =>
    s.tool.execute(
      id,
      { action: "send", target: "sess-b", body: "seed" } as never,
      undefined,
      undefined,
      undefined as never,
    ),
  );
}

function setup(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "fleet.sqlite");
  const fleet = new FleetCoordinator(emptyBootSnapshot(dir), { dbPath, bootId: "boot-a" });
  const turns = { count: 0 };
  registerSession(fleet, "sess-a", dir, turns);
  registerSession(fleet, "sess-b", dir, { count: 0 });
  const tool = makeFleetTool({
    fleet,
    hostProvider: () => stubHost("sess-a", dir),
    catalog: livePluginCatalog(),
  });
  const cleanup = () => {
    fleet.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, dbPath, fleet, tool, turns, cleanup };
}

/** The tool call of the given host tags' plugin UI call (specs/plugin-ui.md#tool-functions). */
function pluginCall<T>(namespace: string, body: (toolCallId: string) => Promise<T>): Promise<T> {
  return withHostTagCall("ui-1", { "dent.plugin": namespace }, body);
}

test("plugin send under host tags: sender and envelope carry the plugin address", async () => {
  const s = setup("pi-dent-plugin-send-");
  try {
    await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "send", target: "sess-b", body: "hello" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    const [row] = rows(s.dbPath, "SELECT sender_session_id, deliver_text FROM fleet_messages");
    assert.equal(row?.sender_session_id, "plugin:acme");
    assert.match(String(row?.deliver_text), /^\[Fleet from plugin:acme\]/);
  } finally {
    s.cleanup();
  }
});

test("plugin send from a plugin Script run is the plugin; an inline run is the session", async () => {
  const s = setup("pi-dent-plugin-script-");
  try {
    // Why: the nested call carries the Script run's ID as its prefix, as the host names it (`<id>/<n>`).
    await withScriptPluginCall("acme", "tc-script", () =>
      s.tool.execute(
        "tc-script/1",
        { action: "send", target: "sess-b", body: "from script" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    await s.tool.execute(
      "tc-inline",
      { action: "send", target: "sess-b", body: "from inline" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const senders = rows(
      s.dbPath,
      "SELECT sender_session_id FROM fleet_messages ORDER BY message_id",
    ).map((row) => row.sender_session_id);
    assert.deepEqual(senders, ["plugin:acme", "sess-a"]);
  } finally {
    s.cleanup();
  }
});

test("a Fleet call inside an open plugin Script scope whose ID lacks the run's prefix is the session's", async () => {
  const s = setup("pi-dent-plugin-prefix-");
  try {
    // Why: a turn started while the plugin's send is open shares the scope; its own call has another ID.
    await withScriptPluginCall("acme", "tc-script", () =>
      s.tool.execute(
        "tc-other/1",
        { action: "send", target: "sess-b", body: "session turn" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    const senders = rows(
      s.dbPath,
      "SELECT sender_session_id FROM fleet_messages ORDER BY message_id",
    ).map((row) => row.sender_session_id);
    assert.deepEqual(senders, ["sess-a"]);
  } finally {
    s.cleanup();
  }
});

test("a send to a plugin address known only through the live catalog is accepted", async () => {
  const s = setup("pi-dent-plugin-catalog-");
  try {
    const tool = makeFleetTool({
      fleet: s.fleet,
      hostProvider: () => stubHost("sess-a", s.dir),
      catalog: livePluginCatalog({
        pluginIndex: new Map([["acme", { name: "acme", root: s.dir, commands: [] }]]),
      }),
    });
    const result = await tool.execute(
      "tc-catalog",
      { action: "send", target: "plugin:acme", body: "catalog only" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(result.isError, undefined, resultText(result));
    assert.match(resultText(result), /to plugin:acme/);
    const [row] = rows(s.dbPath, "SELECT target_session_id FROM fleet_messages");
    assert.equal(row?.target_session_id, "plugin:acme");
  } finally {
    s.cleanup();
  }
});

test("a plugin send on a closed store is refused as a session send is, before the address lookup", async () => {
  const s = setup("pi-dent-plugin-closed-");
  try {
    // Why: the address is known from a stored message, so only the closed-store check refuses it.
    await seedPluginSender(s);
    s.fleet.close();
    const plugin = await s.tool.execute(
      "tc-closed-plugin",
      { action: "send", target: "plugin:acme", body: "late" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const session = await s.tool.execute(
      "tc-closed-session",
      { action: "send", target: "sess-b", body: "late" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(plugin.isError, true);
    assert.equal(resultText(plugin), "fleet store is closed");
    assert.equal(resultText(session), "fleet store is closed");
  } finally {
    // The store is already closed by the test; only the directory remains.
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("an inbox row with a column of the wrong type throws, naming the column", async () => {
  const s = setup("pi-dent-plugin-column-");
  try {
    await seedPluginSender(s);
    await s.tool.execute(
      "tc-column",
      { action: "send", target: "plugin:acme", body: "typed" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const db = new DatabaseSync(s.dbPath);
    try {
      // Why: a TEXT column converts a number, so an INTEGER column takes text that is not a number.
      db.prepare(
        "UPDATE fleet_messages SET created_at = 'soon' WHERE target_session_id = 'plugin:acme'",
      ).run();
    } finally {
      db.close();
    }
    await assert.rejects(
      pluginCall("acme", (id) =>
        s.tool.execute(id, { action: "inbox" } as never, undefined, undefined, undefined as never),
      ),
      /column created_at holds no integer/,
    );
  } finally {
    s.cleanup();
  }
});

test("session send to a plugin address stays pending, starts no turn, and is acked by the plugin", async () => {
  const s = setup("pi-dent-plugin-inbox-");
  try {
    // Why: the address is known once the plugin has sent a stored message (specs/fleet-tool.md#plugin-target).
    await seedPluginSender(s);
    const sent = await s.tool.execute(
      "tc-send",
      { action: "send", target: "plugin:acme", body: "ping" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.match(resultText(sent), /\(pending\)/);
    assert.equal(s.turns.count, 0);

    const inbox = await pluginCall("acme", (id) =>
      s.tool.execute(id, { action: "inbox" } as never, undefined, undefined, undefined as never),
    );
    const details = inbox.details as { messages: Array<{ messageId: number; from: string }> };
    assert.equal(details.messages.length, 1);
    assert.equal(details.messages[0]?.from, "sess-a");
    const messageId = details.messages[0]?.messageId ?? -1;

    const ack = await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "ack", messageIds: [messageId] } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    assert.equal(resultText(ack), `acknowledged 1 messages for plugin:acme`);

    const status = await s.tool.execute(
      "tc-status",
      { action: "status", messageId } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.match(resultText(status), /status=delivered/);
  } finally {
    s.cleanup();
  }
});

test("ack: repeated, unknown and another plugin's IDs are ignored and change nothing", async () => {
  const s = setup("pi-dent-plugin-ack-");
  try {
    await seedPluginSender(s);
    await s.tool.execute(
      "tc-send",
      { action: "send", target: "plugin:acme", body: "one" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const [first] = rows(
      s.dbPath,
      "SELECT message_id FROM fleet_messages WHERE target_session_id = 'plugin:acme'",
    );
    const messageId = Number(first?.message_id);

    const other = await pluginCall("other", (id) =>
      s.tool.execute(
        id,
        { action: "ack", messageIds: [messageId] } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    assert.deepEqual(other.details, {
      action: "ack",
      address: "plugin:other",
      acked: [],
      ignored: [messageId],
    });
    const stillPending = rows(
      s.dbPath,
      "SELECT status FROM fleet_messages WHERE target_session_id = 'plugin:acme'",
    )[0]?.status;
    assert.equal(stillPending, "pending");

    const mixed = await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "ack", messageIds: [messageId, messageId, 999] } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    assert.deepEqual(mixed.details, {
      action: "ack",
      address: "plugin:acme",
      acked: [messageId],
      ignored: [999],
    });
    assert.equal(resultText(mixed), `acknowledged 1 messages for plugin:acme; ignored 999`);

    const again = await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "ack", messageIds: [messageId] } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    assert.deepEqual(again.details, {
      action: "ack",
      address: "plugin:acme",
      acked: [],
      ignored: [messageId],
    });
  } finally {
    s.cleanup();
  }
});

test("inbox and ack from an ordinary session are refused with the spec's text", async () => {
  const s = setup("pi-dent-plugin-refuse-");
  try {
    const inbox = await s.tool.execute(
      "tc-inbox",
      { action: "inbox" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(inbox.isError, true);
    assert.equal(resultText(inbox), 'Fleet action "inbox" is available to plugin scripts only');

    const ack = await s.tool.execute(
      "tc-ack",
      { action: "ack", messageIds: [1] } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(ack.isError, true);
    assert.equal(resultText(ack), 'Fleet action "ack" is available to plugin scripts only');
  } finally {
    s.cleanup();
  }
});

test("plugin target: an unknown plugin is refused; a sender of a stored message is accepted", async () => {
  const s = setup("pi-dent-plugin-target-");
  try {
    const unknown = await s.tool.execute(
      "tc-unknown",
      { action: "send", target: "plugin:nope", body: "x" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(unknown.isError, true);
    assert.equal(resultText(unknown), 'unknown plugin "nope"');

    await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "send", target: "sess-b", body: "hi" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    // The catalog in this tool lacks "acme"; the stored sender still makes its address known.
    const known = await s.tool.execute(
      "tc-known",
      { action: "send", target: "plugin:acme", body: "back" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(known.isError, undefined);
    assert.match(resultText(known), /to plugin:acme/);
  } finally {
    s.cleanup();
  }
});

test("query to a plugin address is refused before the address is looked up", async () => {
  const s = setup("pi-dent-plugin-query-refuse-");
  try {
    const result = await s.tool.execute(
      "tc-query",
      { action: "query", target: "plugin:acme", body: "anything" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(result.isError, true);
    assert.equal(resultText(result), 'plugin address "plugin:acme" takes no queries');
  } finally {
    s.cleanup();
  }
});

test("a plugin's query: its reply lands in the inbox with correlationId and the plain text", async () => {
  const s = setup("pi-dent-plugin-reply-");
  try {
    registerSession(s.fleet, "sess-c", s.dir, { count: 0 }, async () => ({
      text: "42",
      isError: false,
    }));
    const queued = await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "query", target: "sess-c", body: "what?", subject: "s" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    const correlationId = (queued.details as { correlationId: string }).correlationId;
    // specs/fleet-tool.md#plugin-caller: the text names the inbox in place of the followUp sentence.
    assert.ok(
      resultText(queued).endsWith(
        ` The reply arrives in the inbox of plugin:acme with correlationId ${correlationId}.`,
      ),
    );
    assert.doesNotMatch(resultText(queued), /Do not poll for the reply/);
    await waitFor(
      () =>
        rows(s.dbPath, "SELECT 1 FROM fleet_messages WHERE target_session_id = 'plugin:acme'")
          .length > 0,
    );

    const inbox = await pluginCall("acme", (id) =>
      s.tool.execute(id, { action: "inbox" } as never, undefined, undefined, undefined as never),
    );
    const messages = (inbox.details as { messages: Array<Record<string, unknown>> }).messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.from, "sess-c");
    assert.equal(messages[0]?.correlationId, correlationId);
    assert.equal(messages[0]?.body, "42");
    assert.equal(messages[0]?.subject, "Re: s");
  } finally {
    s.cleanup();
  }
});

test("a plugin's query from a child session: the reply still lands in the plugin's inbox", async () => {
  const s = setup("pi-dent-plugin-child-");
  try {
    registerSession(s.fleet, "sess-c", s.dir, { count: 0 }, async () => ({
      text: "child answer",
      isError: false,
    }));
    s.fleet.registerChild(
      "sess-a",
      {
        sessionId: "sess-child",
        cwd: () => s.dir,
        isIdle: () => true,
        abortTurn: () => {},
        deliverTurn: () => {},
      },
      "task",
    );
    const tool = makeFleetTool({
      fleet: s.fleet,
      hostProvider: () => stubHost("sess-child", s.dir),
      catalog: livePluginCatalog(),
    });
    const queued = await pluginCall("acme", (id) =>
      tool.execute(
        id,
        { action: "query", target: "sess-c", body: "q" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    assert.equal(queued.isError, undefined);
    await waitFor(
      () =>
        rows(s.dbPath, "SELECT 1 FROM fleet_messages WHERE target_session_id = 'plugin:acme'")
          .length > 0,
    );
    const [reply] = rows(
      s.dbPath,
      "SELECT body FROM fleet_messages WHERE target_session_id = 'plugin:acme'",
    );
    assert.equal(reply?.body, "child answer");
  } finally {
    s.cleanup();
  }
});

test("plugin rows survive clearBootWindow, and status works from another boot window", async () => {
  const s = setup("pi-dent-plugin-boot-");
  try {
    await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "send", target: "sess-b", body: "kept" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    await s.tool.execute(
      "tc-send",
      { action: "send", target: "plugin:acme", body: "kept too" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    s.fleet.clearBootWindow();
    s.fleet.close();
    const remaining = rows(
      s.dbPath,
      "SELECT COUNT(*) AS n FROM fleet_messages WHERE sender_session_id = 'plugin:acme' OR target_session_id = 'plugin:acme'",
    );
    assert.equal(Number(remaining[0]?.n), 2);

    const later = new FleetCoordinator(emptyBootSnapshot(s.dir), {
      dbPath: s.dbPath,
      bootId: "boot-b",
    });
    try {
      const [sent] = rows(
        s.dbPath,
        "SELECT message_id FROM fleet_messages WHERE sender_session_id = 'plugin:acme' LIMIT 1",
      );
      const tool = makeFleetTool({
        fleet: later,
        hostProvider: () => stubHost("sess-a", s.dir),
        catalog: livePluginCatalog(),
      });
      const status = await pluginCall("acme", (id) =>
        tool.execute(
          id,
          { action: "status", messageId: Number(sent?.message_id) } as never,
          undefined,
          undefined,
          undefined as never,
        ),
      );
      // The plugin's send went to a live session, so it was delivered there before the window closed.
      assert.equal((status.details as { status: string }).status, "delivered");
    } finally {
      later.close();
    }
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a body starting with / sent to a plugin address is stored verbatim", async () => {
  const s = setup("pi-dent-plugin-slash-");
  try {
    await pluginCall("acme", (id) =>
      s.tool.execute(
        id,
        { action: "send", target: "sess-b", body: "seed" } as never,
        undefined,
        undefined,
        undefined as never,
      ),
    );
    await s.tool.execute(
      "tc-slash",
      { action: "send", target: "plugin:acme", body: "/clear" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const [row] = rows(
      s.dbPath,
      "SELECT body FROM fleet_messages WHERE target_session_id = 'plugin:acme'",
    );
    assert.equal(row?.body, "/clear");
  } finally {
    s.cleanup();
  }
});
