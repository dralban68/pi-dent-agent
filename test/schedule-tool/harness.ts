import assert from "node:assert/strict";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "../../lib/engine.ts";
import { SCHEDULES_ENTRY_TYPE, type SavedSchedules } from "../../lib/schedule-save.ts";
import type { ScheduledMessage } from "../../lib/schedule-text.ts";
import {
  makeScheduleTool,
  newScheduleStore,
  scheduleRuntime,
  type ScheduleClock,
  type ScheduleRuntime,
  type ScheduleToolParams,
  type ScheduleWindow,
} from "../../lib/schedule-tool.ts";
import { must } from "../support/must.ts";

export const SESSION = "session-1";
export const START = 1_700_000_000_000;
/** The local zone every fixture runtime renders in (specs/billing.md#billing-text). */
export const ZONE = "UTC";

interface Timer {
  at: number;
  tick: () => void;
  cancelled: boolean;
}

/** An injected clock and timer: time moves only when a test advances it. */
export function fakeClock(start = START) {
  let now = start;
  const timers: Timer[] = [];
  const clock: ScheduleClock = {
    now: () => now,
    after(ms, tick) {
      const timer: Timer = { at: now + ms, tick, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  function advance(ms: number): void {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= target);
      if (due.length === 0) break;
      const next = must(due.reduce((left, right) => (right.at < left.at ? right : left)));
      timers.splice(timers.indexOf(next), 1);
      if (next.at > now) now = next.at;
      next.tick();
    }
    if (target > now) now = target;
  }
  return {
    clock,
    advance,
    now: () => now,
    armed: () => timers.filter((t) => !t.cancelled).length,
    /** The delay until the earliest armed timer fires, or none. */
    nextDelay: (): number | undefined => {
      const armed = timers.filter((timer) => !timer.cancelled);
      if (armed.length === 0) return undefined;
      return Math.min(...armed.map((timer) => timer.at)) - now;
    },
  };
}

export interface Flags {
  running: boolean;
  idle: boolean;
  interactive: boolean;
}

/** The entry the host appends for one save (specs/schedule-tool.md#saved-schedules). */
export function savedEntry(data: unknown): unknown {
  return { type: "custom", customType: SCHEDULES_ENTRY_TYPE, data };
}

/**
 * An injected session window: it records hand-offs, saves, status lines, and notifications.
 * `entries` stands for the session file: a save appends to it, and a load reads it.
 */
export function fakeWindow(flags: Partial<Flags> = {}) {
  const state: Flags = { running: false, idle: true, interactive: true, ...flags };
  const sent: ScheduledMessage[] = [];
  const statuses: (string | undefined)[] = [];
  const notices: string[] = [];
  const levels: string[] = [];
  const saves: SavedSchedules[] = [];
  const entries: unknown[] = [];
  /** The saves and hand-offs in the order they were made. */
  const calls: ("save" | "send")[] = [];
  const window: ScheduleWindow = {
    send: (message) => {
      calls.push("send");
      sent.push(message);
    },
    save: (data) => {
      calls.push("save");
      const written = structuredClone(data);
      saves.push(written);
      entries.push(savedEntry(written));
    },
    savedEntries: () => entries,
    setStatus: (text) => {
      statuses.push(text);
    },
    notify: (text, level) => {
      notices.push(text);
      levels.push(level);
    },
    get interactive() {
      return state.interactive;
    },
    isRunning: () => state.running,
    isIdle: () => state.idle,
  };
  const status = (): string | undefined => statuses.at(-1);
  return { window, state, sent, statuses, notices, levels, saves, entries, calls, status };
}

/** A fresh process, with a session opened from a session file that holds the given entries. */
export function fixture(
  flags: Partial<Flags> = {},
  start = START,
  entries: readonly unknown[] = [],
) {
  const clock = fakeClock(start);
  const runtime: ScheduleRuntime = scheduleRuntime({
    clock: clock.clock,
    store: newScheduleStore(),
    zone: ZONE,
  });
  const host = fakeWindow(flags);
  host.entries.push(...entries);
  runtime.sessionStart({ sessionId: SESSION, reason: "startup", window: host.window });
  const tool = makeScheduleTool(runtime);
  const call = (params: Record<string, unknown>): ToolResult =>
    runtime.execute({ sessionId: SESSION, params: params as ScheduleToolParams });
  const callIn = (sessionId: string, params: Record<string, unknown>): ToolResult =>
    runtime.execute({ sessionId, params: params as ScheduleToolParams });
  return { clock, runtime, host, tool, call, callIn };
}

export type Fixture = ReturnType<typeof fixture>;

/** Closes the session and opens it again from its session file. */
export function reopen(f: Fixture): void {
  f.runtime.sessionShutdown({ sessionId: SESSION, reason: "quit" });
  f.runtime.sessionStart({ sessionId: SESSION, reason: "resume", window: f.host.window });
}

/** The agent message the host builds from a hand-off, for `message_start`. */
export function inserted(message: ScheduledMessage) {
  return {
    role: "custom",
    customType: message.customType,
    content: message.content,
    display: message.display,
    details: message.details,
    timestamp: 0,
  };
}

/** A tool context that reports the session ID a call arrives in. */
export function toolContext(sessionId = SESSION): ExtensionToolContext {
  return { sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

/** The single text block of a result. */
export function textOf(result: ToolResult): string {
  assert.equal(result.content.length, 1);
  const block = must(result.content[0]);
  assert.equal(block.type, "text");
  if (block.type !== "text") throw new Error("the result holds no text");
  return block.text;
}

/** The details of a `list` result. */
export function listed(result: ToolResult): Record<string, unknown>[] {
  const details = result.details.schedules;
  assert.ok(Array.isArray(details));
  return details as Record<string, unknown>[];
}
