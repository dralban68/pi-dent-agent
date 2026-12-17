import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BootSnapshot } from "../../lib/engine.ts";
import { FleetCoordinator } from "../../lib/fleet.ts";
import type { HostSession } from "../../lib/host.ts";
import { makeChildFleetTool, makeFleetTool } from "../../lib/fleet-tool.ts";
import { at, must } from "../support/must.ts";

// specs/fleet-tool.md#attachments

function emptyBoot(cwd: string): BootSnapshot {
  return {
    cwd,
    config: {
      merged: {},
      layers: {},
      projectRoot: cwd,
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
    notify: () => {},
  };
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

interface Inbox {
  target: string;
  text: string;
}

interface Fixture {
  dir: string;
  agentDir: string;
  fleet: FleetCoordinator;
  inbox: Inbox[];
  queried: string[];
  /** The `fleet-attachments` root under the agent directory. */
  root: string;
  delivered: (count?: number) => Promise<void>;
  asked: (count?: number) => Promise<void>;
  run: (params: Record<string, unknown>) => ReturnType<ReturnType<typeof makeFleetTool>["execute"]>;
}

/** A sender and two idle targets; a `target-a` that answers queries and records their bodies. */
function setup(
  t: TestContext,
  prefix: string,
  options: { targets?: readonly string[] } = {},
): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `pi-dent-fleet-${prefix}-`));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const fleet = new FleetCoordinator(emptyBoot(dir), { dbPath: join(dir, "fleet.sqlite") });
  const inbox: Inbox[] = [];
  const queried: string[] = [];
  const deliveryWaiters: Array<() => void> = [];
  const queryWaiters: Array<() => void> = [];
  const wake = (waiters: Array<() => void>): void => {
    for (const resolve of waiters.splice(0)) resolve();
  };
  const waitFor = async (
    countOf: () => number,
    waiters: Array<() => void>,
    count: number,
  ): Promise<void> => {
    while (countOf() < count) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  t.after(() => {
    fleet.close();
    rmSync(dir, { recursive: true, force: true });
  });
  fleet.registerEndpoint(
    {
      sessionId: "sender-sess",
      cwd: () => dir,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {},
    },
    "idle",
  );
  for (const target of options.targets ?? ["target-a", "target-b"]) {
    fleet.registerEndpoint(
      {
        sessionId: target,
        cwd: () => dir,
        isIdle: () => true,
        abortTurn: () => {},
        deliverTurn: (text) => {
          inbox.push({ target, text });
          wake(deliveryWaiters);
        },
        runQuery: async (query) => {
          queried.push(query.body);
          wake(queryWaiters);
          return { text: "answer", isError: false };
        },
      },
      "idle",
    );
  }
  const tool = makeFleetTool({
    fleet,
    hostProvider: () => stubHost("sender-sess", dir),
    extraEnv: () => ({ PI_DENT_SESSION_DIR: agentDir }),
  });
  return {
    dir,
    agentDir,
    fleet,
    inbox,
    queried,
    root: join(agentDir, "fleet-attachments"),
    delivered: (count = 1) => waitFor(() => inbox.length, deliveryWaiters, count),
    asked: (count = 1) => waitFor(() => queried.length, queryWaiters, count),
    run: (params) =>
      tool.execute("tc-att", params as never, undefined, undefined, undefined as never),
  };
}

function folderNames(root: string): string[] {
  return existsSync(root) ? readdirSync(root) : [];
}

test("Fleet attachments: send copies the files, the body lists their absolute copies, and the copies are a snapshot", async (t) => {
  const f = setup(t, "att-happy");
  mkdirSync(join(f.dir, "docs"));
  writeFileSync(join(f.dir, "docs", "guide.md"), "v1");
  const res = await f.run({
    action: "send",
    target: "target-a",
    subject: "files",
    body: "Read these",
    attachments: ["docs/guide.md"],
  });
  assert.equal(res.isError, undefined);

  const [folder] = folderNames(f.root);
  assert.equal(folderNames(f.root).length, 1);
  assert.match(must(folder), /^[0-9a-f]{8}$/);
  const copy = join(f.root, must(folder), "1-guide.md");
  assert.equal(readFileSync(copy, "utf8"), "v1");

  // specs/fleet-tool.md#attachments: a later change to the original reaches no recipient.
  writeFileSync(join(f.dir, "docs", "guide.md"), "v2");
  assert.equal(readFileSync(copy, "utf8"), "v1");

  await f.delivered(1);
  assert.equal(f.inbox.length, 1);
  const delivered = at(f.inbox, 0);
  assert.equal(delivered.target, "target-a");
  assert.equal(
    delivered.text,
    `[Fleet from sender-sess — files]\nRead these\n\nAttachments:\n- ${copy}`,
  );
});

test("Fleet attachments: query passes the body with the attachment list as its task", async (t) => {
  const f = setup(t, "att-query");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "query",
    target: "target-a",
    body: "Summarise",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, undefined);

  await f.asked(1);
  const [folder] = folderNames(f.root);
  const copy = join(f.root, must(folder), "1-notes.txt");
  assert.equal(f.queried.length, 1);
  assert.deepEqual(f.queried, [`Summarise\n\nAttachments:\n- ${copy}`]);
});

