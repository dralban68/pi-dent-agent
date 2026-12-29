/** Saving and loading the schedules of a session (specs/schedule-tool.md#saved-schedules). */

import {
  newSchedule,
  scheduleRecord,
  type Schedule,
  type ScheduleRecord,
} from "./schedule-state.ts";
import { MAX_INSTANT } from "./schedule-time.ts";
import { isPlainObject } from "./util.ts";

/** The `customType` of the entry of specs/schedule-tool.md#saved-schedules. */
export const SCHEDULES_ENTRY_TYPE = "pi-dent-schedules";
const SAVED_VERSION = 1;

/** The `data` of the entry of specs/schedule-tool.md#saved-schedules. */
export interface SavedSchedules {
  version: typeof SAVED_VERSION;
  sessionId: string;
  schedules: ScheduleRecord[];
}

export function savedSchedules(sessionId: string, schedules: readonly Schedule[]): SavedSchedules {
  return { version: SAVED_VERSION, sessionId, schedules: schedules.map(scheduleRecord) };
}

/** Arms the schedules of a version that did not save them, and tells whether there is one (specs/schedule-tool.md#saved-schedules). */
export function armUnsaved(
  schedules: readonly (Omit<Schedule, "held"> & { held?: boolean })[],
): boolean {
  const unsaved = schedules.filter((schedule) => schedule.held === undefined);
  for (const schedule of unsaved) {
    schedule.held = false;
    schedule.resumedAt = undefined;
    schedule.retryAt = undefined;
  }
  return unsaved.length > 0;
}

function isInstant(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= MAX_INSTANT;
}

function isIntegerFrom(least: number, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= least;
}

function isOptionalPositive(value: unknown): value is number | undefined {
  return value === undefined || isIntegerFrom(1, value);
}

function loadedSchedule(value: unknown, order: number): Schedule | undefined {
  if (!isPlainObject(value)) return;
  const { scheduleId, message, createdAt, dueAt, everySeconds, count, occurrences } = value;
  if (typeof scheduleId !== "string" || !/^[0-9a-f]{8}$/.test(scheduleId)) return;
  if (typeof message !== "string" || !isInstant(createdAt) || !isInstant(dueAt)) return;
  if (!isOptionalPositive(everySeconds) || !isOptionalPositive(count)) return;
  if (!isIntegerFrom(0, occurrences)) return;
  if (everySeconds === undefined && (count !== undefined || occurrences > 0)) return;
  if (count !== undefined && occurrences >= count) return;
  return newSchedule({
    scheduleId,
    message,
    createdAt,
    dueAt,
    everySeconds,
    count,
    occurrences,
    order,
    held: true,
  });
}

/**
 * The schedules the last entry of the session holds, all held; none without such an entry, and
 * undefined when its `data` is malformed (specs/schedule-tool.md#saved-schedules).
 */
export function loadSchedules(
  entries: readonly unknown[],
  sessionId: string,
): Schedule[] | undefined {
  let data: Record<string, unknown> | undefined;
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (entry.type !== "custom" || entry.customType !== SCHEDULES_ENTRY_TYPE) continue;
    if (isPlainObject(entry.data) && entry.data.sessionId === sessionId) data = entry.data;
  }
  if (data === undefined) return [];
  if (data.version !== SAVED_VERSION || !Array.isArray(data.schedules)) return;
  const schedules: Schedule[] = [];
  for (const [order, value] of data.schedules.entries()) {
    const schedule = loadedSchedule(value, order);
    if (schedule === undefined) return;
    schedules.push(schedule);
  }
  const ids = new Set(schedules.map((schedule) => schedule.scheduleId));
  return ids.size === schedules.length ? schedules : undefined;
}
