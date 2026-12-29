import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { MAX_INSTANT, localStamp } from "../../lib/schedule-time.ts";
import { newScheduleStore, scheduleRuntime } from "../../lib/schedule-tool.ts";
import {
  SESSION,
  START,
  ZONE,
  fakeClock,
  fakeWindow,
  fixture,
  listed,
  reopen,
  savedEntry,
  textOf,
  type Fixture,
} from "./harness.ts";
import { must } from "../support/must.ts";

const DAY = 86_400_000;
const UNREADABLE = "pi-dent: saved schedules could not be read; none was loaded";

function create(f: Fixture, params: Record<string, unknown>): string {
  const id = f.call({ action: "create", message: "x", ...params }).details.scheduleId;
  if (typeof id !== "string") throw new Error("the result holds no schedule ID");
  return id;
}

function pending(f: Fixture): Record<string, unknown>[] {
  return listed(f.call({ action: "list" }));
}

function only(f: Fixture): Record<string, unknown> {
  const all = pending(f);
  assert.equal(all.length, 1);
  return must(all[0]);
}

/** A well-formed saved schedule, with the given fields changed. */
function saved(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheduleId: "0a1b2c3d",
    message: "x",
    createdAt: START,
    dueAt: START + 5_000,
    occurrences: 0,
    ...fields,
  };
}

function entryOf(schedules: unknown, fields: Record<string, unknown> = {}): unknown {
  return savedEntry({ version: 1, sessionId: SESSION, schedules, ...fields });
}

/** A fresh process that opened a session file with the given entries. */
function opened(entries: unknown[], clockOffset = 0): Fixture {
  return fixture({}, START + clockOffset, entries);
}

test("specs/schedule-tool.md#saved-schedules: create and cancel each save every pending schedule in creation order", () => {
  const f = fixture();
  const late = create(f, { message: "late", delaySeconds: 60 });
  const early = create(f, { message: "early", everySeconds: 10, count: 3 });
  const lateSaved = {
    scheduleId: late,
    message: "late",
    createdAt: START,
    dueAt: START + 60_000,
    occurrences: 0,
  };
  const earlySaved = {
    scheduleId: early,
    message: "early",
    createdAt: START,
    dueAt: START + 10_000,
    everySeconds: 10,
    count: 3,
    occurrences: 0,
  };
  f.call({ action: "cancel", scheduleId: late });
  f.call({ action: "cancel", scheduleId: early });
  assert.deepEqual(
    f.host.saves,
    [[lateSaved], [lateSaved, earlySaved], [earlySaved], []].map((schedules) => ({
      version: 1,
      sessionId: SESSION,
      schedules,
    })),
  );
  f.call({ action: "list" });
  f.call({ action: "cancel", scheduleId: "nope" });
  assert.equal(f.host.saves.length, 4, "a call that changes nothing saves nothing");
});

test("specs/schedule-tool.md#saved-schedules: a save that throws outside a hand-off is reported and the change stands", () => {
  const f = fixture();
  f.host.window.save = () => {
    throw new Error("disk full");
  };
  const result = f.call({ action: "create", message: "x", delaySeconds: 60 });
  assert.equal(result.isError, undefined);
  assert.equal(pending(f).length, 1);
  f.call({ action: "cancel", scheduleId: result.details.scheduleId });
  assert.equal(pending(f).length, 0);
  const notice = "pi-dent: schedules could not be saved: disk full";
  assert.deepEqual(f.host.notices, [notice, notice]);
  assert.deepEqual(f.host.levels, ["error", "error"]);
});

test("specs/schedule-tool.md#insertion: the state after the hand-off is saved before it", () => {
  const f = fixture();
  create(f, { message: "once", delaySeconds: 10 });
  const id = create(f, { message: "tick", everySeconds: 10 });
  f.host.calls.length = 0;
  f.clock.advance(10_000);
  assert.deepEqual(f.host.calls, ["save", "send"]);
  assert.deepEqual(must(f.host.saves.at(-1)).schedules, [
    {
      scheduleId: id,
      message: "tick",
      createdAt: START,
      dueAt: START + 20_000,
      everySeconds: 10,
      occurrences: 1,
    },
  ]);
});

