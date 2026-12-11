import { AsyncLocalStorage } from "node:async_hooks";
import { isPlainObject } from "./util.ts";

/**
 * Tags of a task row per specs/task-registry.md#tags: a key and a value, both strings; the host
 * tags a plugin UI call gives the rows it registers (specs/plugin-ui.md#tool-functions); and how
 * they reach the feeds (specs/task.md#task-feed) and the task record (specs/task-record.md#format).
 */

/** A task row's `tags`: each key mapped to its value (specs/task-registry.md#tags). */
export type TaskTags = Readonly<Record<string, string>>;

/** The key pattern of specs/task-registry.md#tags. */
const TAG_KEY_PATTERN = /^[a-z][a-z0-9]*([.-][a-z0-9]+)*$/;
/** The longest tag key, in UTF-16 code units (specs/task-registry.md#tags). */
const TAG_KEY_MAX_LENGTH = 64;

/** The host tags of a plugin UI call (specs/plugin-ui.md#tool-functions). */
const HOST_TAG_PLUGIN = "dent.plugin";
const HOST_TAG_SCRIPT = "dent.script";
const HOST_TAG_UI = "dent.ui";
const HOST_TAG_ROOT = "dent.root";

/** The tags of a row without tags. */
export const NO_TAGS: TaskTags = Object.freeze({});

/** Whether `key` is a tag key: the pattern of specs/task-registry.md#tags and its length cap. */
function isTagKey(key: string): boolean {
  return key.length <= TAG_KEY_MAX_LENGTH && TAG_KEY_PATTERN.test(key);
}

/** The host tags of one plugin UI call, from its `run` request (specs/plugin-ui.md#tool-functions). */
export function hostTagsOf(run: {
  id: string;
  namespace: string;
  path: string;
  root: string;
}): TaskTags {
  return {
    [HOST_TAG_PLUGIN]: run.namespace,
    [HOST_TAG_SCRIPT]: run.path,
    [HOST_TAG_UI]: run.id,
    [HOST_TAG_ROOT]: run.root,
  };
}

/** `tags` with its keys in ascending UTF-16 code-unit order (specs/task.md#task-feed). */
export function sortedTags(tags: TaskTags): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(tags).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const value = tags[key];
    if (value !== undefined) sorted[key] = value;
  }
  return sorted;
}

/** The `tags` of a task record, or undefined when the value is not tags (specs/task-record.md#format). */
export function parseTags(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const tags: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isTagKey(key) || typeof entry !== "string") return undefined;
    tags[key] = entry;
  }
  return tags;
}

const HOST_TAGS_STORE = Symbol.for("pi-dent.task-tags.host-tags");

/**
 * The host tags of the plugin UI call whose tool call executes now, whichever module copy set
 * them: one store per process, as the ledger order is (specs/task-ledger.md#concurrent-access).
 */
function hostTagStore(): AsyncLocalStorage<TaskTags> {
  const existing: unknown = Reflect.get(globalThis, HOST_TAGS_STORE);
  if (existing instanceof AsyncLocalStorage) return existing;
  const store = new AsyncLocalStorage<TaskTags>();
  Reflect.set(globalThis, HOST_TAGS_STORE, store);
  return store;
}

/**
 * Run `body` with `tags` as the host tags of the plugin UI call now executing, so a task row
 * `body` registers through `Agent`, `Bash`, or `Fleet` carries them
 * (specs/plugin-ui.md#tool-functions). A task a later turn starts outside `body` carries none.
 */
export function withHostTags<T>(tags: TaskTags, body: () => T): T {
  return hostTagStore().run(tags, body);
}

/** The host tags of the plugin UI call executing on this async chain, or none outside one. */
export function currentHostTags(): TaskTags | undefined {
  return hostTagStore().getStore();
}
