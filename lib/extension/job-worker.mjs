// specs/extension-task-api.md#worker
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parentPort, workerData } from "node:worker_threads";

const UNREADABLE = "an error that cannot be read or converted to a string";
const INVALID_VALUE = "Extension task settled with an invalid value: expected { status, result }.";
const LABEL_ERROR = "label must be a string with a character that is not white space";
const INVALID_REQUEST = {
  code: "invalid-request",
  message: "invalid request: complete takes { provider, id, context, options? }, all cloneable",
};
const SIGNAL_IN_REQUEST = {
  code: "invalid-request",
  message: "invalid request: pass the signal as options.signal",
};
const INVALID_OPTIONS = {
  code: "invalid-options",
  message: "invalid options: complete takes { signal?, timeout? }",
};
const MAX_TIMEOUT = 2147483647;
const MAX_COUNTS = 32;
const MAX_COUNT_NAME = 64;

const port = parentPort;
const data = workerData;

/** specs/extension-task-api.md#complete, specs/extension-task-api.md#progress, specs/extension-task-api.md#cancellation: a failure carries its code, and its detail only when given. */
function codedError(code, message, detail, Kind = Error) {
  const error = Object.assign(new Kind(message), { code });
  if (detail !== undefined) error.detail = detail;
  return error;
}

/** specs/extension-task-api.md#settlement */
function errorText(error) {
  try {
    if (typeof error === "object" && error !== null) {
      const message = Reflect.get(error, "message");
      if (typeof message === "string") return message;
    }
  } catch {
    // specs/extension-task-api.md#settlement
  }
  try {
    return String(error);
  } catch {
    return UNREADABLE;
  }
}

