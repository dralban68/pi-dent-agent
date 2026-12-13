/**
 * The checks of the extension task API's requests (specs/extension-task-api.md): `register`,
 * `find`, and `cancel`, each returning the first failure's text as the spec gives it, and the
 * progress updates a job worker sends.
 */

import type { TaskCounts } from "../task-row.ts";

const EXTENSION_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MAX_EXTENSION_LENGTH = 64;
// The control characters a `cancel` reason loses (specs/extension-task-api.md#cancel).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const LABEL_ERROR = "label must be a string with a character that is not white space";
const KEY_ERROR = "key must be a non-empty string";
const EXTENSION_ERROR = "invalid extension name";

/** What becomes of a job worker's output (specs/extension-task-api.md#register). */
export type JobOutput = "progress" | "discard";

/** Called once when a job has ended (specs/extension-task-api.md#job-end). */
export type OnEnd = (end: {
  status: string;
  result: string;
  started: boolean;
  terminated: boolean;
}) => unknown;

/** A `register` request that passed the field checks (specs/extension-task-api.md#register). */
export interface RegisterFields {
  extension: string;
  label: string;
  key?: string | undefined;
  toolCallId?: string | undefined;
  /** The job module's `file:` URL. */
  module: string;
  /** The clone of `input` made during the emission. */
  input: unknown;
  output: JobOutput;
  onEnd?: OnEnd | undefined;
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

function isKey(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isFileUrl(value: unknown): value is string {
  return typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "file:";
}

function isOnEnd(value: unknown): value is OnEnd {
  return typeof value === "function";
}

/** A clone of `input` made now, transferring nothing; none when structured clone refuses it. */
function cloneInput(input: unknown): { value: unknown } | undefined {
  try {
    return { value: structuredClone(input) };
    // ast-grep-ignore: no-catch-return-silently -- the caller answers the input check's failure
  } catch {
    return;
  }
}

/** The field checks of `register`, in the spec's order: the fields, or the first failure's text. */
export function registerFields(request: Record<string, unknown>): RegisterFields | string {
  const { extension, label, key, toolCallId, module, input, output, onEnd } = request;
  if (!isExtensionName(extension)) return EXTENSION_ERROR;
  if (!isLabel(label)) return LABEL_ERROR;
  if (key !== undefined && !isKey(key)) return KEY_ERROR;
  if (toolCallId !== undefined && typeof toolCallId !== "string") {
    return "toolCallId must be a string";
  }
  if (!isFileUrl(module)) return "module must be a file: URL";
  const clone = cloneInput(input);
  if (clone === undefined) return "input must be a value that structured clone accepts";
  if (output !== undefined && output !== "progress" && output !== "discard") {
    return 'output must be "progress" or "discard"';
  }
  if (onEnd !== undefined && !isOnEnd(onEnd)) return "onEnd must be a function";
  return {
    extension,
    label,
    key,
    toolCallId,
    module,
    input: clone.value,
    output: output ?? "progress",
    onEnd,
  };
}

/** The field checks of `find` (specs/extension-task-api.md#find): `extension`, then a required `key`. */
export function findFields(
  request: Record<string, unknown>,
): { extension: string; key: string } | string {
  const { extension, key } = request;
  if (!isExtensionName(extension)) return EXTENSION_ERROR;
  if (!isKey(key)) return KEY_ERROR;
  return { extension, key };
}

/** A `cancel` request that passed its checks: what it names, and its cause text. */
export interface CancelFields {
  extension: string;
  target: { key: string } | { taskId: string };
  reason: string;
}

/** The checks of `cancel` (specs/extension-task-api.md#cancel), in the spec's order. */
export function cancelFields(request: Record<string, unknown>): CancelFields | string {
  const { extension, key, taskId, reason } = request;
  if (!isExtensionName(extension)) return EXTENSION_ERROR;
  if ((key === undefined) === (taskId === undefined)) {
    return "cancel takes exactly one of key and taskId";
  }
  if (key !== undefined && !isKey(key)) return KEY_ERROR;
  if (taskId !== undefined && !isKey(taskId)) return "taskId must be a non-empty string";
  const cause = typeof reason === "string" ? reason.replace(CONTROL, "") : undefined;
  if (reason !== undefined && (cause === undefined || !/\S/.test(cause))) {
    return "reason must be a string with a character that is not white space";
  }
  return {
    extension,
    target: isKey(key) ? { key } : { taskId: isKey(taskId) ? taskId : "" },
    reason: cause ?? "cancelled by its extension",
  };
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

/** A progress update as the main thread applies it (specs/extension-task-api.md#progress). */
export interface ProgressUpdate {
  lines?: string[] | undefined;
  counts?: TaskCounts | undefined;
  label?: string | undefined;
}

function isCountEntry(value: unknown): value is [string, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    typeof value[1] === "number"
  );
}

/**
 * A progress message the worker's bootstrap checked and sent: counts arrive as entries, so a
 * `__proto__` name stays an own name.
 */
export function progressMessage(message: Record<string, unknown>): ProgressUpdate {
  const { line, counts, label } = message;
  const entries = Array.isArray(counts) ? counts.filter(isCountEntry) : undefined;
  return {
    lines: typeof line === "string" ? progressLines(line) : undefined,
    counts: entries === undefined ? undefined : Object.fromEntries(entries),
    label: typeof label === "string" ? label : undefined,
  };
}
