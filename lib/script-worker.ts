import { Console } from "node:console";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { ChildProcess } from "node:child_process";
import * as vm from "node:vm";
import { Writable } from "node:stream";
import { isMcpServerToolName } from "./mcp/names.ts";
import { mcpFailureFields } from "./plugin-ui/mcp-failure.ts";
import { isJsonCompatible, renderReturn } from "./script-render.ts";
import {
  deletePluginState,
  ensurePluginStateDataDir,
  getPluginState,
  listPluginStateKeys,
  setPluginState,
  watchPluginState,
  type PluginStateChangeListener,
  type PluginStateScope,
  type PluginStateTarget,
  type PluginStateWatcher,
} from "./plugin-state.ts";
import { TEMP_VARIABLES } from "./session-tmp.ts";
import { parentPort, workerData } from "node:worker_threads";
import { createJiti } from "jiti";

/**
 * The Script tool worker (specs/script-tool.md#execution-model): runs one script
 * in-process with ESM semantics, TypeScript syntax, and top-level await via
 * jiti transform + vm.compileFunction. The worker is a lifecycle boundary,
 * not a sandbox. It injects the `input` binding, a cwd-observing `process`
 * proxy, captured stdout/stderr, and process.exit interception.
 */

interface ScriptWorkerData {
  code: string;
  /** Synthetic filename anchoring module resolution and error reporting. */
  filename: string;
  cwd: string;
  input: unknown;
  /** Specifier -> absolute path, for jiti's `alias` (bundled and host packages, specs/script-tool.md#execution-model). */
  aliases: Record<string, string>;
  /** Bound tool names, in declaration order (specs/script-tool.md#calling-tool). */
  toolNames: string[];
  /** Session tool names unavailable in a plugin UI call (specs/plugin-ui.md#tool-functions). */
  unavailableToolNames?: string[];
  lateMcpTools?: boolean;
  /** The tool declarations (specs/script-tool.md#tool-declarations). */
  toolTypes: string;
  /** Whether this run is a plugin UI call (specs/plugin-ui.md). */
  uiCall?: boolean;
  /** Plugin namespace when running a plugin script (specs/plugin-state.md#dent-state). */
  pluginNamespace?: string;
  /** Workspace root for `dent.state` (defaults to `cwd`). */
  stateWorkspaceRoot?: string;
  stateUserRoot?: string;
}

const port = parentPort;
if (!port) throw new Error("script-worker must run inside a Worker");
const data: ScriptWorkerData = workerData;

// --- exit interception ------------------------------------------------------
// `process.exit` settles the run as `exit-called` and ends the script's own flow
// (specs/script-tool.md#execution-model). The worker MUST NOT die with it: the runner kills the script's
// spawned tree after settlement (specs/script-tool.md#timeout-delivery), and only this thread's libuv loop
// reaps those children — a thread that is blocked or gone leaves them behind as
// zombies of the host process. So the exit throws, the worker's own level
// swallows it, and the loop stays up until the runner terminates the worker;
// the script's timers are guarded so none of its code runs meanwhile.
let exitCalled = false;

/** Ends the script's flow at `process.exit`; the worker alone catches it. */
class ScriptExit extends Error {}

const isScriptExit = (value: unknown): boolean => value instanceof ScriptExit;

const activeStateWatchers = new Set<PluginStateWatcher>();
const closeStateWatchers = (): void => {
  for (const watcher of activeStateWatchers) {
    try {
      watcher.close();
      // ast-grep-ignore: no-empty-catch -- teardown: closing state watchers at exit
    } catch {
      // Best effort.
    }
  }
  activeStateWatchers.clear();
};

/** Settle `exit-called` and end the script's flow (specs/script-tool.md#execution-model). */
const postExit = (code?: number): never => {
  exitCalled = true;
  closeStateWatchers();
  try {
    port.postMessage({ type: "exit-called", code: code ?? 0 });
    // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
  } catch {
    // Port closed.
  }
  throw new ScriptExit("pi-dent: process.exit");
};

// --- stdout/stderr capture ---------------------------------------------------
const post = (type: "stdout" | "stderr", chunk: string) => {
  try {
    port.postMessage({ type, chunk });
    // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
  } catch {
    // Port closed.
  }
};
const captureWrite =
  (type: "stdout" | "stderr") =>
  (chunk: unknown, ...rest: unknown[]) => {
    let text: string;
    if (typeof chunk === "string") text = chunk;
    else if (chunk instanceof Uint8Array) text = Buffer.from(chunk).toString("utf-8");
    else text = String(chunk);
    post(type, text);
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") queueMicrotask(() => cb());
    return true;
  };
/** Tags the capture streams the entry proxy serves as `process.stdout`/`stderr`. */
const captureTag = Symbol("pi-dent.captureStream");
const captureStream = (type: "stdout" | "stderr") => {
  const stream = new Writable({
    write(chunk: unknown, _encoding, callback) {
      captureWrite(type)(chunk);
      callback();
    },
  });
  // Child stdio resolution (specs/script-tool.md#timeout-delivery): the entry proxy hands one of these out
  // for every `process.stdout`/`process.stderr` access. They carry no fd, so as
  // a spawn stdio element node would reject them outright; tagged, they resolve
  // like the worker's own streams — never the host's.
  Object.defineProperty(stream, captureTag, { value: type });
  return stream;
};
// console.log/error route through the captured streams (specs/script-tool.md#execution-model). A real
// Console instance keeps the full surface (dir, table, time, group, ...);
// only its write sink is captured.
const scriptConsole = new Console({
  stdout: captureStream("stdout"),
  stderr: captureStream("stderr"),
});

// --- unhandled rejection ----------------------------------------------------
// The runner settles `threw` from this message and the tool renders it
// (specs/script-tool.md#execution-model), so the text is never duplicated onto the captured stderr.
const reportError = (
  err: { name: unknown; message: unknown; stack?: unknown },
  thrown: unknown = err,
) => {
  closeStateWatchers();
  // The MCP failure fields the thrown value or its `cause` chain carries, for the run's reply
  // (specs/plugin-ui.md#ui-feed).
  const failure = mcpFailureFields(thrown);
  try {
    // name/message/stack are user-controllable (a thrown Error may carry a
    // non-string stack); coerce so the tool always renders text (specs/script-tool.md#result-contract).
    port.postMessage({
      type: "error",
      message: String(err.message),
      stack: String(err.stack ?? ""),
      name: String(err.name),
      ...(failure === undefined
        ? {}
        : {
            code: failure.code,
            ...(failure.server === undefined ? {} : { server: failure.server }),
          }),
    });
    // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
  } catch {
    // Port closed.
  }
};
process.on("unhandledRejection", (reason) => {
  // The exit has settled the run; its sentinel is not a script failure.
  if (exitCalled || isScriptExit(reason)) return;
  const err = reason instanceof Error ? reason : new Error(String(reason));
  reportError(err, reason);
});
process.on("uncaughtException", (thrown: unknown) => {
  // The sentinel leaves a timer or another callback when the script calls
  // process.exit outside its own flow: the loop must keep running (specs/script-tool.md#timeout-delivery).
  if (exitCalled || isScriptExit(thrown)) return;
  reportError(thrown instanceof Error ? thrown : new Error(String(thrown)), thrown);
});

