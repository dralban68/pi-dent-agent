/**
 * The extension task API's channel on the main session's event bus and on the bus of every child
 * session (specs/extension-task-api.md#channel, specs/extension-task-api.md#buses): the `probe`,
 * `register`, and `find` requests other extensions emit, answered synchronously into the
 * request's `result`, all served by one job table.
 */

import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskRegistry } from "../registry.ts";
import { type Diagnostic, errorMessage } from "../util.ts";
import { findFields, registerFields } from "./checks.ts";
import { JobTable } from "./jobs.ts";

export const EXTENSION_TASK_CHANNEL = "pi-dent:extension-task:v1";

const ACTION_ERROR = 'action must be "probe", "register" or "find"';
const UNKNOWN_TOOL_CALL = "toolCallId names no tool execution of the session";

/** The main session, once its `session_start` handler created its task registry. */
interface LiveSession {
  registry: () => TaskRegistry;
  cwd: () => string;
  modelRegistry: () => unknown;
}

/** An ended main session keeps its registry, whose running rows `find` still reports (specs/extension-task-api.md#find). */
type MainSession =
  | { state: "unstarted" }
  | { state: "ended"; registry: TaskRegistry | undefined }
  | ({ state: "live" } & LiveSession);

export interface ExtensionTaskDeps {
  /** Whether the main session has started a tool execution with this ID. */
  started(toolCallId: string): boolean;
  /** The cohort ID of a row that tool call registers (specs/task-registry.md#cohorts). */
  cohortFor(toolCallId: string): string;
  /** Forget the tool executions of the previous main session. */
  clear(): void;
}

interface Bus {
  on(channel: string, handler: (data: unknown) => void): unknown;
}

/** A child session whose extensions' bus pi-dent answers on (specs/extension-task-api.md#buses). */
export interface ChildSessionTasks {
  /** The task registry of the attempt running now, or of the last one (specs/task-registry.md#nesting); none before the first. */
  registry(): TaskRegistry | undefined;
  /** The child session's working directory (specs/task-ledger.md#ledger-row). */
  cwd: string;
  /** The child session's tool executions and the cohorts of the rows they register. */
  calls: Pick<ExtensionTaskDeps, "started" | "cohortFor">;
}

/** What a dispatch needs to give a child session's extensions their bus (specs/extension-task-api.md#buses). */
export interface ChildBuses {
  subscribeChild(bus: Bus, child: ChildSessionTasks, report: (message: string) => void): void;
}

/** The registering session of a request: the session whose bus carried it (specs/extension-task-api.md#buses). */
interface RegisteringSession {
  /** Its live task registry and working directory, or the cause it has none (specs/extension-task-api.md#register). */
  liveRegistry(): { registry: TaskRegistry; cwd: string } | string;
  /** The registry whose running rows `find` reports (specs/extension-task-api.md#find). */
  findRegistry(): TaskRegistry | undefined;
  started(toolCallId: string): boolean;
  cohortFor(toolCallId: string): string;
}

type Result = Record<string, unknown>;

/** Whether `value` is an object a result can be set on (specs/extension-task-api.md#channel). */
function isRequest(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.isExtensible(value);
}

/** The extension task API of one extension instance, its main session, and every child session under it. */
export class ExtensionTasks implements ChildBuses {
  private session: MainSession = { state: "unstarted" };
  private readonly jobs: JobTable;
  private readonly main: RegisteringSession;

  constructor(deps: ExtensionTaskDeps) {
    this.jobs = new JobTable(() =>
      this.session.state === "live" ? this.session.modelRegistry() : undefined,
    );
    this.main = {
      liveRegistry: () => this.mainRegistry(),
      findRegistry: () => {
        const session = this.session;
        if (session.state === "live") return session.registry();
        return session.state === "ended" ? session.registry : undefined;
      },
      started: (toolCallId) => deps.started(toolCallId),
      cohortFor: (toolCallId) => deps.cohortFor(toolCallId),
    };
  }

  /** specs/extension-task-api.md#buses: subscribe on the instance's own bus; a failure is reported. */
  subscribe(bus: Bus | undefined, report: (message: string) => void): void {
    this.listen(bus, this.main, report);
  }

  /**
   * specs/extension-task-api.md#buses: subscribe on a child session's bus before its first
   * extension factory runs; its requests register into the task registry of the child's running
   * attempt, and `register` is refused once the main session has ended, then while no attempt
   * runs (specs/extension-task-api.md#register).
   */
  subscribeChild(bus: Bus, child: ChildSessionTasks, report: (message: string) => void): void {
    this.listen(
      bus,
      {
        liveRegistry: () => {
          // A job registered after the main session ended would escape its cancel
          // (specs/extension-task-api.md#session-end).
          const main = this.mainRegistry();
          if (main === "the session has ended") return main;
          const registry = child.registry();
          if (registry?.live !== true) return "no attempt of the session runs";
          return { registry, cwd: child.cwd };
        },
        findRegistry: () => child.registry(),
        started: (toolCallId) => child.calls.started(toolCallId),
        cohortFor: (toolCallId) => child.calls.cohortFor(toolCallId),
      },
      report,
    );
  }

