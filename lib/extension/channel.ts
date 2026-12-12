/**
 * The extension task API's channel on the main session's event bus
 * (specs/extension-task-api.md#channel): the `probe`, `register`, and `find` requests other
 * extensions emit, answered synchronously into the request's `result`.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

type Result = Record<string, unknown>;

/** Whether `value` is an object a result can be set on (specs/extension-task-api.md#channel). */
function isRequest(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.isExtensible(value);
}

/** The extension task API of one extension instance and its main session. */
export class ExtensionTasks {
  private session: MainSession = { state: "unstarted" };
  private readonly jobs: JobTable;
  private readonly deps: ExtensionTaskDeps;

  constructor(deps: ExtensionTaskDeps) {
    this.deps = deps;
    this.jobs = new JobTable(() =>
      this.session.state === "live" ? this.session.modelRegistry() : undefined,
    );
  }

  /** specs/extension-task-api.md#buses: subscribe on the instance's own bus; a failure is reported. */
  subscribe(bus: Bus | undefined, report: (message: string) => void): void {
    if (typeof bus?.on !== "function") {
      report("extension task API: the event bus offers no subscription");
      return;
    }
    try {
      bus.on(EXTENSION_TASK_CHANNEL, (request) => this.answer(request));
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

  /** Answer one request during its emission (specs/extension-task-api.md#channel). */
  answer(request: unknown): void {
    if (!isRequest(request)) return;
    request.result = this.result(request);
  }

  private result(request: Record<string, unknown>): Result {
    switch (request.action) {
      case "probe":
        return { ok: true, api: 1 };
      case "register":
        return this.register(request);
      case "find":
        return this.find(request);
      default:
        return { ok: false, error: ACTION_ERROR };
    }
  }

  /** The live registry of the main session, or the cause it is not live (specs/extension-task-api.md#register). */
  private liveRegistry(): { registry: TaskRegistry; cwd: string } | string {
    const session = this.session;
    if (session.state === "unstarted") return "the session has not started";
    if (session.state === "ended") return "the session has ended";
    const registry = session.registry();
    if (!registry.live) return "the session has ended";
    return { registry, cwd: session.cwd() };
  }

  private register(request: Record<string, unknown>): Result {
    const fields = registerFields(request);
    if (typeof fields === "string") return { ok: false, error: fields };
    const live = this.liveRegistry();
    if (typeof live === "string") return { ok: false, error: `task registry is not live: ${live}` };
    const { toolCallId } = fields;
    const started = toolCallId !== undefined && this.deps.started(toolCallId);
    const { taskId, joined } = this.jobs.register(fields, {
      ...live,
      // A row without a registering tool call gets a fresh cohort (specs/extension-task-api.md#register).
      cohort: started ? this.deps.cohortFor(toolCallId) : `extension-${randomUUID()}`,
      toolCallId: started ? toolCallId : undefined,
    });
    const warning = toolCallId !== undefined && !started ? { warning: UNKNOWN_TOOL_CALL } : {};
    return { ok: true, taskId, joined, ...warning };
  }

  private find(request: Record<string, unknown>): Result {
    const fields = findFields(request);
    if (typeof fields === "string") return { ok: false, error: fields };
    const { extension, key } = fields;
    const session = this.session;
    const registry =
      session.state === "live"
        ? session.registry()
        : session.state === "ended"
          ? session.registry
          : undefined;
    return { ok: true, ...this.jobs.find(extension, key, registry) };
  }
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
