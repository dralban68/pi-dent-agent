import { after, afterEach } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { HostSession } from "../../lib/host.ts";
import { TaskRegistry, type TaskObserver } from "../../lib/registry.ts";
import { EXTENSION_TASK_CHANNEL, ExtensionTasks } from "../../lib/extension/channel.ts";
import type { CompletionRegistry } from "../../lib/extension/complete.ts";
import type { WorkerSeam } from "../../lib/extension/thread.ts";
import type { MessageUsage } from "../../lib/usage.ts";

/** Every file the tests of this folder write: job modules, agent directories. */
export const root = mkdtempSync(join(tmpdir(), "pi-dent-extension-task-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** Write a job module at `path` under the test root and return its `file:` URL. */
export function jobModule(path: string, source: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  return pathToFileURL(file).href;
}

/**
 * A TypeScript job module the test drives over a BroadcastChannel named by its input's `channel`:
 * it reports `ran` once `run` is called, then obeys each command (specs/extension-task-api.md#module).
 */
const REMOTE_SOURCE = `
type Controller = {
  signal: AbortSignal;
  progress(update: unknown): void;
  complete(request: unknown, options?: unknown): Promise<unknown>;
};
export async function run(input: { channel: string; stopOnAbort?: boolean; completeOnAbort?: unknown }, controller: Controller): Promise<unknown> {
  const channel = new BroadcastChannel(input.channel);
  const send = (event: Record<string, unknown>): void => channel.postMessage(event);
  const answerFailure = (id: unknown, error: Error & { code?: unknown; detail?: unknown }) => ({
    event: "answer",
    id,
    ok: false,
    code: error.code,
    message: error.message,
    ...("detail" in error ? { detail: error.detail } : {}),
    isError: error instanceof Error,
  });
  const aborters = new Map<number, AbortController>();
  return new Promise((resolve, reject) => {
    controller.signal.addEventListener("abort", () => {
      const reason = controller.signal.reason as Error & { code?: unknown };
      send({
        event: "aborted",
        name: reason.name,
        message: reason.message,
        code: reason.code,
        hasDetail: "detail" in reason,
        isError: reason instanceof Error,
      });
      if (input.completeOnAbort !== undefined) {
        controller.complete(input.completeOnAbort).then(
          (value) => send({ event: "answer", id: "after-abort", ok: true, value }),
          (error: Error & { code?: unknown; detail?: unknown }) => send(answerFailure("after-abort", error)),
        );
      }
      if (input.stopOnAbort) resolve({ status: "cancelled", result: "stopped: " + reason.message });
    });
    channel.onmessage = (message: MessageEvent) => {
      const command = message.data as Record<string, any>;
      switch (command.do) {
        case "settle": resolve(command.value); break;
        case "reject": reject(new Error(command.message)); break;
        case "progress":
          try { controller.progress(command.update); send({ event: "progressed" }); }
          catch (error) {
            const failure = error as Error & { code?: unknown };
            send({
              event: "progress-error",
              name: failure.name,
              message: failure.message,
              code: failure.code,
              hasDetail: "detail" in failure,
            });
          }
          break;
        case "write":
          for (const chunk of command.chunks) {
            if (typeof chunk === "string") (process as any)[command.stream].write(chunk);
            else (process as any)[command.stream].write(new Uint8Array(chunk));
          }
          send({ event: "written" });
          break;
        case "log": console.log(command.text); console.error(command.text + "!"); send({ event: "written" }); break;
        case "complete": {
          const aborter = new AbortController();
          aborters.set(command.id, aborter);
          if (command.preAbort) aborter.abort();
          const options = command.abortable ? { ...command.options, signal: aborter.signal } : command.options;
          controller.complete(command.request, options).then(
            (value) => send({ event: "answer", id: command.id, ok: true, value }),
            (error: Error & { code?: unknown; detail?: unknown }) => send(answerFailure(command.id, error)),
          );
          break;
        }
        case "abort": aborters.get(command.id)?.abort(); break;
        case "exit": process.exit(command.code); break;
        case "throw-later": setTimeout(() => { throw new Error(command.message); }); break;
        case "spin": for (;;) {} 
      }
    };
    send({ event: "ran", input, keys: Object.keys(controller) });
  });
}
`;

/** The remote job module's URL. */
export const remoteModule = jobModule("remote/remote.ts", REMOTE_SOURCE);

/** The test's side of a remote job's channel. */
export class Remote {
  readonly name = `remote-${randomUUID()}`;
  readonly events: Array<Record<string, unknown>> = [];
  private readonly channel = new BroadcastChannel(this.name);

  constructor() {
    this.channel.onmessage = (message: MessageEvent) => {
      this.events.push(message.data as Record<string, unknown>);
    };
    this.channel.unref();
  }

  /** The job input naming this channel. */
  input(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { channel: this.name, ...extra };
  }

  send(command: Record<string, unknown>): void {
    this.channel.postMessage(command);
  }

  /** The first event named `event`, removed once it arrived. */
  async next(event: string): Promise<Record<string, unknown>> {
    await until(() => this.events.some((one) => one.event === event), `the ${event} event`);
    const at = this.events.findIndex((one) => one.event === event);
    return this.events.splice(at, 1)[0] as Record<string, unknown>;
  }

  close(): void {
    this.channel.close();
  }
}

/** Resolves once `check` holds; fails naming `what` after ten seconds. */
export async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never reached ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** The extension task API on a host event bus, its main session's registry, and what reached them. */
export interface Harness {
  tasks: ExtensionTasks;
  registry: TaskRegistry;
  /** Completion notifications the main session's host accepted. */
  notices: string[];
  /** Diagnostics the API reported. */
  reports: string[];
  /** Messages the usage tally took. */
  tallied: Array<MessageUsage | undefined>;
  /** Tool executions the main session has started. */
  started: Set<string>;
  /** The main session's agent directory. */
  agentDir: string;
  /** The main session's model registry as its extension context reads now; replaceable. */
  modelRegistry: CompletionRegistry | undefined;
  /** Start the main session, its task registry `registry` unless another is given. */
  start(registry?: TaskRegistry): void;
  /** Wait for the worker check. */
  ready(): Promise<boolean>;
  /** Emit `request` on the channel and return its `result`. */
  emit(request: object): unknown;
  /** Emit a `register` request of the remote module and return its result as an object. */
  register(fields: Record<string, unknown>): Record<string, unknown>;
}

export function registryWithHost(notices: string[], observer?: TaskObserver): TaskRegistry {
  const host = { notify: (message: string) => notices.push(message) } as unknown as HostSession;
  return new TaskRegistry(() => host, undefined, undefined, observer);
}

/** Every harness of the running test, whose session ends after it, so no job outlives its test. */
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.tasks.sessionEnded();
});

