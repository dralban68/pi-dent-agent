/**
 * The checks of the extension task API (specs/extension-task-api.md): a `register` or `find`
 * request's fields, and a controller's `progress` update. Each returns the first failure's text
 * as the spec gives it.
 */

import type { TaskCounts } from "../task-row.ts";

const EXTENSION_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MAX_EXTENSION_LENGTH = 64;
const MAX_COUNTS = 32;
const MAX_COUNT_NAME = 64;

const LABEL_ERROR = "label must be a string with a character that is not white space";
const KEY_ERROR = "key must be a non-empty string";

/** What `run` is called with and how its value is awaited (specs/extension-task-api.md#job). */
export type RunJob = (controller: unknown) => unknown;

/** A `register` request that passed the field checks (specs/extension-task-api.md#register). */
export interface RegisterFields {
  extension: string;
  label: string;
  key?: string | undefined;
  toolCallId?: string | undefined;
  run: RunJob;
}

function isRun(value: unknown): value is RunJob {
  return typeof value === "function";
}

/** Whether `value` is a string holding a character that is not white space. */
function isLabel(value: unknown): value is string {
  return typeof value === "string" && /\S/.test(value);
}

function isExtensionName(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= MAX_EXTENSION_LENGTH && EXTENSION_NAME.test(value)
  );
}

/** The field checks of `register`, in the spec's order: the fields, or the first failure's text. */
export function registerFields(request: Record<string, unknown>): RegisterFields | string {
  const { extension, label, key, toolCallId, run } = request;
  if (!isExtensionName(extension)) return "invalid extension name";
  if (!isLabel(label)) return LABEL_ERROR;
  if (key !== undefined && (typeof key !== "string" || key === "")) return KEY_ERROR;
  if (toolCallId !== undefined && typeof toolCallId !== "string") {
    return "toolCallId must be a string";
  }
  if (!isRun(run)) return "run must be a function";
  return { extension, label, key, toolCallId, run };
}

/** The field checks of `find` (specs/extension-task-api.md#find): `extension`, then a required `key`. */
export function findFields(
  request: Record<string, unknown>,
): { extension: string; key: string } | string {
  const { extension, key } = request;
  if (!isExtensionName(extension)) return "invalid extension name";
  if (typeof key !== "string" || key === "") return KEY_ERROR;
  return { extension, key };
}

/** A `progress` update that passed its checks (specs/extension-task-api.md#progress). */
export interface ProgressUpdate {
  lines?: string[] | undefined;
  counts?: TaskCounts | undefined;
  label?: string | undefined;
}

/**
 * The lines of a progress `line`: split at LF, CRLF, and CR; a break at the end starts no new
 * line, and an empty `line` is one empty line (specs/extension-task-api.md#progress).
 */
function progressLines(line: string): string[] {
  const lines = line.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** A copy of `value` when it is valid counts, in its key order; else none. */
function countsOf(value: unknown): TaskCounts | undefined {
  if (typeof value !== "object" || value === null) return;
  const names = Object.keys(value);
  if (names.length > MAX_COUNTS) return;
  const counts: Record<string, number> = {};
  for (const name of names) {
    const count: unknown = Reflect.get(value, name);
    if (name.length < 1 || name.length > MAX_COUNT_NAME) return;
    if (typeof count !== "number" || !Number.isFinite(count)) return;
    counts[name] = count;
  }
  return counts;
}

/**
 * The checks of `progress(update)`, in the spec's order: the update, or a `TypeError` with the
 * first failure (specs/extension-task-api.md#progress).
 */
export function progressUpdate(update: unknown): ProgressUpdate {
  if (
    typeof update !== "object" ||
    update === null ||
    (Reflect.get(update, "line") === undefined &&
      Reflect.get(update, "counts") === undefined &&
      Reflect.get(update, "label") === undefined)
  ) {
    throw new TypeError("progress update must carry line, counts or label");
  }
  const line: unknown = Reflect.get(update, "line");
  const rawCounts: unknown = Reflect.get(update, "counts");
  const label: unknown = Reflect.get(update, "label");
  if (line !== undefined && typeof line !== "string") throw new TypeError("line must be a string");
  const counts = rawCounts === undefined ? undefined : countsOf(rawCounts);
  if (rawCounts !== undefined && counts === undefined) {
    throw new TypeError("counts must map at most 32 names to finite numbers");
  }
  let newLabel: string | undefined;
  if (label !== undefined) {
    if (!isLabel(label)) throw new TypeError(LABEL_ERROR);
    newLabel = label;
  }
  return {
    lines: line === undefined ? undefined : progressLines(line),
    counts,
    label: newLabel,
  };
}