  private listen(
    bus: Bus | undefined,
    session: RegisteringSession,
    report: (message: string) => void,
  ): void {
    if (typeof bus?.on !== "function") {
      report("extension task API: the event bus offers no subscription");
      return;
    }
    try {
      bus.on(EXTENSION_TASK_CHANNEL, (request) => this.answerFor(session, request));
    } catch (error) {
      report(`extension task API: failed to subscribe: ${errorMessage(error)}`);
    }
  }

  /** The main session's task registry was created (specs/task-registry.md#ownership). */
  sessionStarted(session: LiveSession): void {
    this.session = { state: "live", ...session };
  }

  /**
   * The main session's task registry ended (specs/extension-task-api.md#session-end): cancel every
   * job; resolves once each has left the job table, at most one stop grace later.
   */
  sessionEnded(): Promise<void> {
    const registry = this.session.state === "live" ? this.session.registry() : undefined;
    this.session = { state: "ended", registry };
    this.jobs.cancelAll();
    return this.jobs.whenEmpty();
  }

  /** Answer one request of the main session's bus during its emission (specs/extension-task-api.md#channel). */
  answer(request: unknown): void {
    this.answerFor(this.main, request);
  }

  private answerFor(session: RegisteringSession, request: unknown): void {
    if (!isRequest(request)) return;
    request.result = this.result(session, request);
  }

  private result(session: RegisteringSession, request: Record<string, unknown>): Result {
    switch (request.action) {
      case "probe":
        return { ok: true, api: 1 };
      case "register":
        return this.register(session, request);
      case "find":
        return this.find(session, request);
      default:
        return { ok: false, error: ACTION_ERROR };
    }
  }

  /** The live registry of the main session, or the cause it is not live (specs/extension-task-api.md#register). */
  private mainRegistry(): { registry: TaskRegistry; cwd: string } | string {
    const session = this.session;
    if (session.state === "unstarted") return "the session has not started";
    if (session.state === "ended") return "the session has ended";
    const registry = session.registry();
    if (!registry.live) return "the session has ended";
    return { registry, cwd: session.cwd() };
  }

  private register(session: RegisteringSession, request: Record<string, unknown>): Result {
    const fields = registerFields(request);
    if (typeof fields === "string") return { ok: false, error: fields };
    const live = session.liveRegistry();
    if (typeof live === "string") return { ok: false, error: `task registry is not live: ${live}` };
    const { toolCallId } = fields;
    const started = toolCallId !== undefined && session.started(toolCallId);
    const { taskId, joined } = this.jobs.register(fields, {
      ...live,
      // A row without a registering tool call gets a fresh cohort (specs/extension-task-api.md#register).
      cohort: started ? session.cohortFor(toolCallId) : `extension-${randomUUID()}`,
      toolCallId: started ? toolCallId : undefined,
    });
    const warning = toolCallId !== undefined && !started ? { warning: UNKNOWN_TOOL_CALL } : {};
    return { ok: true, taskId, joined, ...warning };
  }

  private find(session: RegisteringSession, request: Record<string, unknown>): Result {
    const fields = findFields(request);
    if (typeof fields === "string") return { ok: false, error: fields };
    const { extension, key } = fields;
    return { ok: true, ...this.jobs.find(extension, key, session.findRegistry()) };
  }
}

/**
 * A child session's own event bus, created as the host creates one, the extension task API
 * answering on it for `child` when given (specs/extension-task-api.md#buses).
 */
export function childEventBus(
  tasks: ChildBuses | undefined,
  child: ChildSessionTasks | undefined,
  report: (message: string) => void,
): EventBus {
  const bus = createEventBus();
  if (child !== undefined) tasks?.subscribeChild(bus, child, report);
  return bus;
}

/**
 * Answer the extension task API on the instance's own bus (specs/extension-task-api.md#buses).
 * The handlers registered here run after pi-dent's own `session_start`, which creates the main
 * session's task registry, and after its `session_shutdown`, which ends it
 * (specs/extension-task-api.md#session-end); the host awaits each handler in registration order.
 */
export function wireExtensionTasks(
  pi: Pick<ExtensionAPI, "on" | "events">,
  calls: ExtensionTaskDeps,
  registry: () => TaskRegistry,
  report: (diagnostic: Diagnostic) => void,
): ExtensionTasks {
  const tasks = new ExtensionTasks(calls);
  tasks.subscribe(pi.events, (message) => report({ level: "warning", message }));
  pi.on("session_start", (_event, ctx) => {
    // A tool call ID of an earlier session names no tool execution of this one
    // (specs/extension-task-api.md#register).
    calls.clear();
    tasks.sessionStarted({
      registry,
      cwd: () => ctx.cwd,
      modelRegistry: () => ctx.modelRegistry,
    });
  });
  pi.on("session_shutdown", () => tasks.sessionEnded());
  return tasks;
}