test("specs/schedule-tool.md#insertion: a save that throws prevents the hand-off, which is retried after 60000 ms", () => {
  const f = fixture();
  const id = create(f, { delaySeconds: 10 });
  const save = f.host.window.save;
  let attempts = 0;
  f.host.window.save = () => {
    attempts += 1;
    throw new Error("disk full");
  };
  f.clock.advance(10_000);
  assert.equal(attempts, 1, "no restoring save follows a save that failed");
  assert.equal(f.host.sent.length, 0);
  assert.deepEqual(f.host.notices, [
    `pi-dent: schedule ${id} was not delivered: disk full; it stays pending`,
  ]);
  assert.equal(only(f).dueAt, START + 10_000);
  f.host.window.save = save;
  f.clock.advance(59_999);
  assert.equal(f.host.sent.length, 0);
  f.clock.advance(1_000);
  assert.equal(f.host.sent.length, 1);
});

test("specs/schedule-tool.md#insertion: a hand-off that throws restores the saved schedules and waits 60000 ms", () => {
  const f = fixture();
  create(f, { everySeconds: 10 });
  const before = must(f.host.saves.at(-1));
  const send = f.host.window.send;
  let attempts = 0;
  f.host.window.send = () => {
    attempts += 1;
    throw new Error("refused");
  };
  f.clock.advance(10_000);
  assert.equal(attempts, 1);
  assert.equal(f.host.saves.length, 3);
  assert.equal(must(must(f.host.saves[1]).schedules[0]).occurrences, 1);
  assert.deepEqual(f.host.saves[2], before);

  // Another schedule still fires, alone, while the failed one waits.
  f.host.window.send = send;
  create(f, { message: "other", delaySeconds: 5 });
  f.clock.advance(59_999);
  assert.equal(f.host.sent.length, 1);
  assert.ok(must(f.host.sent[0]).content.endsWith("\nother"));
  f.clock.advance(1_000);
  assert.equal(f.host.sent.length, 2);
  assert.equal(must(must(f.host.sent[1]).details.schedules[0]).dueAt, START + 10_000);
});

test("specs/schedule-tool.md#insertion: a restoring save that throws is reported", () => {
  const f = fixture();
  const id = create(f, { delaySeconds: 10 });
  const save = f.host.window.save;
  f.host.window.send = () => {
    f.host.window.save = () => {
      throw new Error("disk full");
    };
    throw new Error("refused");
  };
  f.clock.advance(10_000);
  f.host.window.save = save;
  assert.deepEqual(f.host.notices, [
    "pi-dent: schedules could not be saved: disk full",
    `pi-dent: schedule ${id} was not delivered: refused; it stays pending`,
  ]);
});

test("specs/schedule-tool.md#insertion: a hand-off that succeeds clears the record of the last failure", () => {
  const f = fixture();
  create(f, { everySeconds: 100 });
  const send = f.host.window.send;
  const refuse = (): void => {
    throw new Error("refused");
  };
  f.host.window.send = refuse;
  f.clock.advance(100_000);
  f.host.window.send = send;
  f.clock.advance(61_000);
  assert.equal(f.host.sent.length, 1);
  f.host.window.send = refuse;
  f.clock.advance(100_000);
  assert.equal(f.host.notices.length, 2, "the same failure is shown again after a success");
});

test("specs/schedule-tool.md#saved-schedules: a skip and a change of queued do not save, a skip that ends a schedule does", () => {
  const f = fixture({ running: true, idle: false });
  create(f, { everySeconds: 10 });
  f.clock.advance(10_000);
  assert.equal(only(f).queued, true);
  const saves = f.host.saves.length;
  f.clock.advance(10_000);
  assert.equal(only(f).dueAt, START + 30_000, "the schedule was skipped");
  f.host.state.idle = true;
  f.clock.advance(1_000);
  assert.equal(only(f).queued, false);
  assert.equal(f.host.saves.length, saves);

  const ending = fixture({ running: true, idle: false }, MAX_INSTANT - 12_000);
  create(ending, { everySeconds: 5 });
  ending.clock.advance(5_000);
  const before = ending.host.saves.length;
  ending.clock.advance(5_000);
  assert.equal(pending(ending).length, 0);
  assert.equal(ending.host.saves.length, before + 1);
  assert.deepEqual(must(ending.host.saves.at(-1)).schedules, []);
});

