import { fleetListSession, type FleetCoordinator, type FleetSessionRecord } from "./fleet.ts";
import type { FeedHandle, FeedWidgetHost } from "./task-feed.ts";

/** specs/fleet-tool.md#fleet-feed */

export const FLEET_WIDGET_ID = "pi-dent-fleet";
export const FLEET_FEED_INTERVAL_MS = 5000;

export type FeedFleet = Pick<FleetCoordinator, "listSessions" | "classifyCaller">;

export interface FleetFeedTimers {
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

const systemFleetFeedTimers: FleetFeedTimers = {
  setInterval(callback, ms) {
    const handle = setInterval(callback, ms);
    handle.unref();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle);
  },
};

/** specs/fleet-tool.md#fleet-feed */
export function fleetFeedSummary(session: FleetSessionRecord): string | null {
  const last = session.turns[session.turns.length - 1];
  return last?.goal || last?.command || null;
}

/** specs/fleet-tool.md#fleet-feed */
export function fleetFeedText(fleet: FeedFleet, sessionId: string, cwd: string): string {
  const sessions = fleet
    .listSessions("machine", cwd)
    .map((session) => ({ ...fleetListSession(session), summary: fleetFeedSummary(session) }));
  return JSON.stringify({ piDent: "fleet/1", sessionId, sessions });
}

/** specs/fleet-tool.md#fleet-feed */
function isFleetMember(fleet: FeedFleet, sessionId: string): boolean {
  if (sessionId === "") return false;
  try {
    return fleet.classifyCaller(sessionId) === "endpoint";
    // ast-grep-ignore: no-catch-return-silently -- specs/fleet-tool.md#fleet-feed: a feed whose membership cannot be classified starts nothing, and a feed failure is not reported
  } catch {
    return false;
  }
}

/** specs/fleet-tool.md#fleet-feed */
export function startFleetFeed(options: {
  fleet: FeedFleet;
  sessionId: string;
  cwd: string;
  host: FeedWidgetHost;
  timers?: FleetFeedTimers;
}): FeedHandle {
  const { fleet, sessionId, cwd, host } = options;
  const timers = options.timers ?? systemFleetFeedTimers;
  if (!isFleetMember(fleet, sessionId)) return { stop() {} };

  let last: string | undefined;
  let stopped = false;
  const tick = (): void => {
    if (stopped) return;
    let text: string;
    try {
      text = fleetFeedText(fleet, sessionId, cwd);
      // ast-grep-ignore: no-catch-return-silently -- specs/fleet-tool.md#fleet-feed
    } catch {
      return;
    }
    if (text === last) return;
    try {
      host.setWidget(FLEET_WIDGET_ID, [text]);
      last = text;
      // ast-grep-ignore: no-empty-catch -- specs/AGENTS.md nothing-silent exemption: failed widget update
    } catch {
      // Why: the UI may already be gone; the next tick tries again.
    }
  };

  const timer = timers.setInterval(tick, FLEET_FEED_INTERVAL_MS);
  tick();

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(timer);
      if (last === undefined) return;
      last = undefined;
      try {
        host.setWidget(FLEET_WIDGET_ID, undefined);
        // ast-grep-ignore: no-empty-catch -- teardown: widget clear at session shutdown
      } catch {
        // Why: the UI may already be gone at shutdown.
      }
    },
  };
}
