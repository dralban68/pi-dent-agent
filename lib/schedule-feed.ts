/** The schedule feed for an RPC client (specs/schedule-tool.md#schedule-feed). */

import { orderedSchedules, scheduleRecord, type Schedule } from "./schedule-state.ts";

export const SCHEDULES_WIDGET_ID = "pi-dent-schedules";

export interface ScheduleFeed {
  sync(schedules: readonly Schedule[]): void;
  stop(): void;
}

function feedText(schedules: readonly Schedule[]): string | undefined {
  if (schedules.length === 0) return;
  return JSON.stringify({
    piDent: "schedules/1",
    schedules: orderedSchedules(schedules).map((schedule) => ({
      ...scheduleRecord(schedule),
      queued: schedule.queued,
      state: schedule.held ? "held" : "armed",
    })),
  });
}

export function startScheduleFeed(setWidget: (lines: string[] | undefined) => void): ScheduleFeed {
  let last: string | undefined;
  const show = (text?: string): void => {
    if (text === last) return;
    try {
      setWidget(text === undefined ? undefined : [text]);
      last = text;
      // ast-grep-ignore: no-empty-catch -- specs/schedule-tool.md#schedule-feed
    } catch {}
  };
  return { sync: (schedules) => show(feedText(schedules)), stop: () => show() };
}
