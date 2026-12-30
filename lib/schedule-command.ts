/** The `/schedules` command (specs/slash-commands.md#schedules). */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ScheduleRuntime, ScheduleToolParams } from "./schedule-tool.ts";

const SCHEDULES_MODE_ERROR = "/schedules needs the tui or rpc mode.";
const SCHEDULES_CLOSING_ERROR = "/schedules is unavailable: the session is closing.";
const SCHEDULES_USAGE = "Usage: /schedules [resume [<scheduleId>] | cancel <scheduleId>]";

export type SchedulesContext = Pick<ExtensionContext, "hasUI" | "mode"> & {
  ui: Pick<ExtensionContext["ui"], "notify">;
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
};

interface Notice {
  text: string;
  level: "info" | "error";
}

function info(text: string): Notice {
  return { text, level: "info" };
}

function absent(scheduleId: string): Notice {
  return { text: `No pending schedule "${scheduleId}".`, level: "error" };
}

function callText(
  runtime: ScheduleRuntime,
  sessionId: string,
  params: ScheduleToolParams,
): string | undefined {
  const result = runtime.execute({ sessionId, params });
  if (result.isError) return;
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function resumeAll(runtime: ScheduleRuntime, sessionId: string): Notice {
  const { armed, stillHeld } = runtime.resumeAll(sessionId);
  const resumed = `${armed} ${armed === 1 ? "schedule" : "schedules"} resumed.`;
  if (stillHeld.length === 0) return info(resumed);
  return info(
    `${resumed} Still held, overdue by more than 24 h: ${stillHeld.join(", ")}; /schedules resume <scheduleId> arms one.`,
  );
}

function resumeOne(runtime: ScheduleRuntime, sessionId: string, scheduleId: string): Notice {
  const outcome = runtime.resume(sessionId, scheduleId);
  if (outcome === "absent") return absent(scheduleId);
  return info(`Schedule ${scheduleId} ${outcome === "resumed" ? "resumed" : "is not held"}.`);
}

function schedulesNotice(args: string, runtime: ScheduleRuntime, sessionId: string): Notice {
  const words = args.split(/\s+/).filter((word) => word !== "");
  const [verb, scheduleId] = words;
  if (verb === undefined) return info(callText(runtime, sessionId, { action: "list" }) ?? "");
  if (verb === "resume" && words.length === 1) return resumeAll(runtime, sessionId);
  if (scheduleId !== undefined && words.length === 2) {
    if (verb === "resume") return resumeOne(runtime, sessionId, scheduleId);
    if (verb === "cancel") {
      const text = callText(runtime, sessionId, { action: "cancel", scheduleId });
      return text === undefined ? absent(scheduleId) : info(text);
    }
  }
  return { text: SCHEDULES_USAGE, level: "error" };
}

export function runSchedulesCommand(
  args: string,
  runtime: ScheduleRuntime,
  ctx: SchedulesContext,
): void {
  if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) {
    throw new Error(SCHEDULES_MODE_ERROR);
  }
  const sessionId = ctx.sessionManager.getSessionId();
  if (runtime.isClosing(sessionId)) throw new Error(SCHEDULES_CLOSING_ERROR);
  const { text, level } = schedulesNotice(args, runtime, sessionId);
  ctx.ui.notify(text, level);
}
