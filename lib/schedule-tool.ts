/**
 * The `Schedule` tool (specs/schedule-tool.md): schedules kept in the memory of the
 * process, keyed by session ID (specs/schedule-tool.md#lifecycle), saved in the session file
 * (specs/schedule-tool.md#saved-schedules), fired into the session that created them
 * (specs/schedule-tool.md#firing), plus the lifecycle calls the extension's handlers make.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { ToolResult } from "./engine.ts";
import {
  gridAfter,
  planFiring,
  schedulesAfter,
  type FiringPlan,
  type PlannedFiring,
} from "./schedule-firing.ts";
import { startScheduleFeed, type ScheduleFeed } from "./schedule-feed.ts";
import { armUnsaved, loadSchedules, savedSchedules, type SavedSchedules } from "./schedule-save.ts";
import { newSchedule, orderedSchedules, scheduleRecord, type Schedule } from "./schedule-state.ts";
import {
  SCHEDULE_CUSTOM_TYPE,
  createRepeat,
  listLine,
  scheduledMessage,
  statusText,
  type ScheduledMessage,
  type ScheduledOccurrence,
} from "./schedule-text.ts";
import { MAX_INSTANT, localStamp, parseDateTime } from "./schedule-time.ts";
import { errorMessage, getOrCreate, isPlainObject, shortUuid } from "./util.ts";

/**
 * Checks run at most this far apart (specs/schedule-tool.md#checks): half the bound, so the next check is armed
 * before a whole interval can pass while the previous one runs.
 */
const CHECK_INTERVAL_MS = 500;
/** The wait after a failed hand-off (specs/schedule-tool.md#insertion). */
const RETRY_AFTER_MS = 60_000;
/** Resuming all leaves a schedule overdue by more than this held (specs/schedule-tool.md#held-schedules). */
const RESUME_ALL_OVERDUE_MS = 86_400_000;
/** The `setStatus` key of specs/schedule-tool.md#schedule-status-line. */
export const SCHEDULE_TOOL_NAME = "Schedule";

export const SCHEDULE_UNAVAILABLE_TEXT =
  "Schedule is unavailable: this is an agent session with no user input.";

export const SCHEDULE_STATUS_KEY = "pi-dent-schedule";

export const SCHEDULE_ACTIONS = ["create", "list", "cancel"] as const;

type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