/** specs/extension-task-api.md#worker */
function capture(stream, name, send) {
  const decoder = new StringDecoder("utf8");
  stream.write = (chunk, encoding, callback) => {
    const done = typeof encoding === "function" ? encoding : callback;
    let text = "";
    if (typeof chunk === "string") text = chunk;
    else if (ArrayBuffer.isView(chunk)) {
      text = decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
    if (send && text !== "") port.postMessage({ type: "output", stream: name, text });
    if (typeof done === "function") process.nextTick(() => done());
    return true;
  };
}

/** specs/extension-task-api.md#worker, specs/package.md#installation */
async function makeJiti(cacheDir) {
  const { createJiti } = await import("jiti");
  const fsCache = typeof cacheDir === "string" ? join(cacheDir, "tmp", "jiti") : false;
  return createJiti(import.meta.url, { moduleCache: false, fsCache });
}

/** specs/extension-task-api.md#worker */
async function check() {
  try {
    const jiti = await makeJiti();
    const fixture = await jiti.import(new URL("./job-worker-check.ts", import.meta.url).href);
    if (fixture?.ok === true) port.postMessage({ type: "check", ok: true });
    else port.postMessage({ type: "check", error: "the check fixture did not export ok as true" });
  } catch (error) {
    port.postMessage({ type: "check", error: errorText(error) });
  }
}

function isObject(value) {
  return typeof value === "object" && value !== null;
}

/** specs/extension-task-api.md#progress */
function countEntries(value) {
  try {
    if (!isObject(value) || Array.isArray(value)) return;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return;
    const entries = Object.entries(value);
    if (entries.length > MAX_COUNTS) return;
    for (const [name, count] of entries) {
      if (name.length < 1 || name.length > MAX_COUNT_NAME) return;
      if (typeof count !== "number" || !Number.isFinite(count)) return;
    }
    return entries;
  } catch {
    return;
  }
}

/** specs/extension-task-api.md#progress */
function progress(update) {
  const line = isObject(update) ? update.line : undefined;
  const counts = isObject(update) ? update.counts : undefined;
  const label = isObject(update) ? update.label : undefined;
  if (line === undefined && counts === undefined && label === undefined) {
    throw codedError(
      "invalid-update",
      "progress update must carry line, counts or label",
      undefined,
      TypeError,
    );
  }
  if (line !== undefined && typeof line !== "string") {
    throw codedError("invalid-update", "line must be a string", undefined, TypeError);
  }
  const entries = counts === undefined ? undefined : countEntries(counts);
  if (counts !== undefined && entries === undefined) {
    throw codedError(
      "invalid-update",
      "counts must map at most 32 names to finite numbers",
      undefined,
      TypeError,
    );
  }
  if (label !== undefined && (typeof label !== "string" || !/\S/.test(label))) {
    throw codedError("invalid-update", LABEL_ERROR, undefined, TypeError);
  }
  port.postMessage({ type: "progress", line, counts: entries, label });
}

/** specs/extension-task-api.md#complete: the failure object of a bad argument, or undefined. */
function completeFailure(request, options) {
  try {
    if (
      !isObject(request) ||
      typeof request.provider !== "string" ||
      typeof request.id !== "string" ||
      !isObject(request.context) ||
      (request.options !== undefined && !isObject(request.options))
    ) {
      return INVALID_REQUEST;
    }
    if (request.options !== undefined && request.options.signal !== undefined) {
      return SIGNAL_IN_REQUEST;
    }
    structuredClone(request);
  } catch {
    return INVALID_REQUEST;
  }
  try {
    if (options === undefined) return;
    if (!isObject(options)) return INVALID_OPTIONS;
    const { signal, timeout } = options;
    if (signal !== undefined && !(signal instanceof AbortSignal)) return INVALID_OPTIONS;
    if (
      timeout !== undefined &&
      !(Number.isInteger(timeout) && timeout >= 1 && timeout <= MAX_TIMEOUT)
    ) {
      return INVALID_OPTIONS;
    }
  } catch {
    return INVALID_OPTIONS;
  }
  return;
}

/** specs/extension-task-api.md#complete */
function completions(jobSignal) {
  const pending = new Map();
  let nextId = 1;
  const complete = (request, options) =>
    new Promise((resolve, reject) => {
      const failure = completeFailure(request, options);
      if (failure !== undefined) {
        reject(codedError(failure.code, failure.message));
        return;
      }
      const signal = options?.signal;
      if (signal?.aborted || jobSignal.aborted) {
        reject(codedError("aborted", "aborted"));
        return;
      }
      const id = nextId++;
      const onAbort = () => {
        finish(id)?.reject(codedError("aborted", "aborted"));
        port.postMessage({ type: "complete-abort", id });
      };
      const onJobAbort = () => finish(id)?.reject(codedError("aborted", "aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      jobSignal.addEventListener("abort", onJobAbort, { once: true });
      pending.set(id, { resolve, reject, signal, onAbort, onJobAbort });
      port.postMessage({ type: "complete", id, request, timeout: options?.timeout });
    });
  const finish = (id) => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    jobSignal.removeEventListener("abort", entry.onJobAbort);
    return entry;
  };
  const answer = (message) => {
    const entry = finish(message.id);
    if (entry === undefined) return;
    if (message.ok) entry.resolve(message.value);
    else entry.reject(codedError(message.code, message.message, message.detail));
  };
  return { complete, answer };
}

/** The messages of the outcomes pi-dent makes (specs/extension-task-api.md#settlement). */
const OUTCOME_MESSAGE = {
  "invalid-outcome": () => INVALID_VALUE,
  "run-failed": (error) => `Extension task failed: ${error}`,
  "start-failed": (error) => `Extension task could not start: ${error}`,
};

/** specs/extension-task-api.md#settlement: a failed outcome pi-dent makes, with its code. */
function outcomeFailure(code, subject) {
  return { status: "failed", result: OUTCOME_MESSAGE[code](subject), code };
}

/** specs/extension-task-api.md#settlement */
function outcomeOf(value) {
  try {
    if (isObject(value)) {
      const status = Reflect.get(value, "status");
      const result = Reflect.get(value, "result");
      if (
        (status === "completed" || status === "failed" || status === "cancelled") &&
        typeof result === "string"
      ) {
        return { status, result };
      }
    }
  } catch {
    // specs/extension-task-api.md#settlement
  }
  return outcomeFailure("invalid-outcome");
}

/** specs/extension-task-api.md#settlement */
function settle(outcome) {
  port.postMessage({ type: "outcome", ...outcome });
}

async function job() {
  const aborter = new AbortController();
  const { complete, answer } = completions(aborter.signal);
  port.on("message", (message) => {
    if (message?.type === "cancel") {
      const error = codedError("aborted", message.reason);
      error.name = "AbortError";
      aborter.abort(error);
    } else if (message?.type === "answer") answer(message);
  });
  let run;
  try {
    const jiti = await makeJiti(data.cacheDir);
    const module = await jiti.import(data.module);
    run = module?.run;
  } catch (error) {
    settle(outcomeFailure("start-failed", errorText(error)));
    return;
  }
  if (typeof run !== "function") {
    settle(outcomeFailure("start-failed", "the module exports no run function"));
    return;
  }
  const controller = { signal: aborter.signal, progress, complete };
  port.postMessage({ type: "started" });
  let value;
  try {
    value = await run(data.input, controller);
  } catch (error) {
    settle(outcomeFailure("run-failed", errorText(error)));
    return;
  }
  settle(outcomeOf(value));
}

const send = data?.kind === "job" && data.output === "progress";
capture(process.stdout, "stdout", send);
capture(process.stderr, "stderr", send);
if (data?.kind === "job") await job();
else await check();
