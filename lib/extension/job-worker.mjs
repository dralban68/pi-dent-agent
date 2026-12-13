// The bootstrap of every job worker of the extension task API (specs/extension-task-api.md#worker),
// and of the worker check. Plain JavaScript in one file that imports packages and Node built-in
// modules only, so it loads with no type stripping and a bundler can emit it as an entry of its own.
// It sends everything over one port, in order: output, progress updates, the start report,
// completion requests, and the outcome.
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parentPort, workerData } from "node:worker_threads";

const UNREADABLE = "an error that cannot be read or converted to a string";
const INVALID_VALUE = "Extension task settled with an invalid value: expected { status, result }.";
const LABEL_ERROR = "label must be a string with a character that is not white space";
const INVALID_REQUEST =
  "invalid request: complete takes { provider, id, context, options? }, all cloneable";
const INVALID_OPTIONS = "invalid options: complete takes { signal?, timeout? }";
const MAX_TIMEOUT = 2147483647;
const MAX_COUNTS = 32;
const MAX_COUNT_NAME = 64;

const port = parentPort;
const data = workerData;

/** `<error>` (specs/extension-task-api.md#settlement): the string `message`, else the error as a string. */
function errorText(error) {
  try {
    if (typeof error === "object" && error !== null) {
      const message = Reflect.get(error, "message");
      if (typeof message === "string") return message;
    }
  } catch {
    // An unreadable `message` falls back to the error as a string.
  }
  try {
    return String(error);
  } catch {
    return UNREADABLE;
  }
}

/**
 * Replace a standard stream's `write` (specs/extension-task-api.md#worker): a string is taken as
 * written, bytes are decoded by one streaming UTF-8 decoder, and the text goes to pi-dent only for
 * `output` `"progress"`.
 */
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

/** A jiti with no alias and no virtual module; its transform cache in the session's own directory (specs/package.md#installation). */
async function makeJiti(cacheDir) {
  const { createJiti } = await import("jiti");
  const fsCache = typeof cacheDir === "string" ? join(cacheDir, "tmp", "jiti") : false;
  return createJiti(import.meta.url, { moduleCache: false, fsCache });
}

/** The worker check: load the TypeScript fixture beside this file and answer once. */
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

/** A copy of valid counts as entries in key order, else none (specs/extension-task-api.md#progress). */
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

/** `progress(update)` (specs/extension-task-api.md#progress): check, then send without waiting. */
function progress(update) {
  const line = isObject(update) ? update.line : undefined;
  const counts = isObject(update) ? update.counts : undefined;
  const label = isObject(update) ? update.label : undefined;
  if (line === undefined && counts === undefined && label === undefined) {
    throw new TypeError("progress update must carry line, counts or label");
  }
  if (line !== undefined && typeof line !== "string") throw new TypeError("line must be a string");
  const entries = counts === undefined ? undefined : countEntries(counts);
  if (counts !== undefined && entries === undefined) {
    throw new TypeError("counts must map at most 32 names to finite numbers");
  }
  if (label !== undefined && (typeof label !== "string" || !/\S/.test(label))) {
    throw new TypeError(LABEL_ERROR);
  }
  port.postMessage({ type: "progress", line, counts: entries, label });
}

/** The first failure of `complete`'s argument checks, in the spec's order; none when they pass. */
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
      return "invalid request: pass the signal as options.signal";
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

/** The controller's model completions (specs/extension-task-api.md#complete), answered by the main thread. */
function completions(jobSignal) {
  const pending = new Map();
  let nextId = 1;
  const complete = (request, options) =>
    new Promise((resolve, reject) => {
      const failure = completeFailure(request, options);
      if (failure !== undefined) {
        reject(new Error(failure));
        return;
      }
      const signal = options?.signal;
      if (signal?.aborted || jobSignal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const id = nextId++;
      const onAbort = () => {
        finish(id)?.reject(new Error("aborted"));
        port.postMessage({ type: "complete-abort", id });
      };
      const onJobAbort = () => finish(id)?.reject(new Error("aborted"));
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
    else entry.reject(new Error(message.error));
  };
  return { complete, answer };
}

/** The outcome a settled `run` value gives (specs/extension-task-api.md#settlement); read here, in the worker. */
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
    // A value that throws when read is invalid.
  }
  return { status: "failed", result: INVALID_VALUE };
}

function settle(status, result) {
  port.postMessage({ type: "outcome", status, result });
}

/** A job: load its module, report the start, call `run` once, and report its outcome. */
async function job() {
  const aborter = new AbortController();
  const { complete, answer } = completions(aborter.signal);
  port.on("message", (message) => {
    if (message?.type === "cancel") {
      const error = new Error(message.reason);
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
    settle("failed", `Extension task could not start: ${errorText(error)}`);
    return;
  }
  if (typeof run !== "function") {
    settle("failed", "Extension task could not start: the module exports no run function");
    return;
  }
  const controller = { signal: aborter.signal, progress, complete };
  port.postMessage({ type: "started" });
  let value;
  try {
    value = await run(data.input, controller);
  } catch (error) {
    settle("failed", `Extension task failed: ${errorText(error)}`);
    return;
  }
  const outcome = outcomeOf(value);
  settle(outcome.status, outcome.result);
}

const send = data?.kind === "job" && data.output === "progress";
capture(process.stdout, "stdout", send);
capture(process.stderr, "stderr", send);
if (data?.kind === "job") await job();
else await check();
