import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { HostSession } from "../../lib/host.ts";
import { TaskRegistry, type TaskObserver } from "../../lib/registry.ts";
import { EXTENSION_TASK_CHANNEL, ExtensionTasks } from "../../lib/extension/channel.ts";

/** The extension task API on a host event bus, its main session's registry, and what reached them. */
export interface Harness {
  tasks: ExtensionTasks;
  registry: TaskRegistry;
  /** Completion notifications the main session's host accepted. */
  notices: string[];
  /** Tool executions the main session has started. */
  started: Set<string>;
  /** The main session's model registry as its extension context reads now; replaceable. */
  modelRegistry: object;
  /** Start the main session, its task registry `registry` unless another is given. */
  start(registry?: TaskRegistry): void;
  /** Emit `request` on the channel and return its `result`. */
  emit(request: object): unknown;
  /** Emit a `register` request and return its result as an object. */
  register(fields: Record<string, unknown>): Record<string, unknown>;
}

export function registryWithHost(notices: string[], observer?: TaskObserver): TaskRegistry {
  const host = { notify: (message: string) => notices.push(message) } as unknown as HostSession;
  return new TaskRegistry(() => host, undefined, undefined, observer);
}

export function harness(observer?: TaskObserver): Harness {
  const notices: string[] = [];
  const registry = registryWithHost(notices, observer);
  const started = new Set<string>();
  const tasks = new ExtensionTasks({
    started: (toolCallId) => started.has(toolCallId),
    cohortFor: (toolCallId) => `cohort-of-${toolCallId}`,
    clear: () => started.clear(),
  });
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
    started,
    modelRegistry: { name: "main model registry" },
    start: (live = registry) =>
      tasks.sessionStarted({
        registry: () => live,
        cwd: () => "/work",
        modelRegistry: () => h.modelRegistry,
      }),
    emit,
    register: (fields) =>
      emit({ action: "register", extension: "web-fetch", label: "reformat", ...fields }) as Record<
        string,
        unknown
      >,
  };
  return h;
}

/** A `run` the test settles by hand, recording each controller it was called with. */
export interface ManualRun {
  run: (controller: unknown) => Promise<unknown>;
  controllers: Controller[];
  settle(value: unknown): void;
  fail(error: unknown): void;
}

export interface Controller {
  taskId: string;
  signal: AbortSignal;
  progress(update: unknown): void;
  modelRegistry: unknown;
}

export function manualRun(): ManualRun {
  let settle: (value: unknown) => void = () => {};
  let fail: (error: unknown) => void = () => {};
  const promise = new Promise<unknown>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const controllers: Controller[] = [];
  return {
    run: (controller) => {
      controllers.push(controller as Controller);
      return promise;
    },
    controllers,
    settle: (value) => settle(value),
    fail: (error) => fail(error),
  };
}

/** A `run` that settles `cancelled` as soon as its signal aborts, with the abort reason's message. */
export function stoppableRun(
  controllers: Controller[] = [],
): (controller: unknown) => Promise<unknown> {
  return (raw) => {
    const controller = raw as Controller;
    controllers.push(controller);
    return new Promise((resolve) => {
      controller.signal.addEventListener("abort", () => {
        const reason = controller.signal.reason as Error;
        resolve({ status: "cancelled", result: `stopped: ${reason.name}: ${reason.message}` });
      });
    });
  };
}

/** Let every queued microtask and promise reaction run. */
export function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
