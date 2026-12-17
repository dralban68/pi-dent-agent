import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BootSnapshot } from "../../lib/engine.ts";
import { FleetCoordinator } from "../../lib/fleet.ts";
import type { HostSession } from "../../lib/host.ts";
import { makeFleetTool } from "../../lib/fleet-tool.ts";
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
  run: (params: Record<string, unknown>) => ReturnType<ReturnType<typeof makeFleetTool>["execute"]>;
}

/** A sender and two idle targets; a `target-a` that answers queries and records their bodies. */
function setup(prefix: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `pi-dent-fleet-${prefix}-`));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const fleet = new FleetCoordinator(emptyBoot(dir), { dbPath: join(dir, "fleet.sqlite") });
  const inbox: Inbox[] = [];
  const queried: string[] = [];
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
  for (const target of ["target-a", "target-b"]) {
    fleet.registerEndpoint(
      {
        sessionId: target,
        cwd: () => dir,
        isIdle: () => true,
        abortTurn: () => {},
        deliverTurn: (text) => {
          inbox.push({ target, text });
        },
        runQuery: async (query) => {
          queried.push(query.body);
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
    run: (params) =>
      tool.execute("tc-att", params as never, undefined, undefined, undefined as never),
  };
}

function folderNames(root: string): string[] {
  return readdirSync(root);
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("Fleet attachments: send copies the files, the body lists their absolute copies, and the copies are a snapshot", async () => {
  const f = setup("att-happy");
  try {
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

    await settle();
    const delivered = at(f.inbox, 0);
    assert.equal(delivered.target, "target-a");
    assert.equal(
      delivered.text,
      `[Fleet from sender-sess — files]\nRead these\n\nAttachments:\n- ${copy}`,
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: query passes the body with the attachment list as its task", async () => {
  const f = setup("att-query");
  try {
    writeFileSync(join(f.dir, "notes.txt"), "notes");
    const res = await f.run({
      action: "query",
      target: "target-a",
      body: "Summarise",
      attachments: ["notes.txt"],
    });
    assert.equal(res.isError, undefined);

    await settle();
    const [folder] = folderNames(f.root);
    const copy = join(f.root, must(folder), "1-notes.txt");
    assert.deepEqual(f.queried, [`Summarise\n\nAttachments:\n- ${copy}`]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: a fan-out shares one folder of copies across every recipient", async () => {
  const f = setup("att-fanout");
  try {
    writeFileSync(join(f.dir, "notes.txt"), "notes");
    const res = await f.run({
      action: "send",
      targets: ["target-a", "target-b"],
      body: "Both",
      attachments: ["notes.txt"],
    });
    assert.equal(res.isError, undefined);
    assert.equal(folderNames(f.root).length, 1);

    await settle();
    const [folder] = folderNames(f.root);
    const copy = join(f.root, must(folder), "1-notes.txt");
    assert.equal(f.inbox.length, 2);
    for (const entry of f.inbox) {
      assert.equal(entry.text.endsWith(`Both\n\nAttachments:\n- ${copy}`), true);
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: a missing file fails the call and enqueues nothing", async () => {
  const f = setup("att-missing");
  try {
    const res = await f.run({
      action: "send",
      target: "target-a",
      body: "x",
      attachments: ["missing.txt"],
    });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /^attachment "missing\.txt" is not a readable file: /);
    await settle();
    assert.deepEqual(f.inbox, []);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: a directory entry fails the call and enqueues nothing", async () => {
  const f = setup("att-dir");
  try {
    mkdirSync(join(f.dir, "sub"));
    const res = await f.run({
      action: "query",
      target: "target-a",
      body: "x",
      attachments: ["sub"],
    });
    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'attachment "sub" is not a readable file: not a regular file');
    await settle();
    assert.deepEqual(f.queried, []);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: a slash-command body with attachments is rejected", async () => {
  const f = setup("att-slash");
  try {
    writeFileSync(join(f.dir, "notes.txt"), "notes");
    const res = await f.run({
      action: "send",
      target: "target-a",
      body: "/ping",
      attachments: ["notes.txt"],
    });
    assert.equal(res.isError, true);
    assert.equal(textOf(res), "attachments are not valid with a slash-command body");
    assert.equal(folderNames(f.agentDir).includes("fleet-attachments"), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: no session directory is a tool error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dent-fleet-att-nodir-"));
  const saved = process.env.PI_DENT_SESSION_DIR;
  delete process.env.PI_DENT_SESSION_DIR;
  try {
    const fleet = new FleetCoordinator(emptyBoot(dir), { dbPath: join(dir, "fleet.sqlite") });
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
        deliverTurn: () => {},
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
    fleet.close();
    rmSync(dir, { recursive: true, force: true });
  } finally {
    if (saved !== undefined) process.env.PI_DENT_SESSION_DIR = saved;
  }
});

test("Fleet attachments: a failed copy removes its folder and enqueues nothing", async () => {
  const f = setup("att-copy");
  try {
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
    await settle();
    assert.deepEqual(f.inbox, []);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Fleet attachments: list rejects the attachments field", async () => {
  const f = setup("att-list");
  try {
    const res = await f.run({ action: "list", attachments: ["notes.txt"] });
    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'field "attachments" is not valid for action "list"');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