// --- tool functions and dent (specs/script-tool.md#tool-functions, specs/script-tool.md#calling-tool)
// A nested call is one `tool-call` message; the runner answers with `tool-result`. The port is
// referenced only while a call is pending, so a script awaiting nothing else still ends as before.
interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}
const pendingCalls = new Map<number, PendingCall>();
let nextCallId = 0;
let listening = false;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const freezeResult = (value: unknown): unknown => {
  if (!isRecord(value)) return value;
  const content = Array.isArray(value.content)
    ? Object.freeze(value.content.map((part: unknown) => Object.freeze(part)))
    : value.content;
  return Object.freeze({
    text: value.text,
    content,
    details: value.details,
    structured: value.structured,
  });
};

const onToolResult = (message: unknown): void => {
  if (!isRecord(message) || message.type !== "tool-result" || typeof message.id !== "number") {
    return;
  }
  const call = pendingCalls.get(message.id);
  if (call === undefined) return;
  pendingCalls.delete(message.id);
  if (pendingCalls.size === 0) port.unref();
  // No code of the script runs after process.exit (specs/script-tool.md#execution-model).
  if (exitCalled) return;
  const reply = message.reply;
  if (isRecord(reply) && reply.ok === true) {
    call.resolve(freezeResult(reply.value));
    return;
  }
  const failure = isRecord(reply) && isRecord(reply.error) ? reply.error : {};
  const error: Error & { code?: string; server?: string } = new Error(
    String(failure.message ?? "tool call failed"),
  );
  if (typeof failure.name === "string" && failure.name !== "Error") error.name = failure.name;
  // The MCP failure a plugin UI tool call rejected with (specs/plugin-ui.md#ui-feed).
  if (typeof failure.code === "string") error.code = failure.code;
  if (typeof failure.server === "string") error.server = failure.server;
  call.reject(error);
};

const toolFunction =
  (name: string) =>
  (args: unknown): Promise<unknown> => {
    const plain =
      isRecord(args) &&
      !Array.isArray(args) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(args));
    if (!plain || !isJsonCompatible(args)) {
      return Promise.reject(new Error(`tools.${name} args must be a JSON-compatible object`));
    }
    return new Promise((resolveCall, rejectCall) => {
      const id = nextCallId++;
      port.postMessage({ type: "tool-call", id, name, args });
      pendingCalls.set(id, { resolve: resolveCall, reject: rejectCall });
      if (!listening) {
        listening = true;
        port.on("message", onToolResult);
      }
      port.ref();
    });
  };

const unavailableToolFunction = (name: string) => (): Promise<never> =>
  Promise.reject(new Error(`tool ${name} is unavailable in a plugin UI call`));

/**
 * `tools.Script` in a `Script` run (specs/script-tool.md#bound-tools): not a bound tool and never a
 * nested call, so it rejects with a message that teaches what a script is.
 */
const scriptToolFunction = (): Promise<never> =>
  Promise.reject(
    new Error("tools.Script is not callable from a script; invoke the Script tool directly"),
  );

const boundToolNameSet = new Set(data.toolNames);
const snapshotTools: Record<string, unknown> = Object.freeze(
  Object.fromEntries([
    ...data.toolNames.map((name) => [name, toolFunction(name)]),
    ...(data.unavailableToolNames ?? [])
      .filter((name) => !boundToolNameSet.has(name))
      .map((name) => [name, unavailableToolFunction(name)]),
    // A plugin UI call binds `tools.Script` as unavailable (specs/plugin-ui.md#tool-functions).
    ...(data.uiCall === true ? [] : [["Script", scriptToolFunction]]),
  ]),
);
const deferredTools = new Map<string, ReturnType<typeof toolFunction>>();
const scriptTools =
  data.lateMcpTools === true
    ? new Proxy(snapshotTools, {
        get(target, key: string | symbol): unknown {
          if (typeof key === "string" && !Object.hasOwn(target, key) && isMcpServerToolName(key)) {
            let call = deferredTools.get(key);
            if (call === undefined) {
              call = toolFunction(key);
              deferredTools.set(key, call);
            }
            return call;
          }
          return Reflect.get(target, key);
        },
      })
    : snapshotTools;
const UI_PAYLOAD_CAP_BYTES = 262_144;
/**
 * The message of a value that is not a JSON value, for its label (specs/plugin-ui.md#dent-ui); a
 * function gets the note on how to deliver it.
 */
const nonJsonValueMessage = (value: unknown, label: string): string =>
  typeof value === "function"
    ? `${label} must be a JSON-compatible value — it was a function; export the value itself (call the function top-level and return or export default its result)`
    : `${label} must be a JSON-compatible value (got ${typeof value})`;
const serializeUiJson = (value: unknown, label: string): string => {
  if (!isJsonCompatible(value)) {
    throw new Error(nonJsonValueMessage(value, label));
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new Error(nonJsonValueMessage(value, label));
  }
  if (typeof json !== "string") {
    throw new Error(nonJsonValueMessage(value, label));
  }
  if (Buffer.byteLength(json, "utf8") > UI_PAYLOAD_CAP_BYTES) {
    throw new Error(`${label} exceeds ${UI_PAYLOAD_CAP_BYTES} bytes`);
  }
  return json;
};
const sendUiMessage = (payload: unknown): void => {
  const json = serializeUiJson(payload, "UI message data");
  if (exitCalled) return;
  try {
    port.postMessage({ type: "ui-message", json });
    // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
  } catch {
    // Port closed.
  }
};
const makeStateScopeBinding = (namespace: string, scope: PluginStateScope) => {
  const target: PluginStateTarget =
    scope === "workspace"
      ? { namespace, scope, workspaceRoot: data.stateWorkspaceRoot ?? data.cwd }
      : {
          namespace,
          scope,
          ...(data.stateUserRoot === undefined ? {} : { userStateRoot: data.stateUserRoot }),
        };
  const binding = {
    get: (key: string, defaultValue?: unknown): Promise<unknown> =>
      getPluginState(target, key, defaultValue),
    set: (key: string, value: unknown): Promise<void> => setPluginState(target, key, value),
    delete: (key: string): Promise<void> => deletePluginState(target, key),
    keys: (): Promise<string[]> => listPluginStateKeys(target),
    onChange: (listener: PluginStateChangeListener): (() => void) => {
      if (typeof listener !== "function") {
        throw new TypeError("onChange listener must be a function");
      }
      const watcher = watchPluginState(target, (key, value) => {
        if (exitCalled) return;
        listener(key, value);
      });
      activeStateWatchers.add(watcher);
      return () => {
        watcher.close();
        activeStateWatchers.delete(watcher);
      };
    },
    get dir(): string {
      return ensurePluginStateDataDir(target);
    },
  };
  return binding;
};

