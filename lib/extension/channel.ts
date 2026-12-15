/**
 * The extension task API's channel on the main session's event bus and on the bus of every child
 * session (specs/extension-task-api.md#channel, specs/extension-task-api.md#buses): the `probe`,
 * `register`, `find`, and `cancel` requests other extensions emit, answered synchronously into the
 * request's `result`, all served by one job table.
 */

import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskRegistry } from "../registry.ts";
import type { MessageUsage } from "../usage.ts";
import { type Diagnostic, errorMessage } from "../util.ts";
import { cancelFields, findFields, registerFields } from "./checks.ts";
import type { CompletionRegistry } from "./complete.ts";
import { JobTable } from "./jobs.ts";
import { DEFAULT_WORKER_SEAM, WorkerCheck, type WorkerSeam } from "./thread.ts";

export const EXTENSION_TASK_CHANNEL = "pi-dent:extension-task:v2";

const ACTION_ERROR = 'action must be "probe", "register", "find" or "cancel"';
const UNKNOWN_TOOL_CALL = "toolCallId names no tool execution of the session";

/** The codes a failed answer carries (specs/extension-task-api.md#channel). */
type AnswerCode =
  | "unknown-action"
  | "invalid-request"
  | "registry-not-live"
  | "workers-pending"
  | "workers-unavailable";

/** The message each code gives, from its subject (specs/extension-task-api.md#channel). */
const ANSWER_MESSAGE: Record<AnswerCode, (subject: string) => string> = {
  "unknown-action": () => ACTION_ERROR,
  "invalid-request": (error) => error,
  "registry-not-live": (cause) => `task registry is not live: ${cause}`,
  "workers-pending": () => "job workers are not checked yet",
  "workers-unavailable": () => "job workers are not available",
};

/** The codes whose message ends in `<cause>` (specs/extension-task-api.md#channel): their answer carries it as `detail`. */
const WITH_DETAIL = new Set<AnswerCode>(["registry-not-live"]);

/** The failed answer of a code, its message built here from the subject (specs/extension-task-api.md#channel). Why: the subject is the detail too, for the codes that carry one. */
function answerFailure(code: AnswerCode, subject = ""): Result {
  const answer: Result = { ok: false, code, error: ANSWER_MESSAGE[code](subject) };
  if (WITH_DETAIL.has(code)) answer.detail = subject;
  return answer;
}

interface LiveSession {
  registry: () => TaskRegistry;
  cwd: () => string;
  /** The main session's agent directory (specs/agent-tool.md#child-session). */
  agentDir: () => string;
  modelRegistry: () => CompletionRegistry | undefined;
}

/** An ended main session keeps its registry, whose running rows `find` still reports (specs/extension-task-api.md#find). */
type MainSession =
  | { state: "unstarted" }
  | {
      state: "ended";
      registry: TaskRegistry | undefined;
      modelRegistry: LiveSession["modelRegistry"] | undefined;
    }
  | ({ state: "live" } & LiveSession);

export interface ExtensionTaskDeps {
  started(toolCallId: string): boolean;
  /** The cohort ID of a row that tool call registers (specs/task-registry.md#cohorts). */
  cohortFor(toolCallId: string): string;
  clear(): void;
}

export interface ExtensionTaskHost {
  /** One diagnostic (specs/config-file.md#diagnostics). */
  report(message: string): void;
  /** The usage tally takes every message an extension row's `usage` takes (specs/agent-tool.md#usage). */
  tally?: ((usage: MessageUsage | undefined) => void) | undefined;
  /** Where job workers start from; tests replace it (specs/extension-task-api.md#worker). */
  seam?: WorkerSeam | undefined;
  /** specs/extension-task-api.md#worker: the bootstrap of job workers other than the worker check; tests replace it. */
  jobBootstrap?: URL | undefined;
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
  /** The child session's agent directory, where its rows' result spills go (specs/extension-task-api.md#settlement). */
  agentDir: string;
  calls: Pick<ExtensionTaskDeps, "started" | "cohortFor">;
}

/** What a dispatch needs to give a child session's extensions their bus (specs/extension-task-api.md#buses). */
export interface ChildBuses {
  subscribeChild(bus: Bus, child: ChildSessionTasks, report: (message: string) => void): void;
}

interface LiveRegistry {
  registry: TaskRegistry;
  cwd: string;
  agentDir: string;
}

/** The registering session of a request: the session whose bus carried it (specs/extension-task-api.md#buses). */
interface RegisteringSession {
  /** Its live task registry, or the cause it has none (specs/extension-task-api.md#register). */
  liveRegistry(): LiveRegistry | string;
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

export class ExtensionTasks implements ChildBuses {
  private session: MainSession = { state: "unstarted" };
  private readonly jobs: JobTable;
  private readonly main: RegisteringSession;
  private readonly check: WorkerCheck;

