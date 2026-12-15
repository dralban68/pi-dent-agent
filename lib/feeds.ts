/**
 * The feed announcement (specs/task.md#task-feed, specs/fleet-tool.md#fleet-feed): the host
 * values are parameters so tests inject them.
 */

const FEEDS_ENV = "PI_DENT_FEEDS";

export interface FeedHost {
  env: { readonly [name: string]: string | undefined };
  hasUI: boolean;
  mode: string;
}

/** Whether a session at start announces the feeds (specs/task.md#task-feed). */
export function feedsAnnounced(host: FeedHost): boolean {
  return host.hasUI && host.mode === "rpc" && host.env[FEEDS_ENV] === "1";
}
