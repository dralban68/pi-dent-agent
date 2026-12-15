/** specs/extension-task-api.md */

import type { TaskCounts } from "../task-row.ts";

const EXTENSION_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MAX_EXTENSION_LENGTH = 64;
// specs/extension-task-api.md#cancel
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const LABEL_ERROR = "label must be a string with a character that is not white space";
const KEY_ERROR = "key must be a non-empty string";
const EXTENSION_ERROR = "invalid extension name";

/** The failed check of a request's fields (specs/extension-task-api.md#channel). */
export interface RequestFailure {
  code: "invalid-request";
  error: string;
}

/** The codes of outcomes pi-dent makes (specs/extension-task-api.md#settlement, specs/extension-task-api.md#cancellation). */
export type OutcomeCode =
  | "invalid-outcome"
  | "run-failed"
  | "start-failed"
  | "worker-failed"
  | "worker-exited"
  | "stop-timeout"
  | "cancelled-before-start";

const OUTCOME_CODES: readonly OutcomeCode[] = [
  "invalid-outcome",
  "run-failed",
  "start-failed",
  "worker-failed",
  "worker-exited",
  "stop-timeout",
  "cancelled-before-start",
];

/** Whether `value` is the code of an outcome pi-dent makes (specs/extension-task-api.md#job-end). */
export function isOutcomeCode(value: unknown): value is OutcomeCode {
  return typeof value === "string" && OUTCOME_CODES.some((code) => code === value);
}

function failure(error: string): RequestFailure {
  return { code: "invalid-request", error };
}

/** specs/extension-task-api.md#register */
export type JobOutput = "progress" | "discard";

/** specs/extension-task-api.md#job-end */
export type OnEnd = (end: {
  status: string;
  result: string;
  code?: OutcomeCode | undefined;
  started: boolean;
  terminated: boolean;
}) => unknown;

/** specs/extension-task-api.md#register */
export interface RegisterFields {
  extension: string;
  label: string;
  key?: string | undefined;
  toolCallId?: string | undefined;
  /** specs/extension-task-api.md#register */
  module: string;
  input: unknown;
  output: JobOutput;
  onEnd?: OnEnd | undefined;
}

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

/** specs/extension-task-api.md#register */
function cloneInput(input: unknown): { value: unknown } | undefined {
  try {
    return { value: structuredClone(input) };
    // ast-grep-ignore: no-catch-return-silently -- the caller answers the input check's failure
  } catch {
    return;
  }
}

/** specs/extension-task-api.md#register */
export function registerFields(request: Record<string, unknown>): RegisterFields | RequestFailure {
  const { extension, label, key, toolCallId, module, input, output, onEnd } = request;
  if (!isExtensionName(extension)) return failure(EXTENSION_ERROR);
  if (!isLabel(label)) return failure(LABEL_ERROR);
  if (key !== undefined && !isKey(key)) return failure(KEY_ERROR);
  if (toolCallId !== undefined && typeof toolCallId !== "string") {
    return failure("toolCallId must be a string");
  }
  if (!isFileUrl(module)) return failure("module must be a file: URL");
  const clone = cloneInput(input);
  if (clone === undefined) return failure("input must be a value that structured clone accepts");
  if (output !== undefined && output !== "progress" && output !== "discard") {
    return failure('output must be "progress" or "discard"');
  }
  if (onEnd !== undefined && !isOnEnd(onEnd)) return failure("onEnd must be a function");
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

/** specs/extension-task-api.md#find */
export function findFields(
  request: Record<string, unknown>,
): { extension: string; key: string } | RequestFailure {
  const { extension, key } = request;
  if (!isExtensionName(extension)) return failure(EXTENSION_ERROR);
  if (!isKey(key)) return failure(KEY_ERROR);
  return { extension, key };
}

export interface CancelFields {
  extension: string;
  target: { key: string } | { taskId: string };
  reason: string;
}

/** specs/extension-task-api.md#cancel */
export function cancelFields(request: Record<string, unknown>): CancelFields | RequestFailure {
  const { extension, key, taskId, reason } = request;
  if (!isExtensionName(extension)) return failure(EXTENSION_ERROR);
  if ((key === undefined) === (taskId === undefined)) {
    return failure("cancel takes exactly one of key and taskId");
  }
  if (key !== undefined && !isKey(key)) return failure(KEY_ERROR);
  if (taskId !== undefined && !isKey(taskId)) return failure("taskId must be a non-empty string");
  const cause = typeof reason === "string" ? reason.replace(CONTROL, "") : undefined;
  if (reason !== undefined && (cause === undefined || !/\S/.test(cause))) {
    return failure("reason must be a string with a character that is not white space");
  }
  return {
    extension,
    target: isKey(key) ? { key } : { taskId: isKey(taskId) ? taskId : "" },
    reason: cause ?? "cancelled by its extension",
  };
}

/** specs/extension-task-api.md#progress */
function progressLines(line: string): string[] {
  const lines = line.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** specs/extension-task-api.md#progress */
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

// Why: counts arrive as entries, so a `__proto__` name stays an own name.
export function progressMessage(message: Record<string, unknown>): ProgressUpdate {
  const { line, counts, label } = message;
  const entries = Array.isArray(counts) ? counts.filter(isCountEntry) : undefined;
  return {
    lines: typeof line === "string" ? progressLines(line) : undefined,
    counts: entries === undefined ? undefined : Object.fromEntries(entries),
    label: typeof label === "string" ? label : undefined,
  };
}
