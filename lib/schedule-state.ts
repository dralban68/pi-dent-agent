/** A schedule and the order of the pending ones (specs/schedule-tool.md#schedule). */

/** A schedule of specs/schedule-tool.md#schedule. */
export interface Schedule {
  scheduleId: string;
  message: string;
  createdAt: number;
  dueAt: number;
  everySeconds: number | undefined;
  count: number | undefined;
  occurrences: number;
  queued: boolean;
  queuedDueAt: number | undefined;
  /** specs/schedule-tool.md#held-schedules */
  held: boolean;
  /** When the schedule was last resumed (specs/schedule-tool.md#insertion). */
  resumedAt: number | undefined;
  /** Creation order within the session, for ties (specs/schedule-tool.md#schedule). */
  order: number;
  /** The `<error>` of the last undelivered hand-off shown (specs/schedule-tool.md#insertion), while pending. */
  deliveryFailure: string | undefined;
  /** The earliest time of the next hand-off after a failed one (specs/schedule-tool.md#insertion). */
  retryAt: number | undefined;
}

/** The fields of specs/schedule-tool.md#saved-schedules, which `list` and the feed carry too, an absent one left out. */
export interface ScheduleRecord {
  scheduleId: string;
  message: string;
  createdAt: number;
  dueAt: number;
  everySeconds?: number;
  count?: number;
  occurrences: number;
}

export function scheduleRecord(schedule: Schedule): ScheduleRecord {
  const { scheduleId, message, createdAt, dueAt, everySeconds, count, occurrences } = schedule;
  return {
    scheduleId,
    message,
    createdAt,
    dueAt,
    ...(everySeconds === undefined ? {} : { everySeconds }),
    ...(count === undefined ? {} : { count }),
    occurrences,
  };
}

/** The fields that `create` and a load set (specs/schedule-tool.md#schedule). */
export type ScheduleFields = Pick<
  Schedule,
  "scheduleId" | "message" | "createdAt" | "dueAt" | "everySeconds" | "count" | "order"
> &
  Partial<Pick<Schedule, "occurrences" | "held">>;

export function newSchedule(fields: ScheduleFields): Schedule {
  return {
    occurrences: 0,
    held: false,
    ...fields,
    queued: false,
    queuedDueAt: undefined,
    resumedAt: undefined,
    deliveryFailure: undefined,
    retryAt: undefined,
  };
}

export function orderedSchedules(schedules: readonly Schedule[]): Schedule[] {
  return schedules.toSorted((left, right) => left.dueAt - right.dueAt || left.order - right.order);
}
