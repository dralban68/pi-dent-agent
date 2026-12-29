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

const HOST_TAG_CALLS = Symbol.for("pi-dent.task-tags.host-tag-calls");

interface HostTagCalls {
  readonly tags: Map<string, TaskTags>;
  seq: number;
}

function isHostTagCalls(value: unknown): value is HostTagCalls {
  return isPlainObject(value) && value.tags instanceof Map && typeof value.seq === "number";
}

// Why: the registry lives on globalThis under a Symbol.for key, so every copy of this module
// shares one registry and tool call IDs stay unique across copies.
function hostTagCalls(): HostTagCalls {
  const existing: unknown = Reflect.get(globalThis, HOST_TAG_CALLS);
  if (isHostTagCalls(existing)) return existing;
  const calls: HostTagCalls = { tags: new Map(), seq: 0 };
  Reflect.set(globalThis, HOST_TAG_CALLS, calls);
  return calls;
}

/**
 * Run one tool call of the plugin UI call `uiId` under a fresh tool call ID `ui:<uiId>/<n>`,
 * recording `tags` for that ID until `body` settles, so a task row the tool call registers by that
 * ID carries them (specs/plugin-ui.md#tool-functions). Only the ID carries them: a task a later
 * turn, timer or notification starts registers under another ID, and carries none.
 */
export async function withHostTagCall<T>(
  uiId: string,
  tags: TaskTags,
  body: (toolCallId: string) => Promise<T>,
): Promise<T> {
  const calls = hostTagCalls();
  calls.seq += 1;
  const toolCallId = `ui:${uiId}/${calls.seq}`;
  calls.tags.set(toolCallId, tags);
  try {
    return await body(toolCallId);
  } finally {
    calls.tags.delete(toolCallId);
  }
}

export function hostTagsOfCall(toolCallId: string | undefined): TaskTags | undefined {
  return toolCallId === undefined ? undefined : hostTagCalls().tags.get(toolCallId);
}

/** Whether a task row with `tags` is in the task scope of a tool call (specs/task-registry.md#tags). */
export function inTaskScope(toolCallId: string | undefined, tags: TaskTags): boolean {
  const call = hostTagsOfCall(toolCallId);
  if (call === undefined) return true;
  return [HOST_TAG_PLUGIN, HOST_TAG_ROOT].every((key) => tags[key] === call[key]);
}