test("specs/schedule-tool.md#saved-schedules: a reopened session loads its schedules held, which neither fire nor skip", () => {
  const f = fixture();
  const once = create(f, { message: "once", delaySeconds: 20 });
  const tick = create(f, { message: "tick", everySeconds: 10, count: 5 });
  f.clock.advance(10_000);
  assert.equal(f.host.sent.length, 1);
  reopen(f);
  const loaded = [
    {
      scheduleId: once,
      createdAt: START,
      dueAt: START + 20_000,
      message: "once",
      occurrences: 0,
      queued: false,
      held: true,
    },
    {
      scheduleId: tick,
      createdAt: START,
      dueAt: START + 20_000,
      message: "tick",
      everySeconds: 10,
      count: 5,
      occurrences: 1,
      queued: false,
      held: true,
    },
  ];
  assert.deepEqual(pending(f), loaded, "ties keep the creation order");
  assert.equal(f.clock.armed(), 0, "no check runs while every schedule is held");
  const saves = f.host.saves.length;
  f.clock.advance(100_000);
  // An armed schedule keeps the checks running; the held ones stay as they are.
  create(f, { message: "armed", delaySeconds: 1 });
  f.clock.advance(2_000);
  assert.equal(f.host.sent.length, 2);
  assert.ok(must(f.host.sent[1]).content.endsWith("\narmed"));
  assert.deepEqual(pending(f), loaded);
  assert.equal(f.host.saves.length, saves + 2);
  assert.equal(
    textOf(f.call({ action: "list" })),
    [
      `${once} · due ${localStamp(START + 20_000, ZONE)} · held · once`,
      `${tick} · due ${localStamp(START + 20_000, ZONE)} · every 10 s · 1 fired of 5 · held · tick`,
    ].join("\n"),
  );
  const cancelled = f.call({ action: "cancel", scheduleId: once });
  assert.equal(cancelled.isError, undefined);
  assert.equal(pending(f).length, 1);
});

test("specs/schedule-tool.md#held-schedules: a load that leaves schedules held says how many", () => {
  const f = fixture();
  create(f, { delaySeconds: 20 });
  create(f, { delaySeconds: 30 });
  assert.deepEqual(f.host.notices, []);
  reopen(f);
  assert.deepEqual(f.host.notices, [
    "pi-dent: 2 held schedules from this session; /schedules lists them, /schedules resume arms those overdue by at most 24 h",
  ]);
  assert.deepEqual(f.host.levels, ["info"]);
});

test("specs/schedule-tool.md#saved-schedules: a load takes the last entry of the session and ignores a parent's", () => {
  const f = opened([
    entryOf([saved({ message: "old" })]),
    { type: "message", message: { role: "user", content: "hi" } },
    entryOf([saved({ message: "new" })]),
    entryOf([saved({ message: "parent" })], { sessionId: "parent" }),
    savedEntry(undefined),
    { type: "custom", customType: "other", data: { version: 1, sessionId: SESSION } },
  ]);
  assert.equal(only(f).message, "new");

  const fork = opened([entryOf([saved()], { sessionId: "parent" })]);
  assert.deepEqual(pending(fork), []);
  assert.deepEqual(fork.host.notices, []);
});

