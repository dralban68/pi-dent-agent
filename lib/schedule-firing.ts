/** What a firing or a skip does to a schedule (specs/schedule-tool.md#repeating-schedules), planned without changing it. */

import type { Schedule } from "./schedule-state.ts";
import type { Firing } from "./schedule-text.ts";
import { MAX_INSTANT } from "./schedule-time.ts";

/** What a firing leaves of its schedule, held back until the hand-off succeeds (specs/schedule-tool.md#insertion). */
export interface FiringPlan {
  firing: Firing;
  nextDueAt: number | undefined;
}

/** A due schedule and its planned firing (specs/schedule-tool.md#insertion). */
export interface PlannedFiring {
  schedule: Schedule;
  plan: FiringPlan;
}

/**
 * The first due time of the schedule's grid later than `now` (specs/schedule-tool.md#repeating-schedules, step 3),
 * or undefined when it is not representable.
 */
export function gridAfter(now: number, dueAt: number, everySeconds: number): number | undefined {
  const step = everySeconds * 1000;
  const next = dueAt + step * (Math.floor((now - dueAt) / step) + 1);
  return next > MAX_INSTANT ? undefined : next;
}

/**
 * specs/schedule-tool.md#repeating-schedules for a firing, as the envelope and the schedule's next state need it, without
 * changing the schedule: the hand-off comes first (specs/schedule-tool.md#insertion).
 */
export function planFiring(schedule: Schedule, now: number): FiringPlan {
  const dueAt = schedule.dueAt;
  const occurrences = schedule.occurrences + 1;
  const firing: Firing = {
    scheduleId: schedule.scheduleId,
    createdAt: schedule.createdAt,
    dueAt,
    overdue: schedule.resumedAt !== undefined && dueAt < schedule.resumedAt,
    message: schedule.message,
    everySeconds: schedule.everySeconds,
    count: schedule.count,
    occurrence: undefined,
    final: undefined,
  };
  if (schedule.everySeconds === undefined) return { firing, nextDueAt: undefined };
  firing.occurrence = occurrences;
  if (schedule.count !== undefined && occurrences === schedule.count) {
    firing.final = "count";
    return { firing, nextDueAt: undefined };
  }
  const nextDueAt = gridAfter(now, dueAt, schedule.everySeconds);
  if (nextDueAt === undefined) firing.final = "late";
  return { firing, nextDueAt };
}

/** The pending schedules as they are once the planned firings are handed off (specs/schedule-tool.md#insertion). */
export function schedulesAfter(
  schedules: readonly Schedule[],
  planned: readonly PlannedFiring[],
): Schedule[] {
  const plans = new Map(planned.map((entry) => [entry.schedule, entry.plan]));
  return schedules.flatMap((schedule) => {
    const plan = plans.get(schedule);
    if (plan === undefined) return [schedule];
    if (plan.nextDueAt === undefined) return [];
    return [{ ...schedule, occurrences: schedule.occurrences + 1, dueAt: plan.nextDueAt }];
  });
}