export interface HarnessOptions {
  observer?: TaskObserver;
  seam?: WorkerSeam;
  /** Where job workers start from, apart from the worker check. */
  jobBootstrap?: URL;
}

export function harness(options: HarnessOptions = {}): Harness {
  const notices: string[] = [];
  const reports: string[] = [];
  const tallied: Array<MessageUsage | undefined> = [];
  const registry = registryWithHost(notices, options.observer);
  const started = new Set<string>();
  const agentDir = mkdtempSync(join(root, "agents-"));
  const tasks = new ExtensionTasks(
    {
      started: (toolCallId) => started.has(toolCallId),
      cohortFor: (toolCallId) => `cohort-of-${toolCallId}`,
      clear: () => started.clear(),
    },
    {
      report: (message) => reports.push(message),
      tally: (usage) => tallied.push(usage),
      seam: options.seam,
      jobBootstrap: options.jobBootstrap,
    },
  );
  const bus = createEventBus();
  tasks.subscribe(bus, (message) => {
    throw new Error(`unexpected report: ${message}`);
  });
  const emit = (request: object): unknown => {
    bus.emit(EXTENSION_TASK_CHANNEL, request);
    return (request as { result?: unknown }).result;
  };
  const h: Harness = {
    tasks,
    registry,
    notices,
    reports,
    tallied,
    started,
    agentDir,
    modelRegistry: undefined,
    start: (live = registry) =>
      tasks.sessionStarted({
        registry: () => live,
        cwd: () => "/work",
        agentDir: () => h.agentDir,
        modelRegistry: () => h.modelRegistry,
      }),
    ready: () => (emit({ action: "probe" }) as { ready: Promise<boolean> }).ready,
    emit,
    register: (fields) =>
      emit({
        action: "register",
        extension: "web-fetch",
        label: "reformat",
        module: remoteModule,
        // A job without a channel of its own stops at its cancel.
        input: { stopOnAbort: true },
        ...fields,
      }) as Record<string, unknown>,
  };
  harnesses.push(h);
  return h;
}

/** A started harness whose worker check has succeeded. */
export async function readyHarness(options: HarnessOptions = {}): Promise<Harness> {
  const h = harness(options);
  h.start();
  if (!(await h.ready())) throw new Error(`the worker check failed: ${h.reports.join("; ")}`);
  return h;
}

/** Let every queued microtask and promise reaction run. */
export function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
