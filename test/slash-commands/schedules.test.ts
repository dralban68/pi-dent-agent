import assert from "node:assert/strict";
import test from "node:test";
import { runSchedulesCommand, type SchedulesContext } from "../../lib/schedule-command.ts";
import {
  SESSION,
  START,
  fixture,
  listed,
  savedEntry,
  textOf,
  type Fixture,
} from "../schedule-tool/harness.ts";

const DAY = 86_400_000;
const USAGE = "Usage: /schedules [resume [<scheduleId>] | cancel <scheduleId>]";

/** A session that loaded one held schedule per due time, with the IDs 00000001, 00000002, …. */
function held(...dueAts: number[]): Fixture {
  const f = fixture();
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  f.host.entries.push(
    savedEntry({
      version: 1,
      sessionId: SESSION,
      schedules: dueAts.map((dueAt, index) => ({
        scheduleId: `0000000${index + 1}`,
        message: "x",
        createdAt: START - 3 * DAY,
        dueAt,
        occurrences: 0,
      })),
    }),
  );
  f.runtime.sessionStart({ sessionId: SESSION, reason: "resume", window: f.host.window });
  return f;
}

/** Runs the command and returns its one notification. */
function run(
  f: Fixture,
  args: string,
  host: Partial<Pick<SchedulesContext, "hasUI" | "mode">> = {},
): [string, string | undefined] {
  const notices: [string, string | undefined][] = [];
  runSchedulesCommand(args, f.runtime, {
    hasUI: true,
    mode: "rpc",
    ...host,
    ui: { notify: (text, level) => notices.push([text, level]) },
    sessionManager: { getSessionId: () => SESSION },
  });
  assert.equal(notices.length, 1);
  return notices[0] ?? ["", undefined];
}

function states(f: Fixture): Record<string, unknown> {
  return Object.fromEntries(
    listed(f.call({ action: "list" })).map((schedule) => [
      String(schedule.scheduleId),
      schedule.held,
    ]),
  );
}

test("specs/slash-commands.md#schedules: without arguments the command shows the list text", () => {
  const f = held(START + 60_000, START + 30_000);
  const text = textOf(f.call({ action: "list" }));
  assert.match(text, /^00000002 .* · held · x\n00000001 /);
  assert.deepEqual(run(f, ""), [text, "info"]);
  assert.deepEqual(run(f, "  ", { mode: "tui" }), [text, "info"]);
  assert.deepEqual(run(fixture(), ""), ["(no pending schedules)", "info"]);
});

test("specs/slash-commands.md#schedules: resume arms the held schedules and names those it leaves held", () => {
  const f = held(START + 60_000, START - DAY - 1, START - DAY - 2, START - DAY);
  assert.deepEqual(run(f, "resume"), [
    "2 schedules resumed. Still held, overdue by more than 24 h: 00000003, 00000002; /schedules resume <scheduleId> arms one.",
    "info",
  ]);
  assert.deepEqual(states(f), {
    "00000001": false,
    "00000002": true,
    "00000003": true,
    "00000004": false,
  });
  assert.equal(f.host.sent.length, 0, "the command itself starts no turn");

  const recent = held(START + 60_000);
  assert.deepEqual(run(recent, " resume "), ["1 schedules resumed.", "info"]);
  assert.deepEqual(run(recent, "resume"), ["0 schedules resumed.", "info"]);
});

test("specs/slash-commands.md#schedules: resume with an ID arms that schedule, whatever its due time", () => {
  const f = held(START + 60_000, START - 2 * DAY);
  assert.deepEqual(run(f, "resume 00000002"), ["Schedule 00000002 resumed.", "info"]);
  assert.deepEqual(states(f), { "00000001": true, "00000002": false });
  assert.deepEqual(run(f, "resume 00000002"), ["Schedule 00000002 is not held.", "info"]);
  assert.deepEqual(run(f, "resume nope"), ['No pending schedule "nope".', "error"]);
  assert.deepEqual(states(f), { "00000001": true, "00000002": false });
});

test("specs/slash-commands.md#schedules: cancel ends the schedule as the action does", () => {
  const f = held(START + 60_000, START + 30_000);
  assert.deepEqual(run(f, "cancel 00000001"), ["Schedule 00000001 cancelled.", "info"]);
  assert.deepEqual(states(f), { "00000002": true });
  assert.equal(f.host.saves.length, 1);
  assert.deepEqual(run(f, "cancel 00000001"), ['No pending schedule "00000001".', "error"]);
});

test("specs/slash-commands.md#schedules: any other arguments show the usage and change nothing", () => {
  const f = held(START + 60_000);
  for (const args of ["cancel", "list", "resume 00000001 x", "cancel 00000001 x", "Resume"]) {
    assert.deepEqual(run(f, args), [USAGE, "error"], args);
  }
  assert.deepEqual(states(f), { "00000001": true });
});

test("specs/slash-commands.md#schedules: while the session is closing the command fails and changes nothing", () => {
  const f = held(START + 60_000);
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  for (const args of ["", "resume", "resume 00000001", "cancel 00000001"]) {
    assert.throws(() => run(f, args), {
      message: "/schedules is unavailable: the session is closing.",
    });
  }
  f.runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: f.host.window });
  assert.deepEqual(states(f), { "00000001": true });
});

test("specs/slash-commands.md#schedules: without a UI or outside tui and rpc the command fails", () => {
  const f = held(START + 60_000);
  for (const host of [
    { mode: "print" },
    { mode: "json" },
    { mode: "tui", hasUI: false },
    { mode: "rpc", hasUI: false },
  ] as const) {
    assert.throws(() => run(f, "resume", host), {
      message: "/schedules needs the tui or rpc mode.",
    });
  }
  assert.deepEqual(states(f), { "00000001": true });
});