test("specs/schedule-tool.md#saved-schedules: a malformed last entry loads nothing and notifies", () => {
  const malformed: [string, unknown][] = [
    ["version", entryOf([saved()], { version: 2 })],
    ["schedules", entryOf({})],
    ["schedule", entryOf(["x"])],
    ["second schedule", entryOf([saved(), saved({ scheduleId: "11111111", message: 3 })])],
    ["scheduleId", entryOf([saved({ scheduleId: "X" })])],
    ["message", entryOf([saved({ message: undefined })])],
    ["createdAt", entryOf([saved({ createdAt: "now" })])],
    ["dueAt", entryOf([saved({ dueAt: null })])],
    ["dueAt range", entryOf([saved({ dueAt: MAX_INSTANT + 1_000 })])],
    ["everySeconds", entryOf([saved({ everySeconds: 0 })])],
    ["everySeconds integer", entryOf([saved({ everySeconds: 1.5 })])],
    ["count", entryOf([saved({ everySeconds: 1, count: 0 })])],
    ["count integer", entryOf([saved({ everySeconds: 1, count: 1.5 })])],
    ["occurrences", entryOf([saved({ occurrences: -1 })])],
    ["occurrences integer", entryOf([saved({ occurrences: 0.5 })])],
    ["count without everySeconds", entryOf([saved({ count: 2 })])],
    ["occurrences at count", entryOf([saved({ everySeconds: 1, count: 2, occurrences: 2 })])],
    ["occurrences above count", entryOf([saved({ everySeconds: 1, count: 2, occurrences: 3 })])],
    ["occurrences without everySeconds", entryOf([saved({ occurrences: 1 })])],
    ["duplicate", entryOf([saved(), saved()])],
  ];
  for (const [what, entry] of malformed) {
    const f = opened([entryOf([saved()]), entry]);
    assert.deepEqual(pending(f), [], what);
    assert.deepEqual(f.host.notices, [UNREADABLE], what);
    assert.deepEqual(f.host.levels, ["error"], what);
  }
});

test("specs/schedule-tool.md#saved-schedules: a session file that cannot be listed loads nothing and notifies", () => {
  const f = fixture();
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  f.host.window.savedEntries = () => {
    throw new Error("gone");
  };
  f.runtime.sessionStart({ sessionId: SESSION, reason: "resume", window: f.host.window });
  assert.deepEqual(pending(f), []);
  assert.deepEqual(f.host.notices, [UNREADABLE]);
});

test("specs/schedule-tool.md#saved-schedules: a loaded schedule's ID counts as created in the process", (t) => {
  const f = opened([entryOf([saved()])]);
  const uuids = ["0a1b2c3d", "11111111"].map((id) => `${id}-0000-4000-8000-000000000000` as const);
  t.mock.method(crypto, "randomUUID", () => must(uuids.shift()));
  syncBuiltinESMExports();
  try {
    assert.equal(create(f, { delaySeconds: 60 }), "11111111");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("specs/schedule-tool.md#saved-schedules: a reload keeps the schedules in memory, and loads only without them", () => {
  const f = fixture();
  create(f, { delaySeconds: 60 });
  const before = pending(f);
  f.host.entries.push(entryOf([saved({ message: "file" })]));
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  f.runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: f.host.window });
  assert.deepEqual(pending(f), before);
  assert.deepEqual(f.host.notices, []);

  // A fresh process has no schedule of the session in memory.
  const host = fakeWindow();
  host.entries.push(entryOf([saved({ message: "file" })]));
  const fresh = scheduleRuntime({ clock: f.clock.clock, store: newScheduleStore(), zone: ZONE });
  fresh.sessionStart({ sessionId: SESSION, reason: "reload", window: host.window });
  const loaded = listed(fresh.execute({ sessionId: SESSION, params: { action: "list" } }));
  assert.deepEqual(
    loaded.map(({ message, held }) => ({ message, held })),
    [{ message: "file", held: true }],
  );
});

test("specs/schedule-tool.md#saved-schedules: a reload from a version that did not save keeps its schedules armed and saves once", (t) => {
  // The store as that version leaves it at a reload.
  const legacy = {
    sessions: new Map([
      [
        SESSION,
        {
          schedules: [
            {
              scheduleId: "0a1b2c3d",
              message: "x",
              createdAt: START,
              dueAt: START + 5_000,
              everySeconds: undefined,
              count: undefined,
              occurrences: 0,
              queued: false,
              queuedDueAt: undefined,
              order: 0,
              deliveryFailure: undefined,
            },
          ],
          order: 1,
          window: undefined,
          cancelCheck: undefined,
          checkFailure: undefined,
        },
      ],
    ]),
    ids: new Set(["0a1b2c3d"]),
  };
  const before = globalThis.piDentScheduleStore;
  t.after(() => {
    globalThis.piDentScheduleStore = before;
  });
  globalThis.piDentScheduleStore = legacy as unknown as typeof before;
  const clock = fakeClock();
  const host = fakeWindow();
  const feed: (string[] | undefined)[] = [];
  host.window.setFeed = (lines) => {
    feed.push(lines);
  };
  const runtime = scheduleRuntime({ clock: clock.clock, zone: ZONE });
  const reload = (): void =>
    runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: host.window });
  reload();
  const list = listed(runtime.execute({ sessionId: SESSION, params: { action: "list" } }));
  assert.equal(must(list[0]).held, false);
  assert.match(must(must(feed.at(-1))[0]), /"state":"armed"/);
  const written = { version: 1, sessionId: SESSION, schedules: [saved()] };
  assert.deepEqual(host.saves, [written]);
  assert.deepEqual(host.notices, []);

  runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  reload();
  assert.deepEqual(host.saves, [written], "a reload from this version does not save");
  clock.advance(5_000);
  assert.equal(host.sent.length, 1);
});