test("Fleet attachments: a fan-out shares one folder of copies across every recipient", async (t) => {
  const f = setup(t, "att-fanout");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "send",
    targets: ["target-a", "target-b"],
    body: "Both",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, undefined);
  assert.equal(folderNames(f.root).length, 1);

  await f.delivered(2);
  const [folder] = folderNames(f.root);
  const copy = join(f.root, must(folder), "1-notes.txt");
  assert.equal(f.inbox.length, 2);
  for (const entry of f.inbox) {
    assert.equal(entry.text.endsWith(`Both\n\nAttachments:\n- ${copy}`), true);
  }
});

test("Fleet attachments: entries are trimmed, numbered in order, and keep a repeated basename", async (t) => {
  const f = setup(t, "att-entries");
  mkdirSync(join(f.dir, "one"));
  mkdirSync(join(f.dir, "two"));
  writeFileSync(join(f.dir, "one", "notes.txt"), "first");
  writeFileSync(join(f.dir, "two", "notes.txt"), "second");
  const res = await f.run({
    action: "send",
    target: "target-a",
    subject: "two files",
    body: "Read both",
    attachments: ["  one/notes.txt  ", "two/notes.txt"],
  });
  assert.equal(res.isError, undefined);

  const [folder] = folderNames(f.root);
  const base = join(f.root, must(folder));
  assert.deepEqual(readdirSync(base).toSorted(), ["1-notes.txt", "2-notes.txt"]);
  assert.equal(readFileSync(join(base, "1-notes.txt"), "utf8"), "first");
  assert.equal(readFileSync(join(base, "2-notes.txt"), "utf8"), "second");

  await f.delivered(1);
  assert.equal(
    at(f.inbox, 0).text,
    `[Fleet from sender-sess — two files]\nRead both\n\nAttachments:\n- ${join(base, "1-notes.txt")}\n- ${join(base, "2-notes.txt")}`,
  );
});

test("Fleet attachments: a missing file fails the call and enqueues nothing", async (t) => {
  const f = setup(t, "att-missing");
  const res = await f.run({
    action: "send",
    target: "target-a",
    body: "x",
    attachments: ["missing.txt"],
  });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /^attachment "missing\.txt" is not a readable file: /);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a directory entry fails the call and enqueues nothing", async (t) => {
  const f = setup(t, "att-dir");
  mkdirSync(join(f.dir, "sub"));
  const res = await f.run({
    action: "query",
    target: "target-a",
    body: "x",
    attachments: ["sub"],
  });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), 'attachment "sub" is not a readable file: not a regular file');
  assert.deepEqual(f.queried, []);
});

test("Fleet attachments: a target error is reported before an attachment error", async (t) => {
  const f = setup(t, "att-target-first");
  const res = await f.run({
    action: "send",
    target: "nobody",
    body: "x",
    attachments: ["missing.txt"],
  });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), 'unknown target session "nobody"');
});

test("Fleet attachments: a slash-command body with attachments is rejected", async (t) => {
  const f = setup(t, "att-slash");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "send",
    target: "target-a",
    body: "/ping",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), "attachments are not valid with a slash-command body");
  assert.equal(existsSync(f.root), false);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a slash-command body is rejected before the abort check", async (t) => {
  const f = setup(t, "att-slash-order");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "send",
    target: "target-a",
    body: "/ping",
    attachments: ["notes.txt"],
    abort: true,
    deliver: "followUp",
  });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), "attachments are not valid with a slash-command body");
  assert.equal(existsSync(f.root), false);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: no session directory is a tool error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dent-fleet-att-nodir-"));
  const fleet = new FleetCoordinator(emptyBoot(dir), { dbPath: join(dir, "fleet.sqlite") });
  const saved = process.env.PI_DENT_SESSION_DIR;
  delete process.env.PI_DENT_SESSION_DIR;
  t.after(() => {
    fleet.close();
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.PI_DENT_SESSION_DIR;
    else process.env.PI_DENT_SESSION_DIR = saved;
  });
  let delivered = 0;
  fleet.registerEndpoint(
    {
      sessionId: "sender-sess",
      cwd: () => dir,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {},
    },
    "idle",
  );
  fleet.registerEndpoint(
    {
      sessionId: "target-a",
      cwd: () => dir,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {
        delivered += 1;
      },
    },
    "idle",
  );
  writeFileSync(join(dir, "notes.txt"), "notes");
  const tool = makeFleetTool({ fleet, hostProvider: () => stubHost("sender-sess", dir) });
  const res = await tool.execute(
    "tc-nodir",
    { action: "send", target: "target-a", body: "x", attachments: ["notes.txt"] } as never,
    undefined,
    undefined,
    undefined as never,
  );
  assert.equal(res.isError, true);
  assert.equal(textOf(res), "attachments need a session folder: PI_DENT_SESSION_DIR is not set");
  assert.equal(delivered, 0);
});