  /** Starts the worker check (specs/extension-task-api.md#worker); it is not awaited. */
  constructor(deps: ExtensionTaskDeps, host: ExtensionTaskHost) {
    const seam = host.seam ?? DEFAULT_WORKER_SEAM;
    this.check = new WorkerCheck(seam, (message) => host.report(message));
    this.jobs = new JobTable({
      bootstrap: host.jobBootstrap ?? seam.bootstrap,
      report: (message) => host.report(message),
      tally: (usage) => host.tally?.(usage),
      modelRegistry: () => {
        const session = this.session;
        return session.state === "unstarted" ? undefined : session.modelRegistry?.();
      },
    });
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
          // specs/extension-task-api.md#session-end: a job registered after the main session ended would escape its cancel.
          const main = this.mainRegistry();
          if (main === "the session has ended") return main;
          const registry = child.registry();
          if (registry?.live !== true) return "no attempt of the session runs";
          return { registry, cwd: child.cwd, agentDir: child.agentDir };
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
   * job; resolves once each has left the job table, at most one stop grace later and the exit of
   * the workers terminated then, each job's `onEnd` called.
   */
  sessionEnded(): Promise<void> {
    const session = this.session;
    this.session =
      session.state === "live"
        ? { state: "ended", registry: session.registry(), modelRegistry: session.modelRegistry }
        : { state: "ended", registry: undefined, modelRegistry: undefined };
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
        return { ok: true, api: 2, workers: this.check.state, ready: this.check.ready };
      case "register":
        return this.register(session, request);
      case "find":
        return this.find(session, request);
      case "cancel":
        return this.cancel(request);
      default:
        return answerFailure("unknown-action");
    }
  }

  /** The live registry of the main session, or the cause it is not live (specs/extension-task-api.md#register). */
  private mainRegistry(): LiveRegistry | string {
    const session = this.session;
    if (session.state === "unstarted") return "the session has not started";
    if (session.state === "ended") return "the session has ended";
    const registry = session.registry();
    if (!registry.live) return "the session has ended";
    return { registry, cwd: session.cwd(), agentDir: session.agentDir() };
  }

  private register(session: RegisteringSession, request: Record<string, unknown>): Result {
    const fields = registerFields(request);
    if ("error" in fields) return answerFailure(fields.code, fields.error);
    const live = session.liveRegistry();
    if (typeof live === "string") return answerFailure("registry-not-live", live);
    if (this.check.state === "pending") return answerFailure("workers-pending");
    if (!this.check.state) return answerFailure("workers-unavailable");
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
    if ("error" in fields) return answerFailure(fields.code, fields.error);
    const { extension, key } = fields;
    return { ok: true, ...this.jobs.find(extension, key, session.findRegistry()) };
  }

  private cancel(request: Record<string, unknown>): Result {
    const fields = cancelFields(request);
    if ("error" in fields) return answerFailure(fields.code, fields.error);
    return { ok: true, cancelled: this.jobs.cancelRequest(fields) };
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

/** The dispatch engine, whose child sessions' buses the job table serves (specs/extension-task-api.md#buses). */
interface ServedEngine {
  readonly registry: TaskRegistry;
  serveChildBuses(tasks: ChildBuses): void;
}

/**
 * Answer the extension task API on the instance's own bus and on every child session's bus of
 * `engine` (specs/extension-task-api.md#buses). The handlers registered here run after pi-dent's
 * own `session_start`, which creates the main session's task registry, and after its
 * `session_shutdown`, which ends it (specs/extension-task-api.md#session-end); the host awaits
 * each handler in registration order. Completions count in `tally` (specs/agent-tool.md#usage).
 */
export function wireExtensionTasks(
  pi: Pick<ExtensionAPI, "on" | "events">,
  calls: ExtensionTaskDeps,
  engine: ServedEngine,
  report: (diagnostic: Diagnostic) => void,
  tally: { addMessage(usage: MessageUsage | undefined): void },
  agentsDirFor: (sessionFile: string | undefined, sessionId: string) => string,
): ExtensionTasks {
  const warn = (message: string): void => report({ level: "warning", message });
  const tasks = new ExtensionTasks(calls, {
    report: warn,
    tally: (usage) => tally.addMessage(usage),
  });
  tasks.subscribe(pi.events, warn);
  pi.on("session_start", (_event, ctx) => {
    // specs/extension-task-api.md#register: a tool call ID of an earlier session names no tool execution of this one.
    calls.clear();
    const { sessionManager } = ctx;
    const agentDir = agentsDirFor(sessionManager.getSessionFile(), sessionManager.getSessionId());
    tasks.sessionStarted({
      registry: () => engine.registry,
      cwd: () => ctx.cwd,
      agentDir: () => agentDir,
      // Read at each completion (specs/extension-task-api.md#complete).
      modelRegistry: () => ctx.modelRegistry,
    });
  });
  pi.on("session_shutdown", () => tasks.sessionEnded());
  engine.serveChildBuses(tasks);
  return tasks;
}