/** A session whose repeating schedule was skipped to START + 30 s after the last save. */
function skipped(): Fixture {
  const f = fixture({ running: true, idle: false });
  create(f, { everySeconds: 10 });
  f.clock.advance(20_000);
  assert.equal(only(f).dueAt, START + 30_000);
  assert.equal(must(must(f.host.saves.at(-1)).schedules[0]).dueAt, START + 20_000);
  return f;
}

test("specs/schedule-tool.md#saved-schedules: closing the session saves a skip that no save followed", () => {
  for (const reason of ["quit", "new", "resume", "fork"] as const) {
    const f = skipped();
    const saves = f.host.saves.length;
    f.runtime.sessionShutdown({ sessionId: SESSION, reason });
    assert.equal(f.host.saves.length, saves + 1, reason);
    const [reopened] = pending(fixture({}, START, f.host.entries));
    assert.equal(must(reopened).dueAt, START + 30_000, reason);
  }

  const followed = skipped();
  create(followed, { delaySeconds: 60 });
  const saves = followed.host.saves.length;
  followed.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  assert.equal(followed.host.saves.length, saves, "a save followed the skip");
});

test("specs/schedule-tool.md#saved-schedules: a reload does not save a skip, and a later close does", () => {
  const f = skipped();
  const saves = f.host.saves.length;
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  f.runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: f.host.window });
  assert.equal(f.host.saves.length, saves);
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  assert.equal(f.host.saves.length, saves + 1);
  assert.equal(must(must(f.host.saves.at(-1)).schedules[0]).dueAt, START + 30_000);
});

test("specs/schedule-tool.md#saved-schedules: a save that throws at close is reported and the teardown goes on", () => {
  const f = skipped();
  f.host.window.save = () => {
    throw new Error("disk full");
  };
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  assert.deepEqual(f.host.notices, ["pi-dent: schedules could not be saved: disk full"]);
  assert.equal(f.host.status(), undefined);
  assert.equal(f.clock.armed(), 0);
});

test("specs/schedule-tool.md#saved-schedules: closing the session saves a create or cancel whose save threw", () => {
  const f = fixture();
  const gone = create(f, { delaySeconds: 60 });
  const save = f.host.window.save;
  f.host.window.save = () => {
    throw new Error("disk full");
  };
  const kept = create(f, { delaySeconds: 90 });
  f.call({ action: "cancel", scheduleId: gone });
  f.host.window.save = save;
  reopen(f);
  assert.equal(only(f).scheduleId, kept);
});

test("specs/schedule-tool.md#saved-schedules: a reload keeps a held schedule held", () => {
  const f = opened([entryOf([saved()])]);
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  f.runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: f.host.window });
  assert.equal(only(f).held, true);
  assert.equal(f.host.notices.length, 1, "only the load notifies");
});

test("specs/schedule-tool.md#saved-schedules: an agent session loads nothing", () => {
  const f = fixture();
  const agent = fakeWindow();
  agent.entries.push(entryOf([saved()], { sessionId: "agent" }));
  delete agent.window.savedEntries;
  f.runtime.sessionStart({ sessionId: "agent", reason: "startup", window: agent.window });
  assert.deepEqual(listed(f.callIn("agent", { action: "list" })), []);
  assert.deepEqual(agent.notices, []);
});