test("Fleet attachments: a folder that cannot be created is a tool error", async (t) => {
  const f = setup(t, "att-mkdir");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  writeFileSync(f.root, "not a directory");
  const res = await f.run({
    action: "send",
    target: "target-a",
    body: "x",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /^attachments need a session folder: .+/);
  assert.notEqual(textOf(res), "attachments need a session folder: PI_DENT_SESSION_DIR is not set");
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a failed copy removes its folder and enqueues nothing", async (t) => {
  const f = setup(t, "att-copy");
  // Why: the source name fits on disk, but its copy `1-<name>` does not (ENAMETOOLONG).
  const longName = "a".repeat(254);
  const source = join(f.dir, longName);
  writeFileSync(source, "data");
  const res = await f.run({
    action: "send",
    target: "target-a",
    body: "x",
    attachments: [source],
  });
  assert.equal(res.isError, true);
  assert.match(textOf(res), new RegExp(`^attachment "${source}" could not be copied: `));
  assert.deepEqual(folderNames(f.root), []);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a rejected single-target send removes the copies", async (t) => {
  const f = setup(t, "att-rejected");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const pending = f.run({
    action: "send",
    target: "target-a",
    body: "x",
    attachments: ["notes.txt"],
  });
  f.fleet.unregisterEndpoint("target-a");
  const res = await pending;
  assert.equal(res.isError, true);
  assert.match(textOf(res), /^Fleet send to target-a rejected \(messageId \d+\): /);
  assert.deepEqual(folderNames(f.root), []);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a fan-out whose every recipient is rejected removes the copies", async (t) => {
  const f = setup(t, "att-rejected-all");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const pending = f.run({
    action: "send",
    targets: ["target-a", "target-b"],
    body: "x",
    attachments: ["notes.txt"],
  });
  f.fleet.unregisterEndpoint("target-a");
  f.fleet.unregisterEndpoint("target-b");
  const res = await pending;
  assert.equal(res.isError, true);
  assert.deepEqual(folderNames(f.root), []);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a fan-out with no resolved recipient makes no copies", async (t) => {
  const f = setup(t, "att-zero-targets");
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "send",
    targets: ["nobody"],
    body: "x",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), 'failed target=nobody: unknown target session "nobody"');
  assert.equal(existsSync(f.root), false);
  assert.deepEqual(f.inbox, []);
});

test("Fleet attachments: a broadcast with no other session makes no copies", async (t) => {
  const f = setup(t, "att-zero-broadcast", { targets: [] });
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const res = await f.run({
    action: "send",
    broadcast: "machine",
    body: "x",
    attachments: ["notes.txt"],
  });
  assert.equal(res.isError, undefined);
  assert.equal(textOf(res), "(no recipients matched)");
  assert.equal(existsSync(f.root), false);
});

test("Fleet attachments: a child session copies into its own session directory, not process.env's", async (t) => {
  const f = setup(t, "att-child");
  const childAgentDir = join(f.dir, "child-agent");
  const envAgentDir = join(f.dir, "env-agent");
  mkdirSync(childAgentDir, { recursive: true });
  mkdirSync(envAgentDir, { recursive: true });
  const saved = process.env.PI_DENT_SESSION_DIR;
  process.env.PI_DENT_SESSION_DIR = envAgentDir;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_DENT_SESSION_DIR;
    else process.env.PI_DENT_SESSION_DIR = saved;
  });
  f.fleet.registerChild(
    "sender-sess",
    {
      sessionId: "child-sess",
      cwd: () => f.dir,
      isIdle: () => true,
      abortTurn: () => {},
      deliverTurn: () => {},
    },
    "child task",
  );
  writeFileSync(join(f.dir, "notes.txt"), "notes");
  const tool = makeChildFleetTool(
    f.fleet,
    () => stubHost("child-sess", f.dir),
    () => ({ PI_DENT_SESSION_DIR: childAgentDir }),
  );
  const res = await tool.execute(
    "tc-child",
    {
      action: "send",
      target: "target-a",
      body: "Child file",
      attachments: ["notes.txt"],
    } as never,
    undefined,
    undefined,
    undefined as never,
  );
  assert.equal(res.isError, undefined);
  await f.delivered(1);
  const childRoot = join(childAgentDir, "fleet-attachments");
  const [folder] = folderNames(childRoot);
  const copy = join(childRoot, must(folder), "1-notes.txt");
  assert.equal(readFileSync(copy, "utf8"), "notes");
  assert.equal(existsSync(join(envAgentDir, "fleet-attachments")), false);
  assert.equal(at(f.inbox, 0).target, "target-a");
});

test("Fleet attachments: list rejects the attachments field", async (t) => {
  const f = setup(t, "att-list");
  const res = await f.run({ action: "list", attachments: ["notes.txt"] });
  assert.equal(res.isError, true);
  assert.equal(textOf(res), 'field "attachments" is not valid for action "list"');
});