// specs/schedule-tool.md#parameter-schema: every field but `action` is optional, and a null value counts as
// absent, so a null passes the schema and the checks treat it as absent.
export const scheduleParameterSchema = Type.Object(
  {
    action: StringEnum(SCHEDULE_ACTIONS, {
      description: "The operation to perform.",
    }),
    message: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description: "Required for create: the text to insert when due, kept verbatim.",
      }),
    ),
    delaySeconds: Type.Optional(
      Type.Union([Type.Number(), Type.Null()], {
        description:
          "For create only (exclusive with at; create requires at least one of delaySeconds, at, or everySeconds). First due time as a delay from the call, in seconds: a positive integer.",
      }),
    ),
    at: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description:
          "For create only (exclusive with delaySeconds; create requires at least one of delaySeconds, at, or everySeconds). First due time as an RFC 3339 date-time with a time-zone offset.",
      }),
    ),
    everySeconds: Type.Optional(
      Type.Union([Type.Number(), Type.Null()], {
        description:
          "For create only (create requires at least one of delaySeconds, at, or everySeconds). Makes the schedule repeating: the interval between due times, in seconds: a positive integer.",
      }),
    ),
    count: Type.Optional(
      Type.Union([Type.Number(), Type.Null()], {
        description:
          "For create with everySeconds only: the number of occurrences after which the schedule ends: a positive integer.",
      }),
    ),
    scheduleId: Type.Optional(
      Type.Union([Type.String(), Type.Null()], {
        description: "Required for cancel: the schedule ID returned by create.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type ScheduleToolParams = Static<typeof scheduleParameterSchema>;

export interface ScheduleWindow {
  /** Hands one scheduled message to the host `sendMessage` API (specs/schedule-tool.md#insertion). */
  send(message: ScheduledMessage): void;
  /** Appends one entry with the saved schedules to the session file (specs/schedule-tool.md#saved-schedules). */
  save(data: SavedSchedules): void;
  /** All entries of the session file, in a user session only (specs/schedule-tool.md#saved-schedules). */
  savedEntries?(): readonly unknown[];
  /** Sets the status line, or clears it with `undefined` (specs/schedule-tool.md#schedule-status-line). */
  setStatus(text: string | undefined): void;
  /** Sets or clears the feed's widget, only while the feed is announced (specs/schedule-tool.md#schedule-feed). */
  setFeed?(lines: string[] | undefined): void;
  /** Shows a notification to the user (specs/schedule-tool.md#insertion and specs/schedule-tool.md#schedule-status-line), through the host `notify` API. */
  notify?(text: string, level: "info" | "error"): void;
  interactive: boolean;
  /** Whether an agent run is in progress (specs/schedule-tool.md#firing). */
  isRunning(): boolean;
  /** Whether the session is idle (specs/schedule-tool.md#firing). */
  isIdle(): boolean;
}

export interface ScheduleClock {
  now(): number;
  after(ms: number, tick: () => void): () => void;
}

interface ScheduleSession {
  schedules: Schedule[];
  /** The creation order of its next schedule (specs/schedule-tool.md#schedule). */
  order: number;
  window: ScheduleWindow | undefined;
  /** Saves the given schedules as the session's (specs/schedule-tool.md#saved-schedules), while it has a window. */
  save: ((schedules: readonly Schedule[]) => void) | undefined;
  /** Whether no save followed the last skip (specs/schedule-tool.md#saved-schedules). */
  skipUnsaved: boolean;
  /** specs/schedule-tool.md#schedule-feed */
  feed: ScheduleFeed | undefined;
  cancelCheck: (() => void) | undefined;
  /** The `<error>` of the last check failure shown (specs/schedule-tool.md#schedule-status-line), so it is not repeated. */
  checkFailure: string | undefined;
}

/** The schedules of every session of the process (specs/schedule-tool.md#lifecycle). */
export interface ScheduleStore {
  sessions: Map<string, ScheduleSession>;
  /** The schedule IDs created in this process, so they stay unique (specs/schedule-tool.md#schedule). */
  ids: Set<string>;
}

type ScheduleStartReason = "startup" | "reload" | "new" | "resume" | "fork";
type ScheduleShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

/** What resuming all held schedules did (specs/slash-commands.md#schedules). */
interface ResumedAll {
  armed: number;
  stillHeld: string[];
}

export interface ScheduleRuntime {
  clock: ScheduleClock;
  store: ScheduleStore;
  /** `session_start`: adopt the window and resume checking (specs/schedule-tool.md#lifecycle). */
  sessionStart(options: {
    sessionId: string;
    reason: ScheduleStartReason;
    window: ScheduleWindow;
  }): void;
  /** `session_shutdown`: stop checking, and keep the schedules only for a reload (specs/schedule-tool.md#lifecycle). */
  sessionShutdown(options: { sessionId: string; reason: ScheduleShutdownReason }): void;
  /** `message_start`: the host inserted a scheduled message, or started someone else's (specs/schedule-tool.md#insertion). */
  messageStarted(options: { sessionId: string; message: unknown }): void;
  /** Resumes all held schedules (specs/schedule-tool.md#held-schedules). */
  resumeAll(sessionId: string): ResumedAll;
  /** Resumes one schedule by its ID (specs/schedule-tool.md#held-schedules). */
  resume(sessionId: string, scheduleId: string): "resumed" | "not-held" | "absent";
  /** One `Schedule` call of the session (specs/schedule-tool.md#validation, specs/schedule-tool.md#activation, and specs/schedule-tool.md#actions). */
  execute(options: {
    sessionId: string;
    params: ScheduleToolParams;
    hasUI?: boolean | undefined;
  }): ToolResult;
}

declare global {
  // Why: the extension module is evaluated again on every reload; this store is not.
  var piDentScheduleStore: ScheduleStore | undefined;
}

export function newScheduleStore(): ScheduleStore {
  return { sessions: new Map(), ids: new Set() };
}

function processStore(): ScheduleStore {
  const existing = globalThis.piDentScheduleStore;
  if (existing !== undefined) return existing;
  const store = newScheduleStore();
  globalThis.piDentScheduleStore = store;
  return store;
}

const systemClock: ScheduleClock = {
  now: () => Date.now(),
  after(ms, tick) {
    const timer = setTimeout(tick, ms);
    return () => clearTimeout(timer);
  },
};

function isPresent(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function millisecondsOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  return value;
}

/** A positive integer (specs/schedule-tool.md#parameter-schema), or undefined when the value is not one. */
function positiveIntegerOf(value: unknown): number | undefined {
  if (typeof value !== "number") return;
  return Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** The first due time of specs/schedule-tool.md#schedule. */
function firstDueAt(
  createdAt: number,
  delaySeconds: number | undefined,
  at: number | undefined,
  everySeconds: number | undefined,
): number {
  if (delaySeconds !== undefined) return createdAt + delaySeconds * 1000;
  if (at !== undefined) return Math.max(at, createdAt);
  return everySeconds === undefined ? createdAt : createdAt + everySeconds * 1000;
}

function textError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: {}, isError: true };
}

/** The schedules a message carries in its `details`, if it is a scheduled message (specs/schedule-tool.md#insertion). */
function carriedOccurrences(message: unknown): ScheduledOccurrence[] {
  if (!isPlainObject(message)) return [];
  if (message.role !== "custom" || message.customType !== SCHEDULE_CUSTOM_TYPE) return [];
  if (!isPlainObject(message.details)) return [];
  const entries = message.details.schedules;
  if (!Array.isArray(entries)) return [];
  const found: ScheduledOccurrence[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const scheduleId = textOf(entry.scheduleId);
    const createdAt = millisecondsOf(entry.createdAt);
    const dueAt = millisecondsOf(entry.dueAt);
    if (scheduleId === undefined || createdAt === undefined || dueAt === undefined) continue;
    found.push({ scheduleId, createdAt, dueAt });
  }
  return found;
}

const FIELD_ORDER = [
  "message",
  "delaySeconds",
  "at",
  "everySeconds",
  "count",
  "scheduleId",
] as const;

const ACCEPTED_FIELDS: Readonly<Record<ScheduleAction, readonly string[]>> = {
  create: ["message", "delaySeconds", "at", "everySeconds", "count"],
  list: [],
  cancel: ["scheduleId"],
};

function fieldValue(params: ScheduleToolParams, field: string): unknown {
  const record: Record<string, unknown> = isPlainObject(params) ? params : {};
  return record[field];
}

function actionOf(params: ScheduleToolParams): ScheduleAction | undefined {
  return SCHEDULE_ACTIONS.find((candidate) => candidate === params.action);
}

// oxlint-disable-next-line max-lines-per-function -- accepted size debt: schedule runtime closure
export function scheduleRuntime(settings: {
  clock?: ScheduleClock;
  store?: ScheduleStore;
  zone: string;
}): ScheduleRuntime {
  const clock = settings.clock ?? systemClock;
  const store = settings.store ?? processStore();
  // Read once where the extension instance reads it (specs/billing.md#billing-text).
  const zone = settings.zone;

  function sessionOf(sessionId: string): ScheduleSession {
    return getOrCreate(store.sessions, sessionId, () => ({
      schedules: [],
      order: 0,
      window: undefined,
      save: undefined,
      skipUnsaved: false,
      feed: undefined,
      cancelCheck: undefined,
      checkFailure: undefined,
    }));
  }

  /** specs/schedule-tool.md#schedule-feed, which never throws, then specs/schedule-tool.md#schedule-status-line. */
  function updateStatus(session: ScheduleSession): void {
    session.feed?.sync(session.schedules);
    const window = session.window;
    if (window === undefined || !window.interactive) return;
    window.setStatus(statusText(session.schedules, zone));
  }

  /**
   * Shows one notification to the user (specs/schedule-tool.md#insertion and specs/schedule-tool.md#schedule-status-line). A host whose `notify` API throws
   * has no channel left: the call or check carries on and no failure is reported (specs/schedule-tool.md#schedule-status-line).
   */
  function notifyUser(
    session: ScheduleSession,
    text: string,
    level: "info" | "error" = "error",
  ): void {
    try {
      session.window?.notify?.(text, level);
      // ast-grep-ignore: no-empty-catch -- specs/schedule-tool.md#schedule-status-line
    } catch {
      // specs/schedule-tool.md#schedule-status-line: the report channel itself failed.
    }
  }

  /** Saves outside a hand-off: a failure leaves the change in place (specs/schedule-tool.md#saved-schedules). */
  function save(session: ScheduleSession): void {
    try {
      session.save?.(session.schedules);
    } catch (error) {
      notifyUser(session, `pi-dent: schedules could not be saved: ${errorMessage(error)}`);
    }
  }

  function removeSchedule(session: ScheduleSession, schedule: Schedule): void {
    const index = session.schedules.indexOf(schedule);
    if (index >= 0) session.schedules.splice(index, 1);
  }

  function stopCheck(session: ScheduleSession): void {
    const cancel = session.cancelCheck;
    session.cancelCheck = undefined;
    if (cancel !== undefined) cancel();
  }

  /** Arms the next check, unless one is armed or no schedule is (specs/schedule-tool.md#checks). */
  function scheduleCheck(session: ScheduleSession, delayMs = CHECK_INTERVAL_MS): void {
    if (session.cancelCheck !== undefined || session.window === undefined) return;
    if (session.schedules.every((schedule) => schedule.held)) return;
    session.cancelCheck = clock.after(delayMs, () => check(session));
  }

  function check(session: ScheduleSession): void {
    session.cancelCheck = undefined;
    try {
      runCheck(session);
      session.checkFailure = undefined;
    } catch (error) {
      // specs/schedule-tool.md#schedule-status-line: a host query that throws leaves the schedules
      // untouched; the next check reads the live window again.
      reportCheckFailure(session, error);
    }
    try {
      updateStatus(session);
      // ast-grep-ignore: no-empty-catch -- specs/schedule-tool.md#schedule-status-line
    } catch {
      // specs/schedule-tool.md#schedule-status-line: at a check, no failure is reported when the host `setStatus` API throws.
    } finally {
      scheduleCheck(session);
    }
  }

  /** specs/schedule-tool.md#schedule-status-line: one notification per distinct check failure, and none for a repeated `<error>`. */
  function reportCheckFailure(session: ScheduleSession, error: unknown): void {
    const failure = errorMessage(error);
    if (session.checkFailure === failure) return;
    session.checkFailure = failure;
    notifyUser(session, `pi-dent: schedule check failed: ${failure}`);
  }

  /** Fires and skips the due schedules of specs/schedule-tool.md#checks, handing one message to the host. */
  function runCheck(session: ScheduleSession): void {
    const window = session.window;
    if (window === undefined) return;
    const running = window.isRunning();
    const idle = window.isIdle();
    if (idle) {
      for (const schedule of session.schedules) {
        schedule.queued = false;
        schedule.queuedDueAt = undefined;
      }
    }
    const fireable = running || idle;
    const now = clock.now();
    const planned: PlannedFiring[] = [];
    const pending = session.schedules.length;
    for (const schedule of orderedSchedules(session.schedules)) {
      if (schedule.held || schedule.dueAt > now) continue;
      if (schedule.queued && schedule.everySeconds !== undefined) {
        advanceSkipped(session, schedule, now);
        continue;
      }
      if (!fireable || (schedule.retryAt !== undefined && schedule.retryAt > now)) continue;
      // Nothing changes on the schedule until the hand-off succeeds (specs/schedule-tool.md#insertion).
      planned.push({ schedule, plan: planFiring(schedule, now) });
    }
    // specs/schedule-tool.md#saved-schedules: of the skips, only one that ends its schedule saves.
    if (session.schedules.length < pending) save(session);
    if (planned.length > 0) handOff(session, window, planned);
  }

  /** One hand-off, saved before it is made (specs/schedule-tool.md#insertion). */
  function handOff(
    session: ScheduleSession,
    window: ScheduleWindow,
    planned: readonly PlannedFiring[],
  ): void {
    let saved = false;
    try {
      session.save?.(schedulesAfter(session.schedules, planned));
      saved = true;
      window.send(
        scheduledMessage(
          planned.map((entry) => entry.plan.firing),
          zone,
        ),
      );
    } catch (error) {
      if (saved) save(session);
      reportUndelivered(session, planned, errorMessage(error));
      return;
    }
    for (const { schedule, plan } of planned) commitFiring(session, schedule, plan);
  }

  /** specs/schedule-tool.md#insertion: the schedules stay pending, and the user learns that the hand-off failed. */
  function reportUndelivered(
    session: ScheduleSession,
    planned: readonly PlannedFiring[],
    failure: string,
  ): void {
    const retryAt = clock.now() + RETRY_AFTER_MS;
    for (const { schedule } of planned) {
      schedule.retryAt = retryAt;
      if (schedule.deliveryFailure === failure) continue;
      schedule.deliveryFailure = failure;
      notifyUser(
        session,
        `pi-dent: schedule ${schedule.scheduleId} was not delivered: ${failure}; it stays pending`,
      );
    }
  }

  /** specs/schedule-tool.md#repeating-schedules step 3 for a skip: the occurrence stays queued. */
  function advanceSkipped(session: ScheduleSession, schedule: Schedule, now: number): void {
    const every = schedule.everySeconds;
    if (every === undefined) return;
    const next = gridAfter(now, schedule.dueAt, every);
    if (next === undefined) {
      removeSchedule(session, schedule);
      return;
    }
    schedule.dueAt = next;
    session.skipUnsaved = true;
  }

  /** Applies a firing whose hand-off the host accepted (specs/schedule-tool.md#repeating-schedules and specs/schedule-tool.md#insertion). */
  function commitFiring(session: ScheduleSession, schedule: Schedule, plan: FiringPlan): void {
    schedule.deliveryFailure = undefined;
    schedule.retryAt = undefined;
    schedule.occurrences += 1;
    if (plan.nextDueAt === undefined) {
      removeSchedule(session, schedule);
      return;
    }
    schedule.dueAt = plan.nextDueAt;
    schedule.queued = true;
    schedule.queuedDueAt = plan.firing.dueAt;
  }

  /** specs/schedule-tool.md#schedule-status-line: a failing status call is reported, and neither fails the call nor undoes it. */
  function refresh(session: ScheduleSession): void {
    try {
      updateStatus(session);
    } catch (error) {
      notifyUser(
        session,
        `pi-dent: schedule status line could not be updated: ${errorMessage(error)}`,
      );
    }
    scheduleCheck(session, 0);
  }

  function arm(schedule: Schedule, now: number): void {
    schedule.held = false;
    schedule.resumedAt = now;
  }

  function resumeAll(sessionId: string): ResumedAll {
    const session = sessionOf(sessionId);
    const now = clock.now();
    const held = orderedSchedules(session.schedules).filter((schedule) => schedule.held);
    const armed = held.filter((schedule) => now - schedule.dueAt <= RESUME_ALL_OVERDUE_MS);
    for (const schedule of armed) arm(schedule, now);
    refresh(session);
    const stillHeld = held.filter((schedule) => schedule.held);
    return { armed: armed.length, stillHeld: stillHeld.map((schedule) => schedule.scheduleId) };
  }

  function resume(sessionId: string, scheduleId: string): "resumed" | "not-held" | "absent" {
    const session = sessionOf(sessionId);
    const schedule = session.schedules.find((candidate) => candidate.scheduleId === scheduleId);
    if (schedule === undefined) return "absent";
    if (!schedule.held) return "not-held";
    arm(schedule, clock.now());
    refresh(session);
    return "resumed";
  }

  function execute(options: {
    sessionId: string;
    params: ScheduleToolParams;
    hasUI?: boolean | undefined;
  }): ToolResult {
    // specs/schedule-tool.md#activation: an agent session has no user input, so Schedule is unavailable.
    if (options.hasUI === false) return textError(SCHEDULE_UNAVAILABLE_TEXT);
    const { params } = options;
    const action = actionOf(params);
    if (action === undefined) {
      return textError(`action must be one of ${SCHEDULE_ACTIONS.join(", ")}`);
    }
    const accepted = ACCEPTED_FIELDS[action];
    for (const field of FIELD_ORDER) {
      if (accepted.includes(field)) continue;
      if (isPresent(fieldValue(params, field))) {
        return textError(`${field} is not valid for action ${action}`);
      }
    }
    const session = sessionOf(options.sessionId);
    const changed = (): void => {
      save(session);
      refresh(session);
    };
    if (action === "list") return listAction(session);
    if (action === "cancel") return cancelAction(session, params, changed);
    return createAction({ session, params, clock, store, zone, changed });
  }

  function listAction(session: ScheduleSession): ToolResult {
    const pending = orderedSchedules(session.schedules);
    const lines = pending.map((schedule) => listLine(schedule, zone));
    return {
      content: [
        { type: "text", text: lines.length === 0 ? "(no pending schedules)" : lines.join("\n") },
      ],
      details: {
        action: "list",
        schedules: pending.map((schedule) => ({
          ...scheduleRecord(schedule),
          queued: schedule.queued,
          held: schedule.held,
        })),
      },
    };
  }

  function cancelAction(
    session: ScheduleSession,
    params: ScheduleToolParams,
    changed: () => void,
  ): ToolResult {
    const raw = textOf(params.scheduleId);
    const scheduleId = raw === undefined ? undefined : raw.trim();
    if (scheduleId === undefined || scheduleId === "") {
      return textError("scheduleId must be a non-empty string");
    }
    const target = session.schedules.find((schedule) => schedule.scheduleId === scheduleId);
    if (target === undefined) return textError(`no pending schedule "${scheduleId}"`);
    removeSchedule(session, target);
    changed();
    return {
      content: [{ type: "text", text: `Schedule ${scheduleId} cancelled.` }],
      details: { action: "cancel", scheduleId },
    };
  }

  /** The saved schedules of the session, or undefined when they cannot be read (specs/schedule-tool.md#saved-schedules). */
  function readSaved(sessionId: string, window: ScheduleWindow): Schedule[] | undefined {
    try {
      return loadSchedules(window.savedEntries?.() ?? [], sessionId);
      // ast-grep-ignore: no-catch-return-silently -- specs/schedule-tool.md#saved-schedules: load shows the notification
    } catch {
      return;
    }
  }

  function load(session: ScheduleSession, sessionId: string, window: ScheduleWindow): void {
    const loaded = readSaved(sessionId, window);
    session.schedules = loaded ?? [];
    session.order = session.schedules.length;
    session.skipUnsaved = false;
    for (const schedule of session.schedules) store.ids.add(schedule.scheduleId);
    if (loaded === undefined) {
      notifyUser(session, "pi-dent: saved schedules could not be read; none was loaded");
    } else if (loaded.length > 0 && session.feed === undefined) {
      notifyUser(
        session,
        `pi-dent: ${loaded.length} held schedules from this session; /schedules lists them, /schedules resume arms those overdue by at most 24 h`,
        "info",
      );
    }
  }

  function sessionStart(options: {
    sessionId: string;
    reason: ScheduleStartReason;
    window: ScheduleWindow;
  }): void {
    const { sessionId, window } = options;
    const inMemory = options.reason === "reload" && store.sessions.has(sessionId);
    const session = sessionOf(sessionId);
    session.window = window;
    session.save = (schedules) => {
      window.save(savedSchedules(sessionId, schedules));
      session.skipUnsaved = false;
    };
    session.feed?.stop();
    session.feed =
      window.setFeed === undefined
        ? undefined
        : startScheduleFeed((lines) => window.setFeed?.(lines));
    if (!inMemory) load(session, sessionId, window);
    else if (armUnsaved(session.schedules)) save(session);
    updateStatus(session);
    scheduleCheck(session, 0);
  }

  function sessionShutdown(options: { sessionId: string; reason: ScheduleShutdownReason }): void {
    const session = store.sessions.get(options.sessionId);
    if (session === undefined) return;
    stopCheck(session);
    if (options.reason !== "reload" && session.skipUnsaved) save(session);
    const window = session.window;
    if (window !== undefined && window.interactive) {
      try {
        window.setStatus(undefined);
        // ast-grep-ignore: no-empty-catch -- teardown: UI gone at session shutdown
      } catch {}
    }
    session.feed?.stop();
    session.feed = undefined;
    session.window = undefined;
    session.save = undefined;
    if (options.reason === "reload") {
      for (const schedule of session.schedules) {
        schedule.queued = false;
        schedule.queuedDueAt = undefined;
      }
      return;
    }
    store.sessions.delete(options.sessionId);
  }

  function messageStarted(options: { sessionId: string; message: unknown }): void {
    const session = store.sessions.get(options.sessionId);
    if (session === undefined) return;
    for (const occurrence of carriedOccurrences(options.message)) {
      for (const schedule of session.schedules) {
        if (schedule.scheduleId !== occurrence.scheduleId) continue;
        if (!schedule.queued || schedule.queuedDueAt !== occurrence.dueAt) continue;
        schedule.queued = false;
        schedule.queuedDueAt = undefined;
      }
    }
    session.feed?.sync(session.schedules);
  }

  return {
    clock,
    store,
    sessionStart,
    sessionShutdown,
    messageStarted,
    resumeAll,
    resume,
    execute,
  };
}

function createAction(options: {
  session: ScheduleSession;
  params: ScheduleToolParams;
  clock: ScheduleClock;
  store: ScheduleStore;
  zone: string;
  changed: () => void;
}): ToolResult {
  const { session, params } = options;
  const message = textOf(params.message);
  if (message === undefined || message.trim() === "") {
    return textError("message must be a non-empty string");
  }
  const hasDelay = isPresent(params.delaySeconds);
  const hasAt = isPresent(params.at);
  const hasEvery = isPresent(params.everySeconds);
  if (hasDelay && hasAt) return textError("create accepts at most one of delaySeconds or at");
  if (!hasDelay && !hasAt && !hasEvery) {
    return textError("create requires delaySeconds, at, or everySeconds");
  }
  const delaySeconds = hasDelay ? positiveIntegerOf(params.delaySeconds) : undefined;
  if (hasDelay && delaySeconds === undefined) {
    return textError("delaySeconds must be a positive integer");
  }
  const atText = hasAt ? textOf(params.at) : undefined;
  const at = atText === undefined ? undefined : parseDateTime(atText);
  if (hasAt && at === undefined) {
    return textError("at must be an RFC 3339 date-time with a time-zone offset");
  }
  const everySeconds = hasEvery ? positiveIntegerOf(params.everySeconds) : undefined;
  if (hasEvery && everySeconds === undefined) {
    return textError("everySeconds must be a positive integer");
  }
  const hasCount = isPresent(params.count);
  if (hasCount && !hasEvery) return textError("count requires everySeconds");
  const count = hasCount ? positiveIntegerOf(params.count) : undefined;
  if (hasCount && count === undefined) return textError("count must be a positive integer");

  const createdAt = options.clock.now();
  const dueAt = firstDueAt(createdAt, delaySeconds, at, everySeconds);
  if (dueAt > MAX_INSTANT) return textError("due time is not representable");

  const schedule = newSchedule({
    scheduleId: newScheduleId(options.store),
    message,
    createdAt,
    dueAt,
    everySeconds,
    count,
    order: session.order,
  });
  session.order += 1;
  session.schedules.push(schedule);
  options.changed();
  return {
    content: [
      {
        type: "text",
        text: `Schedule ${schedule.scheduleId} created at ${localStamp(createdAt, options.zone)}, due ${localStamp(dueAt, options.zone)}${createRepeat(schedule)}; its message will be inserted into this session when due, queued as a follow-up if an agent run is in progress.`,
      },
    ],
    details: {
      action: "create",
      scheduleId: schedule.scheduleId,
      createdAt,
      dueAt,
      ...(everySeconds === undefined ? {} : { everySeconds }),
      ...(count === undefined ? {} : { count }),
    },
  };
}

function newScheduleId(store: ScheduleStore): string {
  let id = shortUuid();
  while (store.ids.has(id)) id = shortUuid();
  store.ids.add(id);
  return id;
}

/** specs/schedule-tool.md#tool-surface */
const SCHEDULE_DESCRIPTION =
  "Insert a message into this same session when it is due: queued as a follow-up when an agent run is in progress, else starting one. A schedule fires once unless `everySeconds` makes it repeat; a repeating schedule ends at its `count` or on `cancel`. Pending schedules are saved with the session; when it is reopened they are held, and do not fire until the user or the host application resumes them. `create` one with `message` and one of `delaySeconds`, `at`, or `everySeconds` (with optional `count`), `list` this session's pending schedules, or `cancel` one by `scheduleId`.";

export function makeScheduleTool(runtime: ScheduleRuntime) {
  return defineTool({
    name: "Schedule",
    label: "Schedule",
    description: SCHEDULE_DESCRIPTION,
    promptSnippet: "Schedule: insert a message into this session later, once or repeatedly.",
    parameters: scheduleParameterSchema,
    async execute(
      _toolCallId: string,
      params: ScheduleToolParams,
      _signal: AbortSignal | undefined,
      _onUpdate: ((partial: ToolResult) => void) | undefined,
      ctx: ExtensionToolContext,
    ): Promise<ToolResult> {
      return runtime.execute({
        sessionId: ctx.sessionManager.getSessionId(),
        params,
        hasUI: ctx.hasUI,
      });
    },
  });
}
