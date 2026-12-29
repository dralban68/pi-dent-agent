/** The schedule window over the pi host's live session context (specs/schedule-tool.md#firing). */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SCHEDULES_ENTRY_TYPE } from "./schedule-save.ts";
import { SCHEDULE_STATUS_KEY, type ScheduleWindow } from "./schedule-tool.ts";
import { sessionKindForMain } from "./session-kind.ts";

export function hostScheduleWindow(
  pi: Pick<ExtensionAPI, "sendMessage" | "appendEntry">,
  ctx: Pick<ExtensionContext, "ui" | "hasUI" | "mode" | "signal" | "isIdle" | "sessionManager">,
): ScheduleWindow {
  return {
    send: (message) => pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" }),
    save: (data) => pi.appendEntry(SCHEDULES_ENTRY_TYPE, data),
    // specs/schedule-tool.md#saved-schedules: only a user session loads.
    ...(sessionKindForMain(ctx.hasUI) === "user"
      ? { savedEntries: () => ctx.sessionManager.getEntries() }
      : {}),
    setStatus: (text) => ctx.ui.setStatus(SCHEDULE_STATUS_KEY, text),
    notify: (text, level) => ctx.ui.notify(text, level),
    get interactive() {
      return ctx.hasUI && ctx.mode === "tui";
    },
    isRunning: () => ctx.signal !== undefined,
    isIdle: () => ctx.isIdle(),
  };
}
