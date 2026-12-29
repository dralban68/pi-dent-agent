import assert from "node:assert/strict";
import test from "node:test";
import { SESSION, START, fixture, inserted, listed, type Fixture, type Flags } from "./harness.ts";
import { must } from "../support/must.ts";

/** A session whose feed is announced, with every value its widget was set to. */
function announced(flags: Partial<Flags> = {}) {
  const f = fixture(flags);
  const widget: (string[] | undefined)[] = [];
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  f.host.window.setFeed = (lines) => {
    widget.push(lines);
  };
  f.runtime.sessionStart({ sessionId: SESSION, reason: "startup", window: f.host.window });
  return { ...f, widget };
}

function create(f: Fixture, params: Record<string, unknown>): string {
  const id = f.call({ action: "create", message: "x", ...params }).details.scheduleId;
  if (typeof id !== "string") throw new Error("the result holds no schedule ID");
  return id;
}

/** The feed object of the last widget value. */
function feedOf(widget: readonly (string[] | undefined)[]): {
  piDent: string;
  schedules: Record<string, unknown>[];
} {
  const lines = must(widget.at(-1));
  assert.equal(lines.length, 1);
  return JSON.parse(must(lines[0]));
}

test("specs/schedule-tool.md#schedule-feed: the widget carries every pending schedule in order", () => {
  const f = announced();
  assert.deepEqual(f.widget, [], "the widget is not set with no pending schedule");
  const once = create(f, { message: "once\nmore", delaySeconds: 60 });
  const tick = create(f, { message: "tick", everySeconds: 10, count: 3 });
  assert.equal(f.widget.length, 2);
  assert.deepEqual(feedOf(f.widget), {
    piDent: "schedules/1",
    schedules: [
      {
        scheduleId: tick,
        message: "tick",
        createdAt: START,
        dueAt: START + 10_000,
        everySeconds: 10,
        count: 3,
        occurrences: 0,
        queued: false,
        state: "armed",
      },
      {
        scheduleId: once,
        message: "once\nmore",
        createdAt: START,
        dueAt: START + 60_000,
        occurrences: 0,
        queued: false,
        state: "armed",
      },
    ],
  });
});

test("specs/schedule-tool.md#schedule-feed: the widget is set only on a changed text, and cleared when the last schedule ends", () => {
  const f = announced({ running: true, idle: false });
  create(f, { everySeconds: 10, count: 2 });
  assert.equal(f.widget.length, 1);
  f.clock.advance(9_000);
  assert.equal(f.widget.length, 1, "checks without a change set nothing");
  f.clock.advance(1_000);
  assert.equal(f.widget.length, 2);
  assert.deepEqual(
    feedOf(f.widget).schedules.map(({ occurrences, queued }) => ({ occurrences, queued })),
    [{ occurrences: 1, queued: true }],
  );
  f.runtime.messageStarted({ sessionId: SESSION, message: inserted(must(f.host.sent[0])) });
  assert.equal(f.widget.length, 3, "the insertion is shown at once");
  assert.equal(must(feedOf(f.widget).schedules[0]).queued, false);
  f.runtime.messageStarted({ sessionId: SESSION, message: { role: "user", content: "hi" } });
  f.clock.advance(1_000);
  assert.equal(f.widget.length, 3);
  f.clock.advance(9_000);
  assert.equal(f.host.sent.length, 2);
  assert.equal(f.widget.length, 4);
  assert.equal(f.widget.at(-1), undefined);
  f.clock.advance(5_000);
  assert.equal(f.widget.length, 4);
});

test("specs/schedule-tool.md#schedule-feed: every shutdown clears the widget, and the next start sets it again", () => {
  const f = announced();
  create(f, { delaySeconds: 60 });
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "reload" });
  assert.equal(f.widget.length, 2);
  assert.equal(f.widget.at(-1), undefined);
  f.runtime.sessionStart({ sessionId: SESSION, reason: "reload", window: f.host.window });
  assert.equal(must(feedOf(f.widget).schedules[0]).state, "armed");
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  assert.equal(f.widget.length, 4);
  assert.equal(f.widget.at(-1), undefined);

  // A load sets the widget with the held schedule, and a resume changes its state.
  f.runtime.sessionStart({ sessionId: SESSION, reason: "resume", window: f.host.window });
  assert.equal(must(feedOf(f.widget).schedules[0]).state, "held");
  f.runtime.resumeAll(SESSION);
  assert.equal(must(feedOf(f.widget).schedules[0]).state, "armed");
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
});

test("specs/schedule-tool.md#held-schedules: a load shows no notification while the feed is announced", () => {
  const f = announced();
  create(f, { delaySeconds: 60 });
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  f.runtime.sessionStart({ sessionId: SESSION, reason: "resume", window: f.host.window });
  assert.equal(must(feedOf(f.widget).schedules[0]).state, "held");
  assert.deepEqual(f.host.notices, []);
});

test("specs/schedule-tool.md#schedule-feed: a widget that fails reports nothing and does not stop firing", () => {
  const f = announced();
  f.host.window.setFeed = () => {
    throw new Error("the client is gone");
  };
  f.host.state.running = true;
  f.host.state.idle = false;
  create(f, { everySeconds: 10 });
  f.clock.advance(10_000);
  assert.equal(f.host.sent.length, 1);
  f.runtime.messageStarted({ sessionId: SESSION, message: inserted(must(f.host.sent[0])) });
  assert.equal(must(listed(f.call({ action: "list" }))[0]).queued, false);
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  assert.deepEqual(f.host.notices, []);
});