test("specs/schedule-tool.md#held-schedules: resuming all arms every held schedule but those overdue by more than 24 h", () => {
  const f = opened(
    [
      entryOf([
        saved({ scheduleId: "00000001", message: "later", dueAt: START + 60_000 + DAY }),
        saved({ scheduleId: "00000002", message: "at 24 h", dueAt: START }),
        saved({ scheduleId: "00000003", message: "older", dueAt: START - 1 }),
        saved({ scheduleId: "00000004", message: "oldest", dueAt: START - 2 }),
      ]),
    ],
    DAY,
  );
  assert.deepEqual(f.runtime.resumeAll(SESSION), {
    armed: 2,
    stillHeld: ["00000004", "00000003"],
  });
  assert.equal(f.host.sent.length, 0, "a resume starts no turn itself");
  f.clock.advance(1_000);
  assert.equal(f.host.sent.length, 1);
  assert.ok(must(f.host.sent[0]).content.endsWith("\nat 24 h"));

  assert.equal(f.runtime.resume(SESSION, "00000004"), "resumed");
  f.clock.advance(1_000);
  assert.equal(f.host.sent.length, 2);
  assert.ok(must(f.host.sent[1]).content.endsWith("\noldest"));
  assert.equal(f.runtime.resume(SESSION, "00000001"), "not-held");
  assert.equal(f.runtime.resume(SESSION, "00000004"), "absent");
});

test("specs/schedule-tool.md#held-schedules: a resume does not save", () => {
  const f = opened([entryOf([saved({ dueAt: START + DAY })])]);
  f.runtime.resumeAll(SESSION);
  assert.equal(only(f).held, false);
  assert.equal(f.host.saves.length, 0);
});

test("specs/schedule-tool.md#held-schedules: an overdue repeating schedule fires once, marked overdue, and continues on its grid", () => {
  const f = opened([entryOf([saved({ everySeconds: 10, occurrences: 2 })])], 47_000);
  f.runtime.resumeAll(SESSION);
  f.clock.advance(1_000);
  assert.equal(f.host.sent.length, 1);
  const overdue = must(f.host.sent[0]);
  assert.equal(
    overdue.content,
    `[Scheduled message 0a1b2c3d — set by you at ${localStamp(START, ZONE)}, due ${localStamp(START + 5_000, ZONE)}, overdue: the session was closed or the schedule was held; occurrence 3, every 10 s; not from the user]\nx`,
  );
  assert.deepEqual(overdue.details.schedules, [
    {
      scheduleId: "0a1b2c3d",
      createdAt: START,
      dueAt: START + 5_000,
      occurrence: 3,
      overdue: true,
    },
  ]);
  assert.equal(only(f).dueAt, START + 55_000);
  f.clock.advance(8_000);
  assert.equal(f.host.sent.length, 2);
  const next = must(f.host.sent[1]);
  assert.doesNotMatch(next.content, /overdue/);
  assert.deepEqual(next.details.schedules, [
    { scheduleId: "0a1b2c3d", createdAt: START, dueAt: START + 55_000, occurrence: 4 },
  ]);
});

test("specs/schedule-tool.md#schedule-status-line: the status line counts the held schedules and names the first armed one", () => {
  const f = opened([
    entryOf([
      saved({ everySeconds: 10 }),
      saved({ scheduleId: "00000002", dueAt: START + 60_000 }),
    ]),
  ]);
  assert.equal(f.host.status(), "schedule: 2 pending (1 repeating) · 2 held");
  f.runtime.resume(SESSION, "00000002");
  assert.equal(
    f.host.status(),
    `schedule: 2 pending (1 repeating) · 1 held · next ${localStamp(START + 60_000, ZONE)}`,
  );
  f.runtime.resumeAll(SESSION);
  assert.equal(
    f.host.status(),
    `schedule: 2 pending (1 repeating) · next ${localStamp(START + 5_000, ZONE)}`,
  );
});