const scriptState =
  typeof data.pluginNamespace === "string" && data.pluginNamespace !== ""
    ? (() => {
        const ws = makeStateScopeBinding(data.pluginNamespace, "workspace");
        const user = Object.freeze(makeStateScopeBinding(data.pluginNamespace, "user"));
        Object.defineProperty(ws, "user", { value: user, enumerable: true });
        return Object.freeze(ws);
      })()
    : undefined;

const scriptDent = Object.freeze({
  toolTypes: (): string => data.toolTypes,
  ...(data.uiCall === true ? { ui: Object.freeze({ send: sendUiMessage }) } : {}),
  ...(scriptState === undefined ? {} : { state: scriptState }),
});
Object.defineProperty(globalThis, "tools", {
  value: scriptTools,
  writable: true,
  configurable: true,
});
Object.defineProperty(globalThis, "dent", {
  value: scriptDent,
  writable: true,
  configurable: true,
});

// --- cwd-observing process proxy --------------------------------------------
let cwd = data.cwd;
// Node's chdir rejects a missing directory (ENOENT, from statSync) and a non-
// directory (ENOTDIR) instead of silently adopting a bogus cwd, which would
// make later relative fs calls fail somewhere unrelated (specs/script-tool.md#execution-model).
const changeDir = (directory: string): void => {
  const next = resolve(cwd, directory);
  if (!statSync(next).isDirectory()) {
    const notDirectory = new Error(`ENOTDIR: not a directory, chdir '${cwd}' -> '${next}'`);
    Object.assign(notDirectory, { code: "ENOTDIR", path: cwd, errno: -20, syscall: "chdir" });
    throw notDirectory;
  }
  cwd = next;
};
const scriptProcess = new Proxy(process, {
  get(target, property, _receiver) {
    if (property === "cwd") return () => cwd;
    if (property === "chdir") return changeDir;
    if (property === "stdout") return captureStream("stdout");
    if (property === "stderr") return captureStream("stderr");
    // process.exit is intercepted without terminating the host process; the
    // main thread terminates the worker on receipt (specs/script-tool.md#execution-model).
    if (property === "exit") return postExit;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

// --- globalThis proxy: input binding + process -------------------------------
const scriptGlobal = new Proxy(globalThis, {
  get(target, property, receiver) {
    if (property === "process") return scriptProcess;
    if (property === "input") return data.input;
    if (property === "global" || property === "globalThis") return scriptGlobal;
    return Reflect.get(target, property, receiver);
  },
});

// --- relative fs paths follow the script cwd ---------------------------------
// Path-first functions: the first argument is a path (or a file descriptor,
// which resolvePathArg passes through unchanged). `symlink` is excluded: its
// first argument is the link target, passed unchanged (specs/script-tool.md#execution-model).
const FS_PATH_FIRST = new Set([
  "access",
  "accessSync",
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createReadStream",
  "createWriteStream",
  "exists",
  "existsSync",
  "lchmod",
  "lchmodSync",
  "lchown",
  "lchownSync",
  "link",
  "linkSync",
  "lstat",
  "lstatSync",
  "lutimes",
  "lutimesSync",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempDisposable",
  "mkdtempDisposableSync",
  "mkdtempSync",
  "open",
  "openAsBlob",
  "openAsBlobSync",
  "openSync",
  "opendir",
  "opendirSync",
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "readlink",
  "readlinkSync",
  "realpath",
  "realpathSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "stat",
  "statSync",
  "statfs",
  "statfsSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "unwatchFile",
  "utimes",
  "utimesSync",
  "watch",
  "watchFile",
  "writeFile",
  "writeFileSync",
]);
// Two-path functions: the second argument is also a path. For `symlink` the
// second argument is the link path; the first (target) stays unchanged.
const FS_PATH_SECOND = new Set([
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "link",
  "linkSync",
  "rename",
  "renameSync",
  "symlink",
  "symlinkSync",
]);

// Glob functions take a glob pattern, not a path: the pattern is left unchanged
// and the `cwd` option defaults to the script cwd (specs/script-tool.md#execution-model).
const FS_GLOB = new Set(["glob", "globSync"]);

function resolvePathArg(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) return value;
  return resolve(cwd, value);
}

const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

const isOptionsObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** fs arguments with every relative path argument resolved against the script cwd. */
function withResolvedPathArgs(name: string, args: unknown[]): unknown[] {
  const next = [...args];
  if (next.length > 0 && FS_PATH_FIRST.has(name)) next[0] = resolvePathArg(next[0]);
  if (next.length > 1 && FS_PATH_SECOND.has(name)) next[1] = resolvePathArg(next[1]);
  return next;
}

/** Glob arguments: pattern unchanged, `cwd` option defaulted to the script cwd. */
function withGlobCwd(args: unknown[]): unknown[] {
  const next = [...args];
  const options = next[1];
  if (isOptionsObject(options)) {
    const given = options.cwd;
    next[1] = { ...options, cwd: given === undefined ? cwd : resolvePathArg(given) };
    return next;
  }
  // fs.glob(pattern, cb): options must sit before the callback.
  if (typeof options === "function") next.splice(1, 0, { cwd });
  else if (options === undefined) {
    if (next.length > 1) next[1] = { cwd };
    else next.push({ cwd });
  }
  return next;
}

/**
 * The SyntaxError of a script jiti failed to parse (specs/script-tool.md#module-contract): its
 * transform yields a module that only sets `exports.__JITI_ERROR__`.
 */
function jitiCompileError(exports: unknown): SyntaxError | undefined {
  if (exports === null || typeof exports !== "object") return undefined;
  const info: unknown = Reflect.get(exports, "__JITI_ERROR__");
  if (info === null || typeof info !== "object") return undefined;
  const field = (key: string): string => String(Reflect.get(info, key) ?? "").trim();
  const where = `${field("filename")}:${field("line")}:${field("column")}`;
  const message = field("message");
  const error = new SyntaxError(`${message} (${where})`);
  error.stack = `SyntaxError: ${error.message}\n    at ${where}`;
  return error;
}

/**
 * What the async wrapper reports back (specs/script-tool.md#module-contract): whether a top-level
 * `return` executed, and its operand when one did.
 */
type TopLevelReturnOutcome = { returned: false } | { returned: true; value: unknown };

/** The wrapper's outcome; anything unexpected counts as no top-level `return`. */
function topLevelReturnOutcome(value: unknown): TopLevelReturnOutcome {
  if (!isOptionsObject(value)) return { returned: false };
  const returned = value.returned;
  if (returned !== true) return { returned: false };
  return { returned: true, value: value.value };
}

const FUNCTION_INTRINSIC_KEYS = new Set(["length", "name", "prototype"]);

/**
 * Whether the transformed body has a top-level `await` — an await expression or
 * a `for await` outside every function and class body (specs/script-tool.md#module-contract). A class
 * static initialization block has `await` reserved at its own top level and
 * legal inside every nested function, so compiling the body there without
 * running it makes V8 answer exactly that question: a SyntaxError means a
 * top-level await. A body the block rejects for another reason (`arguments`,
 * `return`) takes the wrapper too, which is safe — and for a top-level `return`
 * it is required, since a plain script rejects one and the wrapper accepts it.
 */
function hasTopLevelAwait(body: string): boolean {
  try {
    new vm.Script(`class __piDentProbe { static {\n${body}\n} }`);
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a body the plain script rejects takes the wrapper
  } catch {
    return true;
  }
  return false;
}

/**
 * Wrap one fs function so relative paths follow the script cwd, carrying over
 * the original's own properties (`realpath.native`, the `promisify.custom`
 * symbol) so `fs.realpathSync.native` and `promisify(fs.exists)` still work.
 * Function-valued properties resolve their arguments the same way.
 */
function wrapFsFunction(
  name: string,
  original: (...args: unknown[]) => unknown,
  receiver: object,
): (...args: unknown[]) => unknown {
  const rewrite = (args: unknown[]): unknown[] =>
    FS_GLOB.has(name) ? withGlobCwd(args) : withResolvedPathArgs(name, args);
  const wrapper = (...args: unknown[]) => Reflect.apply(original, receiver, rewrite(args));
  for (const key of Reflect.ownKeys(original)) {
    if (typeof key === "string" && FUNCTION_INTRINSIC_KEYS.has(key)) continue;
    const value = Reflect.get(original, key);
    Reflect.set(
      wrapper,
      key,
      isCallable(value)
        ? (...args: unknown[]) => Reflect.apply(value, original, rewrite(args))
        : value,
    );
  }
  return wrapper;
}

void (async () => {
  const nativeRequire = createRequire(data.filename);

  // --- timer guards after process.exit (specs/script-tool.md#execution-model) ---------------------------
  // No code of the script runs after `process.exit`: a callback it registered
  // through setTimeout, setInterval or setImmediate never runs once the exit is
  // called, and one it registers afterwards does not run either. The rest of the
  // loop keeps running (specs/script-tool.md#timeout-delivery), so the callbacks that are not timers — I/O
  // completions, promise continuations — can still run until termination.
  const guardTimerCallback = (callback: unknown): unknown =>
    isCallable(callback)
      ? (...args: unknown[]) => {
          if (exitCalled) return;
          Reflect.apply(callback, undefined, args);
        }
      : callback;
  const TIMER_PROMISIFY = Symbol.for("nodejs.util.promisify.custom");
  const guardTimer = (
    original: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) => {
    const wrapper = (...args: unknown[]) =>
      Reflect.apply(original, undefined, [guardTimerCallback(args[0]), ...args.slice(1)]);
    // `util.promisify(setTimeout)` keeps its own form; after the exit its promise
    // simply never settles.
    const promisified = Reflect.get(original, TIMER_PROMISIFY);
    if (isCallable(promisified)) {
      Reflect.set(wrapper, TIMER_PROMISIFY, (...args: unknown[]) =>
        exitCalled ? new Promise<never>(() => null) : Reflect.apply(promisified, original, args),
      );
    }
    return wrapper;
  };
  const guardTimers = (holder: object): void => {
    for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
      const original = Reflect.get(holder, name);
      if (isCallable(original)) Reflect.set(holder, name, guardTimer(original));
    }
  };

  // --- worker-realm builtin patching (specs/script-tool.md#execution-model) -----------------------------
  // Each worker thread has its own instances of the Node builtin modules and
  // the worker is fresh per call, so patching the real module objects IN PLACE
  // scopes every wrapper to this script run and covers every import path: the
  // entry script's require/jitiImport, relative helper modules compiled by
  // jiti, createRequire(import.meta.url), process.getBuiltinModule, and ESM
  // named imports (via syncBuiltinESMExports below).
  const realFs: Record<string, unknown> = nativeRequire("node:fs");
  // node:fs/promises exports the SAME object as fs.promises (one builtin
  // module, two specifiers), so patching either view patches both.
  const realFsPromises: Record<string, unknown> = nativeRequire("node:fs/promises");
  const realChildProcess: Record<string, unknown> = nativeRequire("node:child_process");
  const realPath: Record<string, unknown> = nativeRequire("node:path");
  const realTimers: Record<string, unknown> = nativeRequire("node:timers");
  // node:timers/promises hands back a promise or an async iterable instead of a handle, so the
  // pending timers of a script's own import would settle after the exit and run its code
  // (specs/script-tool.md#execution-model): a value it produced never settles once the exit has happened.
  const realTimerPromises: Record<string, unknown> = nativeRequire("node:timers/promises");
  guardTimers(globalThis);
  guardTimers(realTimers);
  const isThenable = (value: unknown): value is PromiseLike<unknown> =>
    isOptionsObject(value) && "then" in value && isCallable(value.then);
  /** A pending value that would settle after the exit never settles instead (specs/script-tool.md#execution-model). */
  const guardSettling = (pending: PromiseLike<unknown>): Promise<unknown> =>
    new Promise((fulfil, fail) => {
      pending.then(
        (settled: unknown) => {
          if (!exitCalled) fulfil(settled);
        },
        (error: unknown) => {
          if (!exitCalled) fail(error);
        },
      );
    });
  /** An async iterable whose `next()` never settles once the exit has happened. */
  const guardAsyncIterable = (value: unknown): unknown => {
    // The module returns an async generator, which is its own iterator: `next` is patched on
    // that object, so `return`, `throw` and the prototype chain stay as they were.
    if (!isOptionsObject(value)) return value;
    const next: unknown = Reflect.get(value, "next");
    if (!isCallable(next)) return value;
    Reflect.set(value, "next", (...args: unknown[]) => {
      const pending: unknown = Reflect.apply(next, value, args);
      return isThenable(pending) ? guardSettling(pending) : pending;
    });
    return value;
  };
  const guardTimerPromise =
    (original: (...args: unknown[]) => unknown, receiver: object) =>
    (...args: unknown[]) => {
      const result: unknown = Reflect.apply(original, receiver, args);
      return isThenable(result) ? guardSettling(result) : guardAsyncIterable(result);
    };
  for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
    const original = realTimerPromises[name];
    if (isCallable(original)) {
      realTimerPromises[name] = guardTimerPromise(original, realTimerPromises);
    }
  }
  const scheduler = realTimerPromises.scheduler;
  if (isOptionsObject(scheduler) && isCallable(scheduler.wait)) {
    // `scheduler.wait` needs the scheduler as its receiver.
    Reflect.set(scheduler, "wait", guardTimerPromise(scheduler.wait, scheduler));
  }

  // fs: every relative path argument resolves against the script cwd
  // (specs/script-tool.md#execution-model). `symlink` remains FS_PATH_SECOND-only, so its first argument
  // (the link target) is passed unchanged, as before.
  for (const name of new Set([...FS_PATH_FIRST, ...FS_PATH_SECOND, ...FS_GLOB])) {
    const sync = realFs[name];
    if (isCallable(sync)) realFs[name] = wrapFsFunction(name, sync, realFs);
    const async = realFsPromises[name];
    if (isCallable(async)) realFsPromises[name] = wrapFsFunction(name, async, realFsPromises);
  }

  // path.resolve resolves against the script cwd (specs/script-tool.md#execution-model).
  const origPathResolve = realPath.resolve;
  if (typeof origPathResolve === "function") {
    realPath.resolve = (...args: string[]) =>
      Reflect.apply(origPathResolve, realPath, [cwd, ...args]);
  }

  // process: patch the worker realm's real process module IN PLACE (specs/script-tool.md#execution-model),
  // like fs/path above. The scriptProcess proxy only serves the entry script's
  // bindings and the require("process") path; helper modules reach the real
  // module by other roads (bare global `process`, default ESM import,
  // createRequire, getBuiltinModule) and would otherwise observe the host cwd
  // and a live exit. Closing over the same `cwd` keeps every access path in
  // lockstep, including the entry proxy's cwd/chdir.
  const realProcess: NodeJS.Process = nativeRequire("node:process");
  const scriptExit = (code?: number) => postExit(code);
  Object.defineProperty(realProcess, "cwd", {
    value: () => cwd,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(realProcess, "chdir", {
    value: changeDir,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(realProcess, "exit", {
    value: scriptExit,
    configurable: true,
    writable: true,
  });
  // stdout/stderr: patch the `write` method ON THE REAL STREAM OBJECTS rather
  // than replacing the properties — the worker realm's internals read private
  // symbols such as `process.stdout[kStdioWantsMoreDataCallback]`, which a
  // bare replacement object would drop.
  const patchWrite = (
    stream: typeof process.stdout | typeof process.stderr,
    type: "stdout" | "stderr",
  ): void => {
    Object.defineProperty(stream, "write", {
      value: captureWrite(type),
      configurable: true,
      writable: true,
    });
  };
  patchWrite(realProcess.stdout, "stdout");
  patchWrite(realProcess.stderr, "stderr");

  // --- child_process PID tracking -------------------------------------------
  // Spawned children are owned by the host runtime; their PIDs and whether each
  // leads its own process group are reported so the main thread can terminate
  // the process tree on timeout/abort/kill.
  const trackChild = (child: ChildProcess, detached: boolean): ChildProcess => {
    const pid = child.pid;
    if (typeof pid === "number") {
      try {
        port.postMessage({ type: "child-pid", pid, detached });
        // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
      } catch {
        // Port closed.
      }
      child.once("exit", () => {
        try {
          port.postMessage({ type: "child-exit", pid });
          // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
        } catch {
          // Port closed.
        }
      });
    }
    return child;
  };
  // --- child stdio resolution (specs/script-tool.md#timeout-delivery) -------------------------------------
  // A child process a script spawns never receives the host process's standard
  // streams: an element that is "inherit", a numeric fd 0/1/2, or one of the
  // worker's own process.stdin/stdout/stderr (the entry proxy's tagged capture
  // streams included) resolves to "ignore" (stdin) or a pipe (stdout, stderr)
  // whose chunks the run captures like the worker's own writes. Every other
  // element — another numeric fd, an already-open file, "ignore", "pipe" —
  // passes through unchanged; a caller-chosen pipe stays the script's to read
  // itself. fork carries an IPC channel in its stdio array and inherits the
  // worker's streams when silent is unset or false, so its default resolves to
  // the full 4-element form.
  interface ChildStdio {
    stdio: unknown;
    /** The child's stdout/stderr became capture pipes through this resolution. */
    pipes: { stdout: boolean; stderr: boolean };
  }
  const isHostStdElement = (element: unknown): boolean =>
    element === "inherit" ||
    element === 0 ||
    element === 1 ||
    element === 2 ||
    element === process.stdin ||
    element === process.stdout ||
    element === process.stderr ||
    (typeof element === "object" && element !== null && captureTag in element);
  const resolveStdio = (stdio: unknown, ipc: boolean): ChildStdio | undefined => {
    if (stdio === "inherit") {
      return {
        stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
        pipes: { stdout: true, stderr: true },
      };
    }
    if (Array.isArray(stdio)) {
      let touched = false;
      const pipes = { stdout: false, stderr: false };
      const next = stdio.map((element, index) => {
        if (!isHostStdElement(element)) return element;
        touched = true;
        if (index === 1) pipes.stdout = true;
        if (index === 2) pipes.stderr = true;
        return index === 0 ? "ignore" : "pipe";
      });
      return touched ? { stdio: next, pipes } : undefined;
    }
    return undefined;
  };
  // Forward a resolved child pipe into the run's capture (specs/script-tool.md#timeout-delivery): one
  // `captureWrite` post per data event, in arrival order, like the worker's own
  // writes. A pipe error is reported into the captured stderr, not thrown or
  // dropped.
  const forwardChildOutput = (
    child: ChildProcess,
    forward: { stdout: boolean; stderr: boolean },
  ): void => {
    const attach = (stream: ChildProcess["stdout"], type: "stdout" | "stderr"): void => {
      if (!stream) return;
      stream.on("error", (error: Error) => {
        captureWrite("stderr")(`pi-dent: child ${type} pipe error: ${error.message}\n`);
      });
      stream.on("data", (chunk: unknown) => captureWrite(type)(chunk));
    };
    if (forward.stdout) attach(child.stdout, "stdout");
    if (forward.stderr) attach(child.stderr, "stderr");
  };
  // Spawned children must lead their own process group so the runner can
  // terminate the whole tree with kill(-pid) (specs/script-tool.md#timeout-delivery). On POSIX, default
  // detached: true when the caller did not set it; an explicit caller value is
  // kept. Processes also default cwd to the script's cwd when not set
  // (specs/script-tool.md#execution-model). Options can be the 2nd or 3rd argument; exec/execFile may take a
  // callback in place of options; options may be omitted entirely.
  // Returns the rewritten arguments plus the effective detached value, which
  // drives the exec/execFile spawn latch below, and which stdio pipes of the
  // child the wrapper must forward into the capture.
  const withDetachedDefault = (
    method: string,
    args: unknown[],
  ): { args: unknown[]; detached: boolean; forward: { stdout: boolean; stderr: boolean } } => {
    const next = [...args];
    // Options occupy the slot immediately before the optional callback: index 1
    // or 2 for spawn/fork/execFile, index 1 only for exec. A callback may also
    // stand in place of options (execFile(f, cb), exec(cmd, cb)).
    const optionSlots = method === "exec" ? [1] : [1, 2];
    let optionsIndex = -1;
    let options: Record<string, unknown> | undefined;
    for (const slot of optionSlots) {
      if (next.length > slot && isOptionsObject(next[slot])) {
        optionsIndex = slot;
        options = next[slot];
        break;
      }
    }
    if (options !== undefined) {
      let optionsModified = false;
      let newOptions = { ...options };
      if (process.platform !== "win32" && !("detached" in newOptions)) {
        newOptions.detached = true;
        optionsModified = true;
      }
      if (!("cwd" in newOptions) || newOptions.cwd === undefined) {
        newOptions.cwd = cwd;
        optionsModified = true;
      } else if (typeof newOptions.cwd === "string") {
        // A relative caller `cwd` resolves against the script cwd, not the
        // host process cwd (specs/script-tool.md#execution-model).
        const resolvedCwd = resolvePathArg(newOptions.cwd);
        if (resolvedCwd !== newOptions.cwd) {
          newOptions.cwd = resolvedCwd;
          optionsModified = true;
        }
      }
      // A caller-supplied `env` keeps the session's agent directory and temp
      // variables unless it names them itself (specs/script-tool.md#timeout-delivery).
      const callerEnv = newOptions.env;
      if (isOptionsObject(callerEnv)) {
        const injected: Record<string, string> = {};
        const sessionDir = process.env.PI_DENT_SESSION_DIR;
        if (sessionDir !== undefined && !("PI_DENT_SESSION_DIR" in callerEnv)) {
          injected.PI_DENT_SESSION_DIR = sessionDir;
        }
        const sessionKind = process.env.PI_DENT_SESSION_KIND;
        if (sessionKind !== undefined && !("PI_DENT_SESSION_KIND" in callerEnv)) {
          injected.PI_DENT_SESSION_KIND = sessionKind;
        }
        for (const name of TEMP_VARIABLES) {
          const value = process.env[name];
          if (value !== undefined && !(name in callerEnv)) injected[name] = value;
        }
        if (Object.keys(injected).length > 0) {
          newOptions.env = { ...callerEnv, ...injected };
          optionsModified = true;
        }
      }
      // Child stdio resolution (specs/script-tool.md#timeout-delivery): resolve inherited elements before
      // the spawn, and mark which pipes the wrapper must forward into the
      // capture. fork's own stdio is inherited when silent is unset or false,
      // so it needs the explicit resolved array; its silent pipes are forwarded
      // as node built them. A caller-chosen pipe (spawn/fork stdio "pipe") is
      // not forwarded — the script reads it itself.
      const forward = { stdout: false, stderr: false };
      if (method === "fork") {
        const callerStdio = newOptions.stdio;
        if (callerStdio === undefined || callerStdio === null) {
          if (newOptions.silent === true) {
            // node already pipes the child's stdio; forward those pipes.
            forward.stdout = true;
            forward.stderr = true;
          } else {
            newOptions.stdio = ["ignore", "pipe", "pipe", "ipc"];
            forward.stdout = true;
            forward.stderr = true;
            optionsModified = true;
          }
        } else {
          const resolved = resolveStdio(callerStdio, true);
          if (resolved !== undefined) {
            newOptions.stdio = resolved.stdio;
            forward.stdout = resolved.pipes.stdout;
            forward.stderr = resolved.pipes.stderr;
            optionsModified = true;
          }
        }
      } else {
        const resolved = resolveStdio(newOptions.stdio, false);
        if (resolved !== undefined) {
          newOptions.stdio = resolved.stdio;
          forward.stdout = resolved.pipes.stdout;
          forward.stderr = resolved.pipes.stderr;
          optionsModified = true;
        }
      }
      if (optionsModified) {
        next[optionsIndex] = newOptions;
      }
      return {
        args: next,
        detached: process.platform !== "win32" && newOptions.detached === true,
        forward,
      };
    }
    // No options argument: insert before the first callback so the options stay
    // in the slot Node reads (options after a callback are re-interpreted and
    // dropped). With no callback, append after the last fixed argument.
    const callbackIndex = next.findIndex((arg) => typeof arg === "function");
    const insertAt =
      callbackIndex === -1 ? Math.min(next.length, optionSlots.length) : callbackIndex;
    const newOptions: Record<string, unknown> = { cwd };
    if (process.platform !== "win32") {
      newOptions.detached = true;
    }
    const forward = { stdout: false, stderr: false };
    if (method === "fork") {
      // fork with no options inherits the worker's streams outright (specs/script-tool.md#timeout-delivery).
      newOptions.stdio = ["ignore", "pipe", "pipe", "ipc"];
      forward.stdout = true;
      forward.stderr = true;
    }
    if (insertAt > 0 && (next[insertAt - 1] === null || next[insertAt - 1] === undefined)) {
      next[insertAt - 1] = newOptions;
    } else {
      next.splice(insertAt, 0, newOptions);
    }
    return { args: next, detached: newOptions.detached === true, forward };
  };
  // exec/execFile build the low-level spawn options from a fixed field
  // allowlist that drops `detached`, so Node never detaches them no matter what
  // the options object says. Patch this worker realm's ChildProcess.spawn
  // (workers have their own realm; the host is unaffected) so the single child
  // spawned by an exec/execFile call still leads its own process group while
  // the wrapper holds `execDetached` set; the latch carries the caller's
  // effective detached value, so an explicit `detached: false` is respected.
  let execDetached = false;
  const childSpawn = Reflect.get(ChildProcess.prototype, "spawn");
  if (typeof childSpawn === "function") {
    Reflect.set(
      ChildProcess.prototype,
      "spawn",
      function (this: ChildProcess, options: Record<string, unknown> | null | undefined) {
        if (!execDetached || options === null || options === undefined) {
          return Reflect.apply(childSpawn, this, [options]);
        }
        return Reflect.apply(childSpawn, this, [{ ...options, detached: true }]);
      },
    );
  }
  // Originals captured BEFORE patching: the wrappers below must call the
  // native functions, not the patched exports (avoiding infinite recursion).
  const isChildProcessFactory = (value: unknown): value is (...args: unknown[]) => ChildProcess =>
    typeof value === "function";
  const spawnOriginals = new Map<string, (...args: unknown[]) => ChildProcess>();
  for (const name of ["spawn", "exec", "execFile", "fork"]) {
    const original = realChildProcess[name];
    if (isChildProcessFactory(original)) spawnOriginals.set(name, original);
  }
  // Sync child-process calls are rejected with an error (specs/script-tool.md#timeout-delivery).
  for (const name of ["spawnSync", "execSync", "execFileSync"]) {
    realChildProcess[name] = () => {
      throw new Error(
        `child_process.${name} is rejected in Script; use async spawn, exec, or execFile instead`,
      );
    };
  }
  // Async spawn-family wrappers: default `detached` so each child leads its
  // own process group, report the PID for tree termination, and resolve the
  // child's stdio so the host's streams never reach it (specs/script-tool.md#timeout-delivery).
  const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
  for (const [name, original] of spawnOriginals) {
    const wrapper = (...args: unknown[]) => {
      const applied = withDetachedDefault(name, args);
      let child: ChildProcess;
      if (name === "exec" || name === "execFile") {
        // The native call spawns synchronously; keep the latch scoped.
        execDetached = applied.detached;
        try {
          child = trackChild(original(...applied.args), applied.detached);
        } finally {
          execDetached = false;
        }
      } else {
        child = trackChild(original(...applied.args), applied.detached);
      }
      // Resolved stdio pipes capture into the run (specs/script-tool.md#timeout-delivery).
      forwardChildOutput(child, applied.forward);
      return child;
    };
    if (Reflect.has(original, promisifyCustom)) {
      Reflect.set(wrapper, promisifyCustom, (...args: unknown[]) => {
        let child: ChildProcess | undefined;
        const promise = new Promise<{ stdout: unknown; stderr: unknown }>((res, rej) => {
          child = wrapper(...args, (err: Error | null, stdout: unknown, stderr: unknown) => {
            if (err === null) {
              res({ stdout, stderr });
            } else {
              Object.assign(err, { stdout, stderr });
              rej(err);
            }
          });
        });
        return Object.assign(promise, { child });
      });
    }
    realChildProcess[name] = wrapper;
  }

  // console capture must hold for every access path (specs/script-tool.md#execution-model): the worker
  // realm's global console is replaced outright (a helper module compiled by
  // jiti reads the real global), and scriptGlobal serves it for the `console`
  // property; the entry script's `console` binding already points at
  // scriptConsole.
  Reflect.set(globalThis, "console", scriptConsole);

  // ESM named imports (`import { readFileSync } from "node:fs"`) must observe
  // the patched functions too (specs/script-tool.md#execution-model).
  syncBuiltinESMExports();

  // Fresh compilation every call (specs/script-tool.md#execution-model): no module cache and no on-disk
  // transpile cache (fsCache) — every module is recompiled afresh per run.
  const jiti = createJiti(data.filename, {
    moduleCache: false,
    fsCache: false,
    alias: data.aliases,
  });

  // fs / child_process / path need no interception here: the real builtin
  // module objects were patched in place above, so every require — entry script,
  // relative helper module, createRequire, process.getBuiltinModule — already
  // returns the cwd-observing, tracked modules.
  const scriptRequire = new Proxy(jiti, {
    apply(target, thisArg, args) {
      const [specifier] = args;
      if (specifier === "process" || specifier === "node:process") return scriptProcess;
      return Reflect.apply(target, thisArg, args);
    },
  });

  // jiti's transform rewrites dynamic `import()` to `jitiImport(...)`; provide
  // the binding so `await import(...)` works. node builtins resolve through
  // the ESM loader, whose named exports were re-linked by
  // syncBuiltinESMExports above, so they observe the patched modules (specs/script-tool.md#execution-model).
  const jitiImport = async (specifier: string): Promise<unknown> => {
    if (specifier === "process" || specifier === "node:process") return scriptProcess;
    return jiti.import(specifier);
  };

  let mod: { default: unknown } | undefined;
  try {
    const cjs = jiti.transform({
      source: data.code,
      filename: data.filename,
      ts: true,
      // A top-level `return` is legal (specs/script-tool.md#module-contract), in plain and in
      // TypeScript source; the parser allows it outside a function, and the async wrapper below
      // runs it.
      babel: { parserOpts: { allowReturnOutsideFunction: true } },
    });
    if (typeof cjs !== "string" || cjs.length === 0) {
      throw new Error("jiti.transform returned empty output");
    }
    const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
    const bindings = {
      module: moduleObj,
      exports: moduleObj.exports,
      require: scriptRequire,
      jitiImport,
      __filename: data.filename,
      __dirname: dirname(data.filename),
      input: data.input,
      tools: scriptTools,
      dent: scriptDent,
      Buffer,
      process: scriptProcess,
      console: scriptConsole,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      clearImmediate,
      queueMicrotask,
      URL,
      URLSearchParams,
      TextDecoder,
      TextEncoder,
      AbortController,
      AbortSignal,
      fetch,
      crypto,
      structuredClone,
      globalThis: scriptGlobal,
      global: scriptGlobal,
    };
    // Async function bodies never yield completion values, so a bare final
    // expression is only observable when the code runs as a plain script.
    // A plain script rejects a top-level `await`, a top-level `return`, and a
    // `var` that redeclares a binding name; those run in the async-IIFE wrapper
    // instead (completion falls back to undefined, which
    // specs/script-tool.md#module-contract requires for a `return`). The probe
    // above decides the top-level `await` case by compiling, so `await` in a
    // comment, string, template, regex, or nested function keeps the plain
    // script path.
    const strict = '"use strict";';
    const names = Object.keys(bindings).filter((n) => n !== "globalThis" && n !== "global");
    // The user code sits in its own block, so its own `const`/`let`/`function`/
    // `class` declaration of a binding name shadows the prologue; a block keeps
    // the script's completion value (specs/script-tool.md#module-contract).
    const prologue =
      `${strict}\n` +
      `const __piDent = __piDentBindings;\n` +
      `const { ${names.join(", ")} } = __piDent;\n` +
      `const { globalThis, global } = __piDent; {\n`;
    let script: vm.Script | undefined;
    if (cjs.startsWith(strict) && !hasTopLevelAwait(cjs.slice(strict.length))) {
      try {
        script = new vm.Script(`${prologue}${cjs.slice(strict.length)}\n}`, {
          filename: data.filename,
          lineOffset: -4,
        });
      } catch {
        script = undefined;
      }
    }
    let topLevelReturn: TopLevelReturnOutcome | undefined;
    let completion: unknown;
    if (script === undefined) {
      // A top-level `return` stops the async wrapper, so its operand is what the
      // wrapper settles with; a body that ends normally returns the sentinel
      // instead, which tells the run that no top-level `return` executed
      // (specs/script-tool.md#module-contract). Its name is random per run, so a
      // script cannot collide with it, and the strict wrapper denies
      // `arguments.callee`, through which a script could read the name.
      const normal = `__piDentNormal_${crypto.randomUUID().replaceAll("-", "")}`;
      const wrapped =
        `"use strict"; const ${normal} = Symbol("normal"); return (async () => {\n` +
        `${cjs}\n` +
        `return ${normal}; })().then((value) => ` +
        `(value === ${normal} ? { returned: false } : { returned: true, value }));`;
      const executeScript = vm.compileFunction(wrapped, Object.keys(bindings), {
        filename: data.filename,
        lineOffset: -1,
        columnOffset: 0,
      });
      topLevelReturn = topLevelReturnOutcome(
        await executeScript.call(scriptGlobal, ...Object.values(bindings)),
      );
    } else {
      Reflect.set(globalThis, "__piDentBindings", bindings);
      try {
        completion = script.runInThisContext();
        // The strict directive and CJS export plumbing leak as the completion
        // value when the final statement is not an expression (specs/script-tool.md#module-contract:
        // undefined then).
        if (completion === "use strict" || completion === moduleObj.exports) {
          completion = undefined;
        }
      } finally {
        Reflect.deleteProperty(globalThis, "__piDentBindings");
      }
    }
    const exportsValue: unknown = moduleObj.exports;
    // jiti reports a parse failure as a module exporting __JITI_ERROR__, not as a throw.
    const compileError = jitiCompileError(exportsValue);
    if (compileError !== undefined) throw compileError;
    if (topLevelReturn !== undefined && topLevelReturn.returned) {
      // A top-level `return` executed: its operand is the return value, ahead of a
      // default export, `module.exports`, and the completion value
      // (specs/script-tool.md#module-contract).
      mod = { default: topLevelReturn.value };
    } else if (
      exportsValue !== null &&
      typeof exportsValue === "object" &&
      "default" in exportsValue
    ) {
      mod = { default: exportsValue.default };
    } else if (
      // `module.exports = <primitive or null>`: the value itself is the return
      // value. Reading a property from a primitive (`"default" in 5`) throws an
      // internal TypeError, and functions are not structured-cloneable, so a
      // plain `module.exports = function` keeps the completion-value fallback.
      (exportsValue === null ||
        (typeof exportsValue !== "object" && typeof exportsValue !== "function")) &&
      exportsValue !== undefined
    ) {
      mod = { default: exportsValue };
    } else if (completion !== undefined) {
      // No default export: the completion value is the return value (specs/script-tool.md#module-contract).
      mod = { default: completion };
    }
  } catch (err) {
    closeStateWatchers();
    // The exit already settled the run (specs/script-tool.md#execution-model); the worker stays up for the
    // runner's termination and the reaping of the tree it kills (specs/script-tool.md#timeout-delivery).
    if (exitCalled || isScriptExit(err)) return;
    const e = err instanceof Error ? err : new Error(String(err));
    reportError(e, err);
    return;
  }
  closeStateWatchers();
  // A script that caught the exit's error reaches its own end; its run already
  // settled as exit-called, so there is no result to report.
  if (exitCalled) return;
  // Plugin UI calls classify the raw return value before structured cloning,
  // so non-cloneable values (functions, symbols) are never turned into strings
  // and `undefined` maps to `null` (specs/plugin-ui.md#ui-feed).
  if (data.uiCall === true) {
    const rawExported: unknown = mod?.default;
    let uiReturn: { ok: true; json: string } | { ok: false; error: string };
    if (rawExported === undefined) {
      uiReturn = { ok: true, json: "null" };
    } else {
      try {
        uiReturn = { ok: true, json: serializeUiJson(rawExported, "Return value") };
      } catch (err) {
        uiReturn = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    try {
      port.postMessage({ type: "result", uiReturn });
      // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
    } catch {
      // Port closed.
    }
    return;
  }
  // specs/script-tool.md#module-contract: a return value that cannot be structured-cloned degrades, without
  // failing the run, to the `<non-cloneable: <error>>` marker string. The check
  // happens here, where the original value still exists. A value that clones
  // (a class instance becomes a plain object) keeps its original for rendering:
  // the render must show the real prototype (specs/script-tool.md#result-contract), so it happens before
  // the clone below.
  let exported: unknown = mod?.default;
  try {
    structuredClone(exported);
  } catch (cloneErr) {
    exported = `<non-cloneable: ${String(cloneErr)}>`;
  }
  const rendered = renderReturn(exported);
  try {
    port.postMessage({
      type: "result",
      rendered: rendered.rendered,
      render: rendered.render,
      json: rendered.json,
      returnValue:
        rendered.jsonValue === undefined
          ? { type: "non-json-return-value", representation: rendered.rendered }
          : rendered.jsonValue,
    });
    // ast-grep-ignore: no-empty-catch -- port closed: the main thread is gone
  } catch {
    // Port closed.
  }
})();
