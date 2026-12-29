/** The texts of the `Schedule` tool, its scheduled message and its status line (specs/schedule-tool.md). */

import { orderedSchedules, type Schedule } from "./schedule-state.ts";
import { localStamp } from "./schedule-time.ts";
import { firstLine, isPlainObject } from "./util.ts";

/** The `customType` of a scheduled message (specs/schedule-tool.md#insertion). */
const SCHEDULE_CUSTOM_TYPE = "pi-dent-schedule";
/** A preview is cut to this many characters (specs/schedule-tool.md#list). */
const PREVIEW_LENGTH = 120;

/** One entry of a scheduled message's `details.schedules` (specs/schedule-tool.md#insertion). */
export interface ScheduledOccurrence {
  scheduleId: string;
  createdAt: number;
  dueAt: number;
  occurrence?: number;
  overdue?: true;
}

/** A message handed to the host `sendMessage` API (specs/schedule-tool.md#insertion). */
export interface ScheduledMessage {
  customType: string;
  content: string;
  display: boolean;
  details: { schedules: ScheduledOccurrence[] };
}

/** A firing, as specs/schedule-tool.md#repeating-schedules and specs/schedule-tool.md#insertion need it after the schedule has moved on. */
export interface Firing {
  scheduleId: string;
  createdAt: number;
  dueAt: number;
  overdue: boolean;
  message: string;
  everySeconds: number | undefined;
  count: number | undefined;
  occurrence: number | undefined;
  final: "count" | "late" | undefined;
}

function finalMarker(final: Firing["final"]): string {
  if (final === "count") return ", final: count reached";
  if (final === "late") return ", final: next due time not representable";
  return "";
}

function envelopeRepeat(firing: Firing): string {
  if (firing.everySeconds === undefined) return "";
  const occurrence = firing.occurrence ?? 0;
  return `; occurrence ${occurrence}, every ${firing.everySeconds} s${finalMarker(firing.final)}`;
}

/** The message envelope of specs/schedule-tool.md#insertion, message verbatim after one line break. */
function envelope(firing: Firing, zone: string): string {
  const overdue = firing.overdue
    ? ", overdue: the session was closed or the schedule was held"
    : "";
  const head = `[Scheduled message ${firing.scheduleId} — set by you at ${localStamp(firing.createdAt, zone)}, due ${localStamp(firing.dueAt, zone)}${overdue}${envelopeRepeat(firing)}; not from the user]`;
  return `${head}\n${firing.message}`;
}

function occurrenceOf(firing: Firing): ScheduledOccurrence {
  return {
    scheduleId: firing.scheduleId,
    createdAt: firing.createdAt,
    dueAt: firing.dueAt,
    ...(firing.occurrence === undefined ? {} : { occurrence: firing.occurrence }),
    ...(firing.overdue ? { overdue: true } : {}),
  };
}

export function scheduledMessage(firings: readonly Firing[], zone: string): ScheduledMessage {
  return {
    customType: SCHEDULE_CUSTOM_TYPE,
    content: firings.map((firing) => envelope(firing, zone)).join("\n\n"),
    display: true,
    details: { schedules: firings.map(occurrenceOf) },
  };
}

function millisecondsOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  return value;
}

/** The schedules a message carries in its `details`, if it is a scheduled message (specs/schedule-tool.md#insertion). */
export function carriedOccurrences(message: unknown): ScheduledOccurrence[] {
  if (!isPlainObject(message)) return [];
  if (message.role !== "custom" || message.customType !== SCHEDULE_CUSTOM_TYPE) return [];
  if (!isPlainObject(message.details)) return [];
  const entries = message.details.schedules;
  if (!Array.isArray(entries)) return [];
  const found: ScheduledOccurrence[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const { scheduleId } = entry;
    const createdAt = millisecondsOf(entry.createdAt);
    const dueAt = millisecondsOf(entry.dueAt);
    if (typeof scheduleId !== "string" || createdAt === undefined || dueAt === undefined) continue;
    found.push({ scheduleId, createdAt, dueAt });
  }
  return found;
}

/** `create` repeat clause of specs/schedule-tool.md#create. */
export function createRepeat(schedule: Schedule): string {
  if (schedule.everySeconds === undefined) return "";
  const base = `, repeating every ${schedule.everySeconds} s`;
  return schedule.count === undefined ? base : `${base} for ${schedule.count} occurrences`;
}

/** `list` repeat clause of specs/schedule-tool.md#list. */
function listRepeat(schedule: Schedule): string {
  const held = schedule.held ? " · held" : "";
  if (schedule.everySeconds === undefined) return held;
  const occurrences =
    schedule.count === undefined
      ? `${schedule.occurrences} fired`
      : `${schedule.occurrences} fired of ${schedule.count}`;
  const queued = schedule.queued ? " · queued" : "";
  return ` · every ${schedule.everySeconds} s · ${occurrences}${queued}${held}`;
}

export function listLine(schedule: Schedule, zone: string): string {
  const preview = firstLine(schedule.message, PREVIEW_LENGTH);
  return `${schedule.scheduleId} · due ${localStamp(schedule.dueAt, zone)}${listRepeat(schedule)} · ${preview}`;
}

/** The status line of specs/schedule-tool.md#schedule-status-line, or undefined with no pending schedule. */
export function statusText(schedules: readonly Schedule[], zone: string): string | undefined {
  if (schedules.length === 0) return;
  const repeating = schedules.filter((schedule) => schedule.everySeconds !== undefined).length;
  const held = schedules.filter((schedule) => schedule.held).length;
  const next = orderedSchedules(schedules).find((schedule) => !schedule.held);
  return [
    `schedule: ${schedules.length} pending`,
    repeating === 0 ? "" : ` (${repeating} repeating)`,
    held === 0 ? "" : ` · ${held} held`,
    next === undefined ? "" : ` · next ${localStamp(next.dueAt, zone)}`,
  ].join("");
}
