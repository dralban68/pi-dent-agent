/**
 * specs/agent-tool.md. The parts live under `lib/agent/`: child tool and extension inheritance, the boot snapshot,
 * session retention, and attempt classification.
 */

import {
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mayBeFile, realPath, statOrUndefined } from "./fs-probe.ts";
import { basename, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type AgentSession,
  type AgentToolResult,
  type CreateAgentSessionOptions,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type ToolDefinition,
  DefaultResourceLoader,
  ModelRegistry,
  type ModelRuntime,
  SessionManager,
  createAgentSession,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import { type AgentDefinition, type SkillEntry } from "./catalogs.ts";
import { appendPluginContext, appendSkillCatalog } from "./prompt-sections.ts";
import { resolveCwdParam } from "./cwd-param.ts";
import { type PluginEntry, LivePluginCatalog, readFreshPluginCatalog } from "./plugins.ts";
import { planPluginMcpSession, pluginMcpExtensionFactory } from "./plugin-mcp.ts";
import { type BootConfig, parseScript } from "./config.ts";
import {
  type CompactionSettings,
  type HostSession,
  emitWarning,
  extensionProvidersOf,
} from "./host.ts";
import { VIRTUAL_MODEL_API } from "./credentials.ts";
import { checkDispatchCredentials } from "./agent/tool/credentials.ts";
import { sharedModelRuntime, syncExtensionProviders } from "./agent/tool/runtime.ts";
import { appendSessionMode, sessionKindForMain } from "./session-kind.ts";
import type { BillingService } from "./billing.ts";
import { type ChildBuses, childEventBus } from "./extension/channel.ts";
import { providerResponseObserver } from "./agent/observation.ts";
import {
  childGuidance,
  guidanceActive,
  guidanceBillingProviders,
  guidedModels,
  isGuidedDispatch,
  modelCatalog,
  parsedModelGuidance,
  sessionRules,
} from "./model-guidance.ts";
import {
  type Descriptor,
  isThinkingLevel,
  ModelStringError,
  parseModelString,
  resolveContextFromConfig,
  resolveModelString,
  serializeDescriptor,
  type ThinkingLevel,
} from "./model-string.ts";
import { mergedObject } from "./config.ts";
import { type FleetCoordinator, ownedElsewhereWarning, ownSessionWarning } from "./fleet.ts";
import { AgentTaskRow, TaskRegistry, type TaskStatus, SPILL_THRESHOLD } from "./registry.ts";
import { rewriteSettledRecord, writeRunningRecord } from "./task-record.ts";
import type { LedgerResume } from "./task-ledger.ts";
import { toolCallCount } from "./task-ledger-usage.ts";
import { addMessage, UsageTally } from "./usage.ts";
import type { ContextOccupancy } from "./task-row.ts";
import {
  childScope,
  ledgerDispatched,
  LedgerTap,
  parentRowOf,
  type LedgerScope,
} from "./task-ledger-wiring.ts";
import {
  makeAgentTool,
  makeFleetTool,
  makePluginTool,
  makeSessionTool,
  makeSkillTool,
  makeTaskTool,
  CohortTracker,
} from "./tools.ts";
import { makeScriptTool } from "./script-tool.ts";
import { DEFAULT_TOOLS_ALLOW } from "./script-tool-types.ts";
import { registerReadErrorHint } from "./output-file.ts";
import { makeBashTool, type BashSettings } from "./bash-tool.ts";
import {
  childCwd,
  childProjectTrust,
  contextTrusted,
  readMainCompaction,
  readSettings,
  resumeRunLevel,
} from "./settings.ts";
import { makeSearchTool, searchRuntime } from "./search-tool.ts";
import { makeMarkdownTool, markdownRuntime } from "pi-dent-markdown";
import { readLocalZone } from "./billing-text.ts";
import type { AgentToolParams } from "./tools.ts";
import { type Diagnostic, errorMessage, firstLine, isPlainObject, safeName } from "./util.ts";
import { sessionNotes } from "./agent/session-notes.ts";
import {
  cancelledOutcome,
  classifyAttempt,
  type AttemptOutcome,
  type FailureCode,
  type FailurePhase,
  type PlanFailureCode,
  type StopReason,
} from "./agent/attempt.ts";
import { type BootSnapshot, readBootSnapshot } from "./agent/boot.ts";
import {
  CHILD_TOOLS_EVENT,
  type ChildToolsEventPayload,
  type InheritedExtensions,
  MCP_RESOURCE_TOOL_NAMES,
  availableInheritedTools,
  capActiveTools,
  childLoadedToolNames,
  defaultBuiltinExtensions,
  droppedResourceOverrides,
  effectiveToolCap,
  EXTENSION_SHUTDOWN_TIMEOUT_MS,
  extensionShutdown,
  inheritedExtensions,
  inheritedLoadOutcome,
  suppliedChildTools,
} from "./agent/inheritance.ts";
import {
  agentDirForHost,
  agentsDirFor,
  closeMainSessionDir,
  openMainSessionDir,
  retentionSweep,
} from "./agent/retention.ts";

export { classifyAttempt, readBootSnapshot };
export type {
  AttemptOutcome,
  BootSnapshot,
  ChildToolsEventPayload,
  FailureCode,
  FailurePhase,
  InheritedExtensions,
};
export {
  CHILD_TOOLS_EVENT,
  defaultBuiltinExtensions,
  droppedResourceOverrides,
  effectiveToolCap,
  EXTENSION_SHUTDOWN_TIMEOUT_MS,
  extensionShutdown,
  inheritedExtensions,
};
export { agentDirForHost, agentsDirFor, closeMainSessionDir, openMainSessionDir, retentionSweep };

interface TraceEvent {
  kind: "tool_call" | "tool_result";
  agent: string;
  toolCallId: string;
  toolName: string;
  isError?: boolean;
}

interface UsageAggregate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

function emptyUsage(): UsageAggregate {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export interface AttemptRecord {
  agent: string;
  status: TaskStatus;
  stopReason: StopReason;
  failureCode?: FailureCode | undefined;
  failurePhase?: FailurePhase | undefined;
  model?: string | undefined;
  modelSource?: "call" | "agent" | "persisted" | "inherited" | undefined;
  previousModel?: string | undefined;
  usage: UsageAggregate;
  sessionPath?: string | undefined;
  trace: TraceEvent[];
}

/** Result shape returned by every pi-dent tool (specs/agent-tool.md#result-contract). */
export type ToolResult = AgentToolResult<Record<string, unknown>>;

export type UpdateCallback = (partial: ToolResult) => void;

export interface DispatchCall {
  toolCallId: string;
  params: AgentToolParams;
  signal?: AbortSignal | undefined;
  onUpdate?: UpdateCallback | undefined;
  /** specs/agent-tool.md#tools */
  host: HostSession | undefined;
  cohortId: string;
  /**
   * Restricted plan tool cap (Fleet `query` children, specs/fleet-tool.md#query).
   */
  planToolCap?: string[] | undefined;
  /** Set only by the Fleet `query` path (specs/agent-tool.md#child-session). */
  fleetQuery?: boolean | undefined;
}

export type DispatchFn = (call: DispatchCall) => Promise<ToolResult>;

/** Typed plan-resolution failure (specs/agent-tool.md#dispatch-plan). */
class PlanError extends Error {
  readonly phase = "plan-resolution" as const;
  readonly code: PlanFailureCode;

  constructor(code: PlanFailureCode, message: string) {
    super(message);
    this.name = "PlanError";
    this.code = code;
  }
}

export interface ExecutionSnapshot {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly agentsDir: string;
  readonly compaction: CompactionSettings | undefined;
  /** specs/agent-tool.md#tools */
  readonly extensions: InheritedExtensions;
}

export interface DispatchPlan {
  readonly agent: string;
  readonly prompt: string;
  readonly cwd: string;
  tools: readonly string[];
  skills: readonly SkillEntry[];
  readonly model: Model<Api>;
  readonly modelLabel: string;
  /** specs/agent-tool.md#model-thinking */
  readonly thinking?: ThinkingLevel | undefined;
  /** specs/agent-tool.md#model-thinking */
  readonly runLevel?: ThinkingLevel | undefined;
  /** specs/agent-tool.md#child-session */
  readonly projectTrusted: boolean;
  readonly modelSource: "call" | "agent" | "persisted" | "inherited";
  readonly previousModel?: string | undefined;
  /** specs/agent-tool.md#resume */
  readonly agentRecord: AgentRecord;
  readonly sessionPolicy:
    | { readonly kind: "persistent" }
    | {
        readonly kind: "resume";
        readonly resume: string;
        /** specs/agent-tool.md#resume */
        readonly persistedModel?: { readonly provider: string; readonly id: string } | undefined;
        readonly persistedThinking?: ThinkingLevel | undefined;
        readonly persistedAgent?: AgentRecord | undefined;
      };
  readonly task: string;
  readonly descriptor: Descriptor;
}

const inFlightSessions = new Set<string>();

function planError(code: PlanFailureCode, message: string): PlanError {
  return new PlanError(code, message);
}

/** The read-only tools a Fleet `query` child may bind (specs/fleet-tool.md#query). */
const QUERY_READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * specs/fleet-tool.md#query
 */
export function queryToolCap(targetTools: readonly string[]): string[] {
  return QUERY_READ_ONLY_TOOLS.filter((name) => targetTools.includes(name));
}

/**
 * specs/task.md#task-tree-widget
 */
export function contextOccupancy(
  message: AssistantMessage,
  capacity: number | undefined,
): ContextOccupancy {
  const failed = message.stopReason === "aborted" || message.stopReason === "error";
  const usage = message.usage;
  const total = usage?.totalTokens ?? 0;
  // Why: a provider may report 0 or a negative total; the token counts are then the sum pi's own
  // compaction uses.
  const sum =
    (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  const used = failed ? 0 : total > 0 ? total : sum;
  return {
    used: used > 0 ? used : 0,
    capacity: capacity !== undefined && capacity > 0 ? capacity : 0,
  };
}

function textOfContent(content: AssistantMessage["content"]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function hasToolCall(content: AssistantMessage["content"]): boolean {
  return content.some((block) => block.type === "toolCall");
}

/** specs/agent-tool.md#dispatch-plan */
export const DEFAULT_AGENT_PROMPT =
  "You are a general-purpose agent dispatched by another agent to carry out the task in the user message. Work autonomously with your tools, stay within the task's scope, and end with a complete report of what you did and found.";

/** specs/agent-tool.md#resume */
const AGENT_RECORD_TYPE = "pi-dent-agent";

export type AgentRecord = { agent: string } | { prompt: string } | Record<string, never>;

function toAgentRecord(data: unknown): AgentRecord | undefined {
  if (!isPlainObject(data)) return undefined;
  const keys = Object.keys(data);
  if (keys.length === 0) return {};
  if (keys.length !== 1) return undefined;
  if (typeof data.agent === "string") return { agent: data.agent };
  if (typeof data.prompt === "string") return { prompt: data.prompt };
  return undefined;
}

function sameAgentRecord(a: AgentRecord | undefined, b: AgentRecord): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

interface PersistedSession {
  cwd?: string;
  /** specs/agent-tool.md#resume */
  headerRead?: boolean;
  model?: { provider: string; id: string };
  thinking?: ThinkingLevel;
  agent?: AgentRecord;
}

/**
 * specs/agent-tool.md#resume. Synchronous, so `dispatch` reaches the arming of its
 * cancellation handler without yielding (specs/agent-tool.md#cancellation).
 */
function readPersistedSession(path: string): PersistedSession {
  const result: PersistedSession = {};
  const fd = openSync(path, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.alloc(64 * 1024);
    let pending = "";
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      pending += decoder.write(chunk.subarray(0, bytesRead));
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) applyPersistedLine(result, line);
    }
    applyPersistedLine(result, pending + decoder.end());
  } finally {
    closeSync(fd);
  }
  return result;
}

function applyPersistedLine(result: PersistedSession, line: string): void {
  if (line.trim() === "") return;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
    // ast-grep-ignore: no-catch-return-silently -- specs/agent-tool.md#resume: a line that is no JSON object is skipped, and no failure is reported for it
  } catch {
    return;
  }
  // Why: the host's header scan takes the first truthy JSON value as the header.
  const first = result.headerRead !== true && Boolean(entry);
  if (first) result.headerRead = true;
  if (!isPlainObject(entry)) return;
  const header = first && entry.type === "session" && typeof entry.id === "string";
  if (header && typeof entry.cwd === "string") result.cwd = entry.cwd;
  if (
    entry.type === "model_change" &&
    typeof entry.provider === "string" &&
    typeof entry.modelId === "string"
  ) {
    result.model = { provider: entry.provider, id: entry.modelId };
  }
  if (
    entry.type === "thinking_level_change" &&
    typeof entry.thinkingLevel === "string" &&
    isThinkingLevel(entry.thinkingLevel)
  ) {
    result.thinking = entry.thinkingLevel;
  }
  if (entry.type === "custom" && entry.customType === AGENT_RECORD_TYPE) {
    const record = toAgentRecord(entry.data);
    if (record !== undefined) result.agent = record;
  }
}

/**
 * Child session system prompt per specs/agent-tool.md#child-session, specs/plugin.md#plugin-context, specs/model-guidance.md#session-rules, and specs/session-tool.md#prompt-mode.
 */
export function buildChildSystemPrompt(
  prompt: string,
  skills: readonly SkillEntry[],
  model: { provider: string; id: string },
  config: BootConfig,
  childGuidanceText?: string,
  plugins: readonly PluginEntry[] = [],
): string {
  const { guidance } = parsedModelGuidance(config);
  const childRules = sessionRules(guidance, `${model.provider}/${model.id}`);
  const promptWithSkills = appendPluginContext(appendSkillCatalog(prompt, skills), plugins);
  const withRules =
    childRules.length > 0
      ? `${promptWithSkills}${childRules.map((r) => `\n\n${r}`).join("")}`
      : promptWithSkills;
  const withGuidance = childGuidanceText ? `${withRules}\n\n${childGuidanceText}` : withRules;
  return appendSessionMode(withGuidance, "agent");
}

/**
 * specs/model-guidance.md#session-rules and specs/billing.md#cached-query.
 */
export async function dispatchChildGuidance(
  billing: BillingService | undefined,
  config: BootConfig,
  tools: readonly string[],
  configuredModels: readonly Model<Api>[],
): Promise<string | undefined> {
  if (!tools.includes("Agent")) return undefined;
  const { guidance } = parsedModelGuidance(config);
  if (billing) await billing.cachedQueryWait(guidanceBillingProviders(guidance, configuredModels));
  const text = childGuidance(guidance, configuredModels, billing?.view());
  return text === "" ? undefined : text;
}

export function hostFromContext(
  pi: Pick<ExtensionAPI, "getActiveTools" | "sendMessage"> &
    Partial<Pick<ExtensionAPI, "getAllTools">>,
  ctx: ExtensionContext,
): HostSession {
  return {
    cwd: () => ctx.cwd,
    sessionId: () => ctx.sessionManager.getSessionId(),
    sessionFile: () => ctx.sessionManager.getSessionFile(),
    sessionDir: () => ctx.sessionManager.getSessionDir(),
    sessionKind: () => sessionKindForMain(ctx.hasUI),
    model: () => (ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined),
    thinking: () => ctx.thinkingLevel,
    activeTools: () => pi.getActiveTools(),
    allTools: () => pi.getAllTools?.() ?? [],
    extensionProviders: () => extensionProvidersOf(ctx.modelRegistry),
    modelRegistry: () => ctx.modelRegistry,
    inventory: () => ctx.modelRegistry.getAll(),
    configuredModels: () => ctx.modelRegistry.getAvailable() ?? [],
    contextWindow: () => ctx.model?.contextWindow,
    compaction: () => {
      const { compaction, errors } = readMainCompaction(ctx.cwd, contextTrusted(ctx));
      // specs/agent-tool.md#compaction
      for (const error of errors) ctx.ui.notify(error, "warning");
      return compaction;
    },
    // specs/task-registry.md#cohorts
    notify: (message) => {
      pi.sendMessage(
        { customType: "pi-dent-tasks", content: message, display: true },
        { deliverAs: "followUp", triggerTurn: true },
      );
    },
    warn: (message) => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`${message}\n`);
    },
  };
}

function sendNotification(session: AgentSession, token: number, message: string): Promise<void> {
  return session.sendCustomMessage(
    { customType: "pi-dent-tasks", content: message, display: true, details: { token } },
    { deliverAs: "followUp", triggerTurn: true },
  );
}

function notificationToken(details: unknown): number {
  if (typeof details !== "object" || details === null || !("token" in details)) return -1;
  return typeof details.token === "number" ? details.token : -1;
}

export function hostFromSessionBox(
  box: { current?: AgentSession | undefined },
  hooks?: { sent: (token: number, message: string) => void; failed: (token: number) => void },
): HostSession {
  const session = () => box.current;
  let nextToken = 0;
  return {
    cwd: () => session()?.sessionManager.getCwd() ?? process.cwd(),
    sessionId: () => session()?.sessionId ?? "",
    sessionFile: () => session()?.sessionFile,
    sessionDir: () => session()?.sessionManager.getSessionDir() ?? "",
    sessionKind: () => "agent",
    model: () => {
      const model = session()?.model;
      return model ? { provider: model.provider, id: model.id } : undefined;
    },
    thinking: () => session()?.thinkingLevel,
    activeTools: () => session()?.getActiveToolNames() ?? [],
    allTools: () => session()?.getAllTools() ?? [],
    extensionProviders: () => {
      const current = session();
      return current ? extensionProvidersOf(current.modelRuntime) : [];
    },
    modelRegistry: () => {
      const runtime = session()?.modelRuntime;
      return runtime ? new ModelRegistry(runtime) : undefined;
    },
    inventory: () => session()?.modelRuntime.getModels() ?? [],
    configuredModels: () => session()?.modelRuntime.getAvailableSnapshot() ?? [],
    // Why: getContextUsage would build a whole-session token estimate, so the window is read here
    // (specs/task.md#task-tree-widget).
    contextWindow: () => {
      const current = session();
      const window = (current?.routedModel?.model ?? current?.model)?.contextWindow;
      return window !== undefined && window > 0 ? window : undefined;
    },
    compaction: () => {
      // specs/agent-tool.md#compaction
      const current = session();
      return current ? current.settingsManager.getSettings().compaction : undefined;
    },
    // specs/task-registry.md#cohorts
    notify: (message) => {
      const current = session();
      // specs/agent-tool.md#foreground-contract. Why: rows are consumed only once the host accepted
      // the message, so a failed send leaves them unconsumed.
      if (!current) throw new Error("no live child session for the completion notification");
      const token = nextToken++;
      hooks?.sent(token, message);
      void sendNotification(current, token, message).catch(() => {
        // Why: the child session may be gone; settlement stands.
        hooks?.failed(token);
      });
    },
    // specs/agent-tool.md#tools
    warn: (message) => {
      const current = session();
      if (!current) throw new Error("no live child session for the warning");
      void current
        .sendCustomMessage(
          { customType: "pi-dent-warning", content: message, display: true },
          { deliverAs: "followUp", triggerTurn: false },
        )
        .catch((error: unknown) => {
          process.stderr.write(`${message} (warning not delivered: ${errorMessage(error)})\n`);
        });
    },
  };
}

/** specs/agent-tool.md#compaction */
const COMPACTION_DEFAULTS: Required<CompactionSettings> = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

/**
 * specs/agent-tool.md#compaction
 */
function childCompaction(inherited: CompactionSettings | undefined): Required<CompactionSettings> {
  return {
    enabled: inherited?.enabled ?? COMPACTION_DEFAULTS.enabled,
    reserveTokens: inherited?.reserveTokens ?? COMPACTION_DEFAULTS.reserveTokens,
    keepRecentTokens: inherited?.keepRecentTokens ?? COMPACTION_DEFAULTS.keepRecentTokens,
  };
}

/**
 * specs/agent-tool.md#terminal-candidate
 */
export interface TerminalCandidate {
  text: string;
  stopReason: string;
  errorMessage?: string | undefined;
}

interface AttemptState {
  candidate: TerminalCandidate | null;
  committedError?: string | undefined;
  usage: UsageAggregate;
  trace: TraceEvent[];
  streamText: string;
  projection: string[];
}

/** specs/fleet-tool.md#delivery-modes */
interface TurnAcceptance {
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * specs/agent-tool.md#invocation-lifecycle
 */
function rowLabel(agent: string, definition: AgentDefinition | undefined, task: string): string {
  const firstTaskLine = task.split("\n", 1)[0] ?? "";
  const summary = definition?.description ?? (firstTaskLine === "" ? "task" : firstTaskLine);
  return agent === "dynamic" ? summary : `${agent} — ${summary}`;
}

const TASK_ID = /^[0-9a-f]{8}$/;
const STEM_TASK_ID = /-([0-9a-f]{8})$/;
/** specs/agent-tool.md#resume */
const RESUMABLE_LIST_CAP = 5;
const RESUMABLE_SUMMARY_MAX = 60;

type ResumableRow = AgentTaskRow & { sessionPath: string };

function isResumableRow(row: unknown): row is ResumableRow {
  return row instanceof AgentTaskRow && row.sessionPath !== undefined;
}

function agentRowWithSession(registry: TaskRegistry, taskId: string): ResumableRow | undefined {
  const row = registry.get(taskId);
  return isResumableRow(row) ? row : undefined;
}

/**
 * specs/agent-tool.md#resume
 */
function resolveResumeRow(registry: TaskRegistry, value: string): ResumableRow | undefined {
  if (TASK_ID.test(value)) return agentRowWithSession(registry, value);
  const taskId = STEM_TASK_ID.exec(value)?.[1];
  if (taskId === undefined) return undefined;
  const row = agentRowWithSession(registry, taskId);
  return row !== undefined && basename(row.sessionPath, ".jsonl") === value ? row : undefined;
}

/** specs/agent-tool.md#resume */
function unresolvedResumeText(registry: TaskRegistry, value: string): string {
  const head = `resume must be an absolute path to an Agent session file or the task ID of an agent task of this session; received ${JSON.stringify(value)}.`;
  // specs/agent-tool.md#resume. Ties go to the later-registered row.
  const rows = registry
    .list()
    .map((row, index) => ({ row, index }))
    .filter(
      (entry): entry is { row: ResumableRow; index: number } =>
        isResumableRow(entry.row) &&
        entry.row.status !== "running" &&
        mayBeFile(entry.row.sessionPath),
    )
    .toSorted((a, b) => b.row.startedAt - a.row.startedAt || b.index - a.index);
  const seen = new Set<string>();
  const resumable: ResumableRow[] = [];
  for (const { row } of rows) {
    const file = realPath(row.sessionPath);
    if (seen.has(file)) continue;
    seen.add(file);
    resumable.push(row);
  }
  if (resumable.length === 0) return `${head}\nThis session has no resumable agent tasks.`;
  const lines = resumable.slice(0, RESUMABLE_LIST_CAP).map((row) => {
    const first = (row.task ?? "").split("\n", 1)[0] ?? "";
    const summary =
      first === ""
        ? "task"
        : first.length > RESUMABLE_SUMMARY_MAX
          ? `${first.slice(0, RESUMABLE_SUMMARY_MAX)}…`
          : first;
    return `- ${row.taskId} · ${row.agent ?? "dynamic"} · ${summary}`;
  });
  const left = resumable.length - RESUMABLE_LIST_CAP;
  if (left > 0) {
    lines.push(`(${left} more not listed; only the ${RESUMABLE_LIST_CAP} newest are listed)`);
  }
  return `${head}\nResumable agent tasks, newest first:\n${lines.join("\n")}`;
}

export interface EngineDeps {
  /**
   * specs/bash-tool.md#execution-model
   */
  bashSettings: (cwd: string, projectTrusted: boolean) => BashSettings;
  /**
   * specs/agent-tool.md#child-session
   */
  projectTrusted?: (() => boolean) | undefined;
  /**
   * specs/agent-tool.md#child-session
   */
  settingsWarned?: Set<string> | undefined;
  /**
   * specs/task-registry.md#cohorts, specs/task-registry.md#registry-end
   */
  reportNotification?: ((message: string) => void) | undefined;
  /** specs/agent-tool.md#tools */
  reportWarning?: ((message: string) => void) | undefined;
  /**
   * specs/agent-tool.md#usage
   */
  usageTally?: UsageTally | undefined;
  /**
   * specs/task-ledger.md#parent-row and specs/task-ledger.md#write-rules
   */
  ledger?: LedgerScope | undefined;
  /**
   * specs/agent-tool.md#tools. Why: a test shortens it so reaching the limit costs no wall time.
   */
  extensionShutdownTimeoutMs?: number | undefined;
  /**
   * specs/plugin.md#live-catalog
   */
  liveCatalog?: LivePluginCatalog | undefined;
  /**
   * specs/agent-tool.md#tools
   */
  builtinExtensions?: readonly InlineExtension[] | undefined;
  /**
   * specs/extension-task-api.md#buses
   */
  extensionTasks?: ChildBuses | undefined;
}

export class DispatchEngine {
  readonly boot: BootSnapshot;
  readonly fleet?: FleetCoordinator | undefined;
  private readonly queryEngines = new Set<DispatchEngine>();
  private readonly hostProvider: () => HostSession | null | undefined;
  private readonly responseBus: Pick<ExtensionAPI["events"], "emit"> | undefined;
  private readonly deps: EngineDeps;
  /**
   * specs/bash-tool.md#execution-model
   */
  private readonly bashSettings: (cwd: string, projectTrusted: boolean) => BashSettings;
  /** specs/agent-tool.md#child-session */
  private readonly projectTrusted: () => boolean;
  /** specs/agent-tool.md#child-session */
  private readonly warned: Set<string>;
  private current: TaskRegistry;

  /** specs/billing.md#queries */
  readonly billing?: BillingService | undefined;

  /** specs/agent-tool.md#usage */
  readonly usageTally: UsageTally;

  /** specs/plugin.md#live-catalog */
  readonly liveCatalog: LivePluginCatalog;

  constructor(
    boot: BootSnapshot,
    hostProvider: () => HostSession | null | undefined,
    fleet: FleetCoordinator | undefined,
    billing: BillingService | undefined,
    responseBus: Pick<ExtensionAPI["events"], "emit"> | undefined,
    deps: EngineDeps,
  ) {
    this.responseBus = responseBus;
    this.billing = billing;
    this.usageTally = deps.usageTally ?? new UsageTally();
    this.boot = boot;
    this.hostProvider = hostProvider;
    this.deps = { ...deps, reportWarning: deps.reportWarning ?? deps.reportNotification };
    this.bashSettings = deps.bashSettings;
    this.projectTrusted = deps.projectTrusted ?? (() => false);
    this.warned = deps.settingsWarned ?? new Set();
    // specs/plugin.md#live-catalog
    const reportWarning = this.deps.reportWarning;
    this.liveCatalog =
      deps.liveCatalog ??
      new LivePluginCatalog({
        pluginIndex: boot.pluginIndex,
        cwd: boot.cwd,
        read: readFreshPluginCatalog,
        ...(reportWarning === undefined
          ? {}
          : { reportDiagnostic: (diagnostic: Diagnostic) => reportWarning(diagnostic.message) }),
      });
    this.current = this.newRegistry();
    this.fleet = fleet;
  }

  get registry(): TaskRegistry {
    return this.current;
  }

  /**
   * specs/extension-task-api.md#buses
   */
  serveChildBuses(tasks: ChildBuses): void {
    this.deps.extensionTasks = tasks;
  }

  /** specs/task-ledger.md#write-rules */
  private newRegistry(): TaskRegistry {
    const scope = this.deps.ledger;
    return new TaskRegistry(
      this.hostProvider,
      undefined,
      this.deps.reportNotification,
      scope === undefined ? undefined : new LedgerTap(scope),
      // specs/task-registry.md#tags
      scope === undefined
        ? undefined
        : { parentRow: (toolCallId) => parentRowOf(scope, toolCallId) },
    );
  }

  /** specs/task-registry.md#registry-end */
  resetRegistry(): void {
    if (this.current.live) this.current.end();
    this.current = this.newRegistry();
  }

  cancelAll(): void {
    this.registry.cancelAll();
    for (const qEngine of this.queryEngines) {
      qEngine.registry.end();
    }
    this.queryEngines.clear();
  }

  /**
   * Run a Fleet `query` in an isolated child session (specs/fleet-tool.md#query). `ledger` is the
   * target session's ledger scope, this engine's own by default (specs/task-ledger.md#parent-row);
   * `projectTrusted` is the child's project trust (specs/agent-tool.md#child-session).
   */
  async runIsolatedQuery(
    host: HostSession,
    query: {
      correlationId: string;
      senderSessionId: string;
      subject?: string | undefined;
      body: string;
    },
    ledger: LedgerScope | undefined = this.deps.ledger,
    projectTrusted: () => boolean = this.projectTrusted,
  ): Promise<{ text: string; isError: boolean }> {
    const queryEngine = new DispatchEngine(
      this.boot,
      () => null,
      this.fleet,
      this.billing,
      this.responseBus,
      // specs/task-registry.md#cohorts
      {
        bashSettings: this.bashSettings,
        projectTrusted,
        settingsWarned: this.warned,
        reportWarning: this.deps.reportWarning,
        builtinExtensions: this.deps.builtinExtensions,
        extensionTasks: this.deps.extensionTasks,
        liveCatalog: this.liveCatalog,
        // specs/agent-tool.md#usage
        usageTally: this.usageTally,
        // specs/task-ledger.md#ledger-row
        ledger,
      },
    );
    this.queryEngines.add(queryEngine);
    const queryHost: HostSession = {
      ...host,
      activeTools: () => {
        const tools = host.activeTools();
        return tools.includes("Agent") ? tools : [...tools, "Agent"];
      },
      notify: () => {},
    };
    try {
      const result = await queryEngine.dispatch({
        toolCallId: `query-${query.correlationId}`,
        params: {
          prompt:
            "You are answering a Fleet query from another session in an isolated child session. Inspect the workspace and answer concisely.",
          task: query.body,
          background: false,
        },
        host: queryHost,
        cohortId: `query-${query.correlationId}`,
        planToolCap: queryToolCap(host.activeTools()),
        fleetQuery: true,
      });
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      return { text, isError: result.isError === true };
    } finally {
      queryEngine.registry.end();
      this.queryEngines.delete(queryEngine);
    }
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: Agent invocation
  async dispatch(call: DispatchCall): Promise<ToolResult> {
    const { host } = call;
    // specs/agent-tool.md#resume
    let params = call.params;
    // Why: kept even if the session's registry is replaced.
    const registry = this.registry;
    // specs/agent-tool.md#dispatch-plan
    let agentIdentity = params.agent ?? "dynamic";
    const definition = params.agent ? this.boot.agentIndex.get(params.agent) : undefined;
    // specs/agent-tool.md#invocation-lifecycle, specs/task-registry.md#ownership.
    let row: AgentTaskRow;
    try {
      row = registry.register({
        kind: "agent",
        cohort: call.cohortId,
        label: rowLabel(agentIdentity, definition, params.task),
        background: params.background === true,
        task: params.task,
        toolCallId: call.toolCallId,
        fleetQuery: call.fleetQuery,
      });
    } catch (error) {
      return {
        content: [{ type: "text", text: `Agent error: ${errorMessage(error)}` }],
        details: {},
        isError: true,
      };
    }

    const rejection = (message: string, code: FailureCode = "invalid-plan"): ToolResult => {
      // Why: a pre-start rejection's row must not send a completion notification.
      registry.consume(row);
      const record: AttemptRecord = {
        agent: agentIdentity,
        status: "failed",
        stopReason: "error",
        failureCode: code,
        failurePhase: "plan-resolution",
        usage: emptyUsage(),
        trace: [],
      };
      registry.settle(row, {
        status: "failed",
        result: `Agent error: ${message}`,
      });
      return {
        content: [{ type: "text", text: `Agent error: ${message}` }],
        details: { taskId: row.taskId, agent: agentIdentity, results: [record] },
        isError: true,
      };
    };

    // specs/task-ledger.md#write-rules
    let ledgerResume: LedgerResume | undefined;
    // specs/agent-tool.md#resume
    const consumeResumed: AgentTaskRow[] = [];
    let resumeSource: string | undefined;
    if (typeof params.resume === "string" && !isAbsolute(params.resume)) {
      // specs/agent-tool.md#resume
      const resumed = resolveResumeRow(registry, params.resume);
      if (resumed === undefined) return rejection(unresolvedResumeText(registry, params.resume));
      resumeSource = resumed.sessionPath;
      ledgerResume = { by: "task", row: resumed.ledger?.ref };
      // Why: a consumed row's record outlives its completion notification, so it is deleted here.
      if (resumed.status !== "running") consumeResumed.push(resumed);
      // Why: a running row is left unchanged, so the in-flight check still applies.
      params = { ...params, resume: resumeSource };
    } else if (typeof params.resume === "string") {
      resumeSource = params.resume;
      ledgerResume = { by: "path" };
    }
    // specs/agent-tool.md#resume. Why: another continuation may claim or append to the source
    // during a credential wait.
    const callParams = params;
    let plan: DispatchPlan;
    let snapshot: ExecutionSnapshot | undefined;
    let checkedModel: string | undefined;
    for (;;) {
      params = callParams;
      agentIdentity = params.agent ?? "dynamic";
      const validation = this.validateParams(params, host);
      if ("inherited" in validation && validation.inherited !== undefined) {
        // specs/agent-tool.md#dispatch-plan
        const inherited = validation.inherited;
        if ("agent" in inherited) {
          agentIdentity = inherited.agent;
          params = { ...params, agent: inherited.agent };
        } else if ("prompt" in inherited) {
          params = { ...params, prompt: inherited.prompt };
        }
      }
      if ("error" in validation) return rejection(validation.error);

      // specs/agent-tool.md#tools
      if (!host) {
        return rejection(
          "no live main session for the dispatch: there is no tool cap, so Agent authority cannot be established",
          "missing-tool-authority",
        );
      }

      try {
        plan = this.resolvePlan(
          params,
          host,
          call.planToolCap,
          validation.cwd,
          validation.persisted,
        );
      } catch (error) {
        if (error instanceof ModelStringError) return rejection(error.message, error.code);
        if (error instanceof PlanError) return rejection(error.message, error.code);
        return rejection(errorMessage(error), "invalid-plan");
      }

      plan.skills = Object.freeze([...plan.skills]);
      plan.tools = Object.freeze([...plan.tools]);
      Object.freeze(plan);

      if (snapshot === undefined) {
        try {
          const sessionId = host.sessionId();
          const sessionFile = host.sessionFile();
          const compaction = host.compaction();
          const agentsDir = agentsDirFor(sessionFile, sessionId);
          // specs/agent-tool.md#tools, specs/fleet-tool.md#query. Why: a Fleet query child does not read the
          // inventory (specs/agent-tool.md#tools).
          const extensions =
            call.fleetQuery === true ? { sources: [], tools: [] } : inheritedExtensions(host);
          snapshot = { sessionId, sessionFile, agentsDir, compaction, extensions };
        } catch (error) {
          return rejection(`snapshot failed: ${errorMessage(error)}`, "invalid-plan");
        }
      }

      // specs/agent-tool.md#model-thinking
      const modelKey = `${plan.model.provider}/${plan.model.id}`;
      if (!host.modelRegistry || checkedModel === modelKey) break;
      const credentials = await checkDispatchCredentials(
        registry,
        row,
        host,
        plan.model,
        sharedModelRuntime,
        params.background ? undefined : call.signal,
      );
      if (credentials.cancellation) {
        return this.settleAndFormat(
          registry,
          row,
          plan,
          cancelledOutcome,
          [{ ...cancelledOutcome, agent: plan.agent, usage: emptyUsage(), trace: [] }],
          undefined,
          undefined,
          credentials.cancellation === "ended",
        );
      }
      if (credentials.missing) {
        return rejection(
          `provider-not-configured: no credentials for ${plan.model.provider}; sign in with /login or set its API key`,
          "provider-not-configured",
        );
      }
      if (params.resume === undefined) break;
      checkedModel = modelKey;
    }
    try {
      mkdirSync(snapshot.agentsDir, { recursive: true });
    } catch (error) {
      return rejection(`snapshot failed: ${errorMessage(error)}`, "invalid-plan");
    }

    // specs/agent-tool.md#invocation-lifecycle and specs/agent-tool.md#child-session
    const childSessionPath =
      plan.sessionPolicy.kind === "persistent"
        ? join(snapshot.agentsDir, `${safeName(plan.agent)}-${row.taskId}.jsonl`)
        : plan.sessionPolicy.resume;
    try {
      mkdirSync(agentsDirFor(childSessionPath, row.taskId), { recursive: true });
    } catch (error) {
      return rejection(`agent directory failed: ${errorMessage(error)}`, "invalid-plan");
    }

    // Why: gathered after any credential wait, and by real path, so a symbolic link or a `..`
    // segment cannot hide the row a continuation by another name would leave behind.
    for (const candidate of registry.list()) {
      if (
        resumeSource !== undefined &&
        candidate instanceof AgentTaskRow &&
        candidate.status !== "running" &&
        !candidate.consumed &&
        candidate.sessionPath !== undefined &&
        realPath(candidate.sessionPath) === realPath(resumeSource) &&
        !consumeResumed.includes(candidate)
      ) {
        consumeResumed.push(candidate);
      }
    }
    for (const resumed of consumeResumed) registry.consume(resumed);

    // specs/agent-tool.md#usage
    this.usageTally.countTask();
    // specs/task-ledger.md#ledger-row. Why: a path resume's row matches the session_path, set only once
    // the child session opens it.
    ledgerDispatched(
      row,
      plan.cwd,
      ledgerResume?.by === "path" ? { by: "path", sessionPath: childSessionPath } : ledgerResume,
    );

    registry.amend(row, {
      label: rowLabel(plan.agent, this.boot.agentIndex.get(plan.agent), plan.task),
      agent: plan.agent,
      model: plan.modelLabel,
    });

    if (params.background === true) {
      void this.runDispatch(registry, row, plan, host, snapshot, {
        fleetQuery: call.fleetQuery,
      }).catch((error) =>
        this.settleExecutionFailure(registry, row, plan, errorMessage(error), snapshot.agentsDir),
      );
      // specs/agent-tool.md#background-contract. Why: the path is known before the child opens it, so it
      // matches what runDispatch opens.
      const sessionPath = childSessionPath;
      return {
        content: [
          {
            type: "text",
            text: `Agent ${plan.agent} started in background (taskId ${row.taskId}).\nSession: ${sessionPath}`,
          },
        ],
        details: {
          background: true,
          taskId: row.taskId,
          agent: plan.agent,
          sessionPath,
        },
      };
    }

    try {
      return await this.runDispatch(registry, row, plan, host, snapshot, {
        signal: call.signal,
        onUpdate: call.onUpdate,
        fleetQuery: call.fleetQuery,
      });
    } catch (error) {
      // Every settled dispatch returns the formatted specs/agent-tool.md#result-contract result.
      return this.settleExecutionFailure(
        registry,
        row,
        plan,
        errorMessage(error),
        snapshot.agentsDir,
      );
    }
  }

  /**
   * specs/agent-tool.md#parameter-schema, specs/task.md#cwd-parameter.
   */
  private validateParams(
    params: AgentToolParams,
    host: HostSession | undefined,
  ):
    | { error: string; inherited?: AgentRecord | undefined }
    | {
        cwd: string | undefined;
        inherited?: AgentRecord | undefined;
        persisted?: PersistedSession | undefined;
      } {
    const error = this.validateParamValues(params);
    if (error !== undefined) return { error };
    // specs/agent-tool.md#parameter-schema
    let persisted: PersistedSession | undefined;
    if (params.resume !== undefined) {
      try {
        persisted = readPersistedSession(params.resume);
      } catch (readError) {
        return {
          error: `resume source cannot be read: ${resolve(params.resume)}: ${errorMessage(readError)}`,
        };
      }
    }
    let inherited: AgentRecord | undefined;
    if (params.resume !== undefined && params.agent === undefined && params.prompt === undefined) {
      inherited = persisted?.agent ?? {};
      if ("agent" in inherited && !this.boot.agentIndex.has(inherited.agent)) {
        return {
          error: `the resumed session last ran as agent "${inherited.agent}", which is no longer in the agent catalog; pass agent or prompt. Available agents: ${this.availableAgents()}`,
          inherited,
        };
      }
    }
    if (host === undefined) return { cwd: undefined, inherited, persisted };
    const cwd = resolveCwdParam(params.cwd, host.cwd());
    return "error" in cwd ? { ...cwd, inherited } : { ...cwd, inherited, persisted };
  }

  private availableAgents(): string {
    const available = this.boot.agents.map((agent) => agent.name);
    return available.length > 0 ? available.join(", ") : "(none)";
  }

  /**
   * specs/agent-tool.md#parameter-schema
   */
  private isModelLike(value: string): boolean {
    let parsed: ReturnType<typeof parseModelString>;
    try {
      parsed = parseModelString(value);
    } catch (error) {
      if (error instanceof ModelStringError) return false;
      throw error;
    }
    if (parsed.selector.kind === "concrete") return value.includes("/");
    const classes = mergedObject(this.boot.config, "modelClasses");
    return classes !== undefined && Object.hasOwn(classes, parsed.selector.name);
  }

  private validateParamValues(params: AgentToolParams): string | undefined {
    const hasAgent = params.agent !== undefined;
    const hasPrompt = params.prompt !== undefined;
    if (hasAgent && hasPrompt) {
      return "both agent and prompt were provided; pass agent for a named definition, prompt for an ad-hoc agent, or neither for a general-purpose agent";
    }
    if (params.agent !== undefined && !this.boot.agentIndex.has(params.agent)) {
      const hint = this.isModelLike(params.agent)
        ? ` "${params.agent}" is a model, not an agent: pass it as model, and omit agent for an ad-hoc agent.`
        : "";
      return `unknown agent "${params.agent}".${hint} Available agents: ${this.availableAgents()}`;
    }
    if (params.resume !== undefined) {
      // specs/agent-tool.md#invocation-lifecycle. Why: one `stat` decides both checks, so no failure
      // escapes a dispatch that already registered its row.
      const source = statOrUndefined(params.resume);
      if (source === undefined) {
        return `resume source not found: ${params.resume}. The retention sweep may have deleted it (PI_DENT_SESSION_TTL_DAYS=${this.boot.sessionTtlDays}).`;
      }
      if (!source.isFile()) {
        return `resume source is not a regular file: ${params.resume}`;
      }
      // Why: real paths are compared at check time, since a held file may not have existed when claimed.
      const resumeReal = realPath(params.resume);
      if ([...inFlightSessions].some((held) => realPath(held) === resumeReal)) {
        return `session already has an in-flight dispatch: ${resolve(params.resume)}`;
      }
    }
    return undefined;
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: dispatch plan resolution
  private resolvePlan(
    params: AgentToolParams,
    host: HostSession,
    planToolCap: string[] | undefined,
    resolvedCwd: string | undefined,
    persisted: PersistedSession | undefined,
  ): DispatchPlan {
    if (!host.activeTools().includes("Agent")) {
      throw planError(
        "missing-tool-authority",
        "the main session's tool cap does not include Agent; dispatch is not authorized",
      );
    }

    // specs/fleet-tool.md#query
    const tools = planToolCap ?? host.activeTools();

    const definition = params.agent ? this.boot.agentIndex.get(params.agent) : undefined;
    // specs/agent-tool.md#dispatch-plan
    const prompt = definition?.prompt ?? params.prompt ?? DEFAULT_AGENT_PROMPT;
    const agentRecord: AgentRecord = definition
      ? { agent: definition.name }
      : params.prompt === undefined
        ? {}
        : { prompt: params.prompt };

    let sessionPolicy: DispatchPlan["sessionPolicy"];
    if (params.resume === undefined) {
      sessionPolicy = { kind: "persistent" };
    } else {
      const resumePath = resolve(params.resume);
      sessionPolicy = {
        kind: "resume",
        resume: resumePath,
        persistedModel: persisted?.model,
        persistedThinking: persisted?.thinking,
        persistedAgent: persisted?.agent,
      };
    }
    // specs/agent-tool.md#child-session
    const cwd = childCwd(resolvedCwd ?? persisted?.cwd ?? host.cwd());

    // specs/agent-tool.md#model-thinking
    const inventory = host.inventory() ?? [];
    const resolveCtx = resolveContextFromConfig(this.boot.config, inventory);
    let selected:
      | {
          descriptor: Descriptor;
          model: Model<Api>;
          thinking?: ThinkingLevel | undefined;
          source: "call" | "agent" | "persisted" | "inherited";
        }
      | undefined;

    const selectedFrom = (model: string) => {
      const resolved = resolveModelString(model, resolveCtx);
      return {
        descriptor: resolved.descriptor,
        model: resolved.model,
        thinking: resolved.descriptor.thinking,
      };
    };

    if (params.model !== undefined) {
      // specs/agent-tool.md#model-thinking
      selected = { ...selectedFrom(params.model), source: "call" };
    }
    if (!selected && definition?.model !== undefined) {
      selected = { ...selectedFrom(definition.model), source: "agent" };
    }
    if (!selected && sessionPolicy.kind === "resume" && persisted?.model) {
      // specs/agent-tool.md#model-thinking
      const raw = serializeDescriptor({
        provider: persisted.model.provider,
        id: persisted.model.id,
      });
      selected = { ...selectedFrom(raw), source: "persisted" };
    }
    if (!selected) {
      const mainModel = host.model();
      if (!mainModel) {
        throw planError(
          "missing-model",
          "no model available: the agent definition, the resumed session, and the main session supply no model",
        );
      }
      const model = inventory.find(
        (candidate) => candidate.provider === mainModel.provider && candidate.id === mainModel.id,
      );
      if (model === undefined) {
        throw planError(
          "missing-model",
          `main session model "${mainModel.provider}/${mainModel.id}" is not in the model inventory`,
        );
      }
      selected = {
        descriptor: { provider: mainModel.provider, id: mainModel.id },
        model,
        source: "inherited",
      };
    }

    // specs/agent-tool.md#model-thinking
    let thinking = selected.thinking;
    if (
      thinking === undefined &&
      persisted?.model &&
      persisted.thinking !== undefined &&
      persisted.model.provider === selected.descriptor.provider &&
      persisted.model.id === selected.descriptor.id
    ) {
      thinking = persisted.thinking;
    }
    if (thinking === undefined) {
      const mainThinking = host.thinking();
      const mainModel = host.model();
      if (
        mainThinking !== undefined &&
        mainModel &&
        mainModel.provider === selected.descriptor.provider &&
        mainModel.id === selected.descriptor.id
      ) {
        thinking = mainThinking;
      }
    }

    const previousModel =
      sessionPolicy.kind === "resume" &&
      persisted?.model &&
      (selected.descriptor.provider !== persisted.model.provider ||
        selected.descriptor.id !== persisted.model.id)
        ? `${persisted.model.provider}/${persisted.model.id}`
        : undefined;
    // specs/agent-tool.md#foreground-contract
    const finalDescriptor: Descriptor = {
      provider: selected.descriptor.provider,
      id: selected.descriptor.id,
      thinking,
    };

    // specs/model-guidance.md#dispatch-restriction
    const { guidance } = parsedModelGuidance(this.boot.config);
    const guided = guidedModels(guidance, inventory);
    if (
      selected.source !== "inherited" &&
      guidanceActive(guidance, inventory) &&
      !isGuidedDispatch(guided, selected.descriptor.provider, selected.descriptor.id, thinking)
    ) {
      const attempted = serializeDescriptor(finalDescriptor);
      const guidedList = guided.map((g) => g.model).join(", ");
      throw planError(
        "unguided-model",
        `model "${attempted}" is not a guided model; guided models: ${guidedList}`,
      );
    }

    // specs/agent-tool.md#model-thinking, specs/agent-tool.md#child-session
    const warn = (message: string) => emitWarning(host.warn ?? host.notify, `pi-dent: ${message}`);
    const trusted = childProjectTrust(cwd, host.cwd(), this.projectTrusted(), warn);
    const runLevel =
      sessionPolicy.kind === "resume"
        ? resumeRunLevel(thinking, readSettings(cwd, trusted, warn, this.warned), selected.model)
        : thinking;

    return {
      agent: definition ? definition.name : "dynamic",
      prompt,
      agentRecord,
      cwd,
      tools,
      // specs/agent-tool.md#skills
      skills: tools.includes("Skill") ? this.boot.skills : [],
      model: selected.model,
      modelLabel: serializeDescriptor({ ...finalDescriptor, thinking: runLevel }),
      thinking,
      runLevel,
      projectTrusted: trusted,
      modelSource: selected.source,
      previousModel,
      sessionPolicy,
      task: params.task,
      descriptor: finalDescriptor,
    };
  }

  private settleExecutionFailure(
    registry: TaskRegistry,
    row: AgentTaskRow,
    plan: DispatchPlan,
    message: string,
    agentsDir?: string,
  ): ToolResult {
    // specs/task-registry.md#registry-end. Why: the row object is held by the dispatch, so adoption
    // into another registry cannot hide it from settlement.
    if (row.status !== "running") {
      const text = `Agent error: ${message}`;
      return {
        content: [{ type: "text", text }],
        details: { taskId: row.taskId, agent: plan.agent },
        isError: true,
      };
    }
    return this.failureResult(
      registry,
      row,
      plan,
      "execution-error",
      "execution",
      message,
      agentsDir,
    );
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: dispatch lifecycle
  private async runDispatch(
    registry: TaskRegistry,
    registryRow: AgentTaskRow,
    plan: DispatchPlan,
    host: HostSession,
    snapshot: ExecutionSnapshot,
    opts: {
      signal?: AbortSignal | undefined;
      onUpdate?: UpdateCallback | undefined;
      /**
       * The dispatch is a Fleet `query` child (specs/agent-tool.md#child-session).
       */
      fleetQuery?: boolean | undefined;
    } = {},
  ): Promise<ToolResult> {
    const agentsDir = snapshot.agentsDir;
    const resumeKey = plan.sessionPolicy.kind === "resume" ? plan.sessionPolicy.resume : undefined;
    const claimedSessions: string[] = [];
    // specs/agent-tool.md#resume
    const claimSessionFile = (path: string | undefined) => {
      if (!path) return;
      const key = resolve(path);
      inFlightSessions.add(key);
      claimedSessions.push(key);
    };
    claimSessionFile(resumeKey);

    const controller = new AbortController();
    let abortRequested = false;
    let cancelCause: "requested" | "registry-end" | undefined;
    let timedOut = false;
    let timedOutWhy = "";
    const sessionBox: { current?: AgentSession | undefined } = {};
    let session: AgentSession | undefined;
    let fleetChildId: string | undefined;
    // Why: a child's turns are recorded only once the store holds its record.
    let childRegistered = false;
    // specs/agent-tool.md#tools
    const warningChannel = host.warn ?? host.notify;
    const notifyWarning = (message: string): void => {
      emitWarning(warningChannel, `pi-dent: ${message}`);
    };
    // specs/agent-tool.md#child-session
    const warnFleet = (message: string): void => {
      const report = this.deps.reportWarning;
      if (report === undefined) {
        emitWarning(warningChannel, `pi-dent: ${message}`);
        return;
      }
      report(message);
    };
    let childEngine: DispatchEngine | undefined;
    let unsubscribe: (() => void) | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let absoluteTimer: NodeJS.Timeout | undefined;
    // specs/search-tool.md#coverage
    const searchRuntimeForChild = searchRuntime({ zone: readLocalZone() });

    registryRow.cancel = () => {
      // specs/task-record.md#lifecycle
      if (cancelCause === undefined) {
        cancelCause = registry.holderLive(registryRow) ? "requested" : "registry-end";
      }
      controller.abort();
    };
    let wake: (() => void) | undefined;
    const poke = () => wake?.();
    let waiting = false;
    const pending = new Map<number, string>();
    /**
     * specs/agent-tool.md#child-session
     */
    const fleetTurns = new Set<Promise<void>>();
    /**
     * specs/fleet-tool.md#delivery-modes
     */
    const accepting = new Set<TurnAcceptance>();
    /** specs/agent-tool.md#child-session */
    const suspendIdle = (): void => {
      waiting = true;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    // specs/agent-tool.md#cancellation. Why: the listener is attached before the outer signal is
    // inspected, so a cancellation requested during startup is honoured.
    controller.signal.addEventListener("abort", () => {
      abortRequested = true;
      poke();
      const child = sessionBox.current;
      if (child) void child.abort();
    });
    const onOuterAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    // specs/task-registry.md#registry-end and specs/task-registry.md#nesting
    const endAttemptRegistry = (): void => childEngine?.registry.end();

    const liveness = this.boot.config.liveness;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (waiting || liveness.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        timedOut = true;
        timedOutWhy = `idle timeout after ${liveness.idleTimeoutMs}ms`;
        controller.abort();
      }, liveness.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const state: AttemptState = {
      candidate: null,
      usage: emptyUsage(),
      trace: [],
      streamText: "",
      projection: [],
    };
    const sendUpdate = () => {
      if (!opts.onUpdate) return;
      const proj = state.projection.join("\n");
      let text = proj;
      if (state.streamText !== "") {
        text = proj === "" ? state.streamText : `${proj}\n${state.streamText}`;
      }
      opts.onUpdate({
        content: [{ type: "text", text }],
        details: { taskId: registryRow.taskId, agent: plan.agent, streaming: true },
      });
    };
    const pushProgress = (line: string) => {
      registry.progress(registryRow, line);
      state.projection.push(line);
      if (state.projection.length > 10) state.projection.shift();
      sendUpdate();
    };
    const flushIntermediate = (text: string) => {
      if (text !== "") pushProgress(firstLine(text));
    };
    const supersede = () => {
      if (state.candidate) {
        flushIntermediate(state.candidate.text);
        state.candidate = null;
      }
    };
    const childCohorts = new CohortTracker();
    // specs/task-ledger.md#parent-row
    const childLedger =
      this.deps.ledger === undefined
        ? undefined
        : childScope(this.deps.ledger, registryRow, () => plan.cwd);
    const records: AttemptRecord[] = [];
    let sessionPath: string | undefined;

    try {
      let runtime: ModelRuntime;
      try {
        runtime = await sharedModelRuntime();
      } catch (error) {
        return this.failureResult(
          registry,
          registryRow,
          plan,
          "missing-runtime",
          "startup",
          `no live model runtime: ${errorMessage(error)}`,
          agentsDir,
        );
      }
      // specs/agent-tool.md#child-session
      const providers = host.extensionProviders?.();
      if (providers !== undefined) syncExtensionProviders(runtime, providers, notifyWarning);

      const manager =
        plan.sessionPolicy.kind === "persistent"
          ? SessionManager.open(
              join(agentsDir, `${safeName(plan.agent)}-${registryRow.taskId}.jsonl`),
              agentsDir,
              plan.cwd,
            )
          : // specs/agent-tool.md#child-session. Why: plan.cwd, not the host's own header read, decides trust
            // for one directory.
            SessionManager.open(plan.sessionPolicy.resume, undefined, plan.cwd);
      sessionPath = manager.getSessionFile();
      claimSessionFile(sessionPath);

      // specs/agent-tool.md#resume. Why: the listener runs before the host persists the first user
      // message, so the continuation records land right before it.
      let recordsWritten = false;
      const writeContinuationRecords = (): void => {
        if (recordsWritten) return;
        recordsWritten = true;
        const policy = plan.sessionPolicy;
        if (
          policy.kind === "persistent" ||
          !sameAgentRecord(policy.persistedAgent, plan.agentRecord)
        ) {
          manager.appendCustomEntry(AGENT_RECORD_TYPE, plan.agentRecord);
        }
        if (policy.kind !== "resume") return;
        // Why: the host records a selection itself when a run starts, so the file is compared as it now stands.
        const branch = manager.getBranch();
        const lastModel = branch.findLast((entry) => entry.type === "model_change");
        const sameModel =
          lastModel !== undefined &&
          lastModel.provider === plan.model.provider &&
          lastModel.modelId === plan.model.id;
        if (!sameModel) manager.appendModelChange(plan.model.provider, plan.model.id);
        const lastLevel = branch.findLast((entry) => entry.type === "thinking_level_change");
        if (plan.runLevel !== undefined && lastLevel?.thinkingLevel !== plan.runLevel) {
          manager.appendThinkingLevelChange(plan.runLevel);
        }
      };

      // specs/agent-tool.md#child-session
      const childDir = agentsDirFor(sessionPath, manager.getSessionId());

      // specs/task-record.md#lifecycle
      if (
        sessionPath !== undefined &&
        registryRow.background &&
        registryRow instanceof AgentTaskRow &&
        !registryRow.recordPath
      ) {
        try {
          registryRow.recordPath = writeRunningRecord(agentsDir, {
            taskId: registryRow.taskId,
            agent: plan.agent,
            label: registryRow.label,
            model: plan.modelLabel,
            cohort: registryRow.cohort,
            startedAt: registryRow.startedAt,
            sessionPath,
            tags: registryRow.tags,
          });
          // ast-grep-ignore: no-empty-catch -- specs/task-record.md#lifecycle
        } catch {}
      }

      const childSettings = readSettings(plan.cwd, plan.projectTrusted, notifyWarning, this.warned);
      // specs/plugin.md#mcp-servers
      const pluginMcpPlan =
        opts.fleetQuery === true
          ? { sources: snapshot.extensions.sources, register: false }
          : planPluginMcpSession(
              this.boot.plugins,
              snapshot.extensions.sources,
              childSettings.getExtensionPaths(),
              (message) => this.deps.reportWarning?.(message),
            );
      const childGuidanceText = await dispatchChildGuidance(
        this.billing,
        this.boot.config,
        plan.tools,
        host.configuredModels() ?? [],
      );
      // specs/agent-tool.md#registration
      const childModelCatalog = modelCatalog(
        parsedModelGuidance(this.boot.config).guidance,
        host.configuredModels() ?? [],
      );
      const systemPrompt = buildChildSystemPrompt(
        plan.agent === "dynamic"
          ? `${plan.prompt}\n\n${sessionNotes(childDir, plan.tools)}`
          : plan.prompt,
        plan.skills,
        plan.model,
        this.boot.config,
        childGuidanceText,
        this.boot.plugins,
      );
      let childCap: readonly string[] | undefined;
      // specs/extension-task-api.md#buses
      const eventBus = childEventBus(
        this.deps.extensionTasks,
        opts.fleetQuery === true
          ? undefined
          : {
              registry: () => childEngine?.registry,
              cwd: plan.cwd,
              agentDir: childDir,
              calls: childCohorts,
            },
        notifyWarning,
      );
      const loader = new DefaultResourceLoader({
        cwd: plan.cwd,
        eventBus,
        agentDir: getAgentDir(),
        settingsManager: childSettings,
        noExtensions: true,
        // specs/agent-tool.md#tools
        additionalExtensionPaths: [...pluginMcpPlan.sources],
        extensionFactories: [
          ...(this.deps.builtinExtensions ?? defaultBuiltinExtensions()),
          // specs/agent-tool.md#background-contract
          (pi) => registerReadErrorHint(pi, () => childDir),
          // Plugin-declared HTTPS MCP servers (specs/plugin.md#mcp-servers).
          ...(pluginMcpPlan.register
            ? [
                pluginMcpExtensionFactory(this.boot.plugins, (d) =>
                  this.deps.reportWarning?.(d.message),
                ),
              ]
            : []),
          // specs/agent-tool.md#tools
          (pi) => {
            let firstRun = true;
            pi.on("before_agent_start", (event) => {
              if (!firstRun) return;
              firstRun = false;
              if (childCap === undefined) throw new Error("effective tool cap not resolved");
              const tools = capActiveTools(childCap, pi.getAllTools());
              pi.setActiveTools(tools);
              event.systemPromptOptions.selectedTools = tools;
            });
          },
          providerResponseObserver(this.responseBus, plan.model.provider),
        ],
        // specs/agent-tool.md#tools and specs/agent-tool.md#skills
        ...droppedResourceOverrides(),
        systemPrompt,
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      const loadOutcome = inheritedLoadOutcome(snapshot.extensions.sources, loaded);
      // specs/agent-tool.md#tools
      for (const failure of loadOutcome.failures) {
        notifyWarning(`extension ${failure.path} failed to load: ${failure.error}`);
      }
      for (const conflict of loadOutcome.conflicts) {
        notifyWarning(`extension ${conflict.path} reported a conflict: ${conflict.error}`);
      }
      for (const failure of loadOutcome.others) {
        notifyWarning(`extension ${failure.path} failed: ${failure.error}`);
      }
      for (const source of loadOutcome.omitted) {
        notifyWarning(`extension ${source} was not loaded`);
      }

      const childHost = hostFromSessionBox(sessionBox, {
        sent: (token, message) => {
          pending.set(token, message);
        },
        failed: (token) => {
          pending.delete(token);
          poke();
        },
      });
      // specs/agent-tool.md#background-contract
      const childEngineOrThrow = (): DispatchEngine => {
        if (!childEngine) throw new Error("child engine not initialized");
        return childEngine;
      };
      // specs/agent-tool.md#child-session
      const childToolDeps = {
        registry: () => childEngineOrThrow().registry,
        hostProvider: () => childHost,
        cohortFor: (toolCallId: string) => childCohorts.cohortFor(toolCallId),
        agentDir: () => childDir,
        extraEnv: () => ({ PI_DENT_SESSION_DIR: childDir, PI_DENT_SESSION_KIND: "agent" }),
      };
      const childTools: ToolDefinition[] = [
        makeBashTool({
          ...childToolDeps,
          settings: (bashCwd) => this.bashSettings(bashCwd, plan.projectTrusted),
        }),
        makeAgentTool({
          boot: this.boot,
          modelCatalog: childModelCatalog,
          dispatch: (call) => childEngineOrThrow().dispatch(call),
          hostProvider: () => childHost,
          cohortFor: (toolCallId) => childCohorts.cohortFor(toolCallId),
        }),
        makeTaskTool({
          registry: () => childEngineOrThrow().registry,
          ledger: () => childLedger?.holder.ledger,
        }),
        makePluginTool(this.liveCatalog),
        makeSessionTool({
          boot: this.boot,
          hostProvider: () => childHost,
          sessionKind: "agent",
          billing: this.billing,
          // A child session's figures are its dispatch's row's (specs/session-tool.md#result).
          ledger:
            childLedger === undefined
              ? undefined
              : { holder: childLedger.holder, row: registryRow },
        }),
        makeScriptTool({
          catalog: this.liveCatalog,
          ...childToolDeps,
          toolsAllow: () => parseScript(this.boot.config).toolsAllow ?? DEFAULT_TOOLS_ALLOW,
        }),
        // specs/agent-tool.md#tools
        makeSearchTool({
          runtime: searchRuntimeForChild,
          host: () => ({
            sessionFile: childHost.sessionFile(),
            agentDirectory: childDir,
            main: false,
          }),
        }),
        // specs/agent-tool.md#tools, pi-dent-markdown markdown-tool.md#registration
        makeMarkdownTool(markdownRuntime()),
      ];
      if (this.fleet)
        childTools.push(makeFleetTool({ fleet: this.fleet, hostProvider: () => childHost }));
      if (plan.skills.length > 0) childTools.push(makeSkillTool(this.boot));

      const inheritedTools = availableInheritedTools(snapshot.extensions, loadOutcome.unavailable);
      // specs/agent-tool.md#child-tools-event, specs/agent-tool.md#tools
      const suppliedToolNames: string[] = [];
      if (opts.fleetQuery !== true && this.responseBus !== undefined) {
        const payload: ChildToolsEventPayload = {
          version: 1,
          taskId: registryRow.taskId,
          cwd: plan.cwd,
          tools: [],
        };
        try {
          this.responseBus.emit(CHILD_TOOLS_EVENT, payload);
        } catch (error) {
          // specs/agent-tool.md#child-tools-event
          notifyWarning(`child-tools event emission failed: ${errorMessage(error)}`);
        }
        const accepted = suppliedChildTools(
          payload.tools,
          new Set(childTools.map((tool) => tool.name)),
          childLoadedToolNames(loaded),
          notifyWarning,
        );
        for (const tool of accepted) {
          suppliedToolNames.push(tool.name);
          childTools.push(tool);
        }
      }

      // specs/agent-tool.md#tools. Why: the allowlist also gates customTools in the SDK.
      const cap = effectiveToolCap(plan.tools, childTools, inheritedTools, suppliedToolNames);
      childCap = cap;
      // specs/agent-tool.md#tools. Why: the SDK keeps an MCP tool callable without the allowlist naming it.
      const excludedToolNames = MCP_RESOURCE_TOOL_NAMES.filter((name) => !cap.includes(name));
      if (!cap.some((name) => name.startsWith("mcp__"))) excludedToolNames.push("mcp__*");
      // specs/agent-tool.md#model-thinking. Why: the host would otherwise replay the file's last level.
      const sessionOptions: CreateAgentSessionOptions = {
        cwd: plan.cwd,
        modelRuntime: runtime,
        model: plan.model,
        ...(plan.runLevel === undefined ? {} : { thinkingLevel: plan.runLevel }),
        tools: cap,
        excludeTools: excludedToolNames,
        customTools: childTools,
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: childSettings,
      };
      // specs/agent-tool.md#compaction. Why: applied after the loader's reload, which re-reads the settings
      // files and would drop the override.
      childSettings.applyOverrides({ compaction: childCompaction(snapshot.compaction) });
      const created = await createAgentSession(sessionOptions);
      session = created.session;
      sessionBox.current = session;
      // specs/agent-tool.md#tools
      await session.bindExtensions({
        onError: (event) => {
          notifyWarning(
            `extension ${event.extensionPath} failed in ${event.event}: ${event.error}`,
          );
        },
      });
      // specs/agent-tool.md#tools
      const registeredTools = session.getAllTools();
      session.setActiveToolsByName(capActiveTools(cap, registeredTools));
      const registeredNames = new Set(registeredTools.map((tool) => tool.name));
      for (const name of cap) {
        if (!registeredNames.has(name))
          notifyWarning(`tool ${name} of the effective tool cap is not registered`);
      }
      // specs/agent-tool.md#child-tools-event
      const extensionRegisteredNames = new Set(
        session.extensionRunner.getAllRegisteredTools().map((tool) => tool.definition.name),
      );
      for (const name of suppliedToolNames) {
        if (cap.includes(name) && extensionRegisteredNames.has(name))
          notifyWarning(
            `tool ${name} supplied by the child-tools listener replaces a tool the child's extension registered: the supplied definition is bound`,
          );
      }
      // specs/agent-tool.md#child-session
      const planModel = plan.model;
      if (
        planModel.api === VIRTUAL_MODEL_API &&
        !runtime
          .getModels()
          .some(
            (candidate) =>
              candidate.provider === planModel.provider &&
              candidate.id === planModel.id &&
              candidate.api === VIRTUAL_MODEL_API,
          )
      ) {
        return this.failureResult(
          registry,
          registryRow,
          plan,
          "missing-model",
          "startup",
          `virtual model ${planModel.provider}/${planModel.id} is not available to the child: virtual models are not inherited`,
          agentsDir,
        );
      }
      if (this.fleet && !opts.fleetQuery) {
        const currentChild = (): AgentSession => {
          const current = sessionBox.current;
          if (!current) throw new Error("no live child session for Fleet delivery");
          return current;
        };
        fleetChildId = session.sessionId;
        try {
          const registration = this.fleet.registerChild(
            host.sessionId(),
            {
              sessionId: session.sessionId,
              agentsDir: childDir,
              cwd: () => childHost.cwd(),
              // specs/agent-tool.md#child-session
              isIdle: () => fleetTurns.size === 0 && currentChild().isIdle,
              abortTurn: () => {
                void currentChild()
                  .abort()
                  .catch((error: unknown) => {
                    warnFleet(`Fleet child abort failed: ${errorMessage(error)}`);
                  });
              },
              // specs/agent-tool.md#child-session, specs/fleet-tool.md#delivery-modes
              // Why: the turn's end is tracked apart from the message's outcome (specs/fleet-tool.md#delivery-modes).
              deliverTurn: (text, mode) => {
                const child = currentChild();
                const acceptance: TurnAcceptance = { resolve: () => {}, reject: () => {} };
                const accepted = new Promise<void>((accept, refuse) => {
                  acceptance.resolve = accept;
                  acceptance.reject = refuse;
                });
                accepting.add(acceptance);
                const settleAcceptance = (error?: unknown): void => {
                  if (!accepting.delete(acceptance)) return;
                  if (error === undefined) acceptance.resolve();
                  else acceptance.reject(error);
                };
                // Why: compaction keeps the session busy without streaming, and a prompt sent then is refused.
                if (mode === "steer" && child.isStreaming) settleAcceptance();
                const turn = child
                  .sendUserMessage(text, { deliverAs: mode })
                  .catch((error: unknown) => {
                    warnFleet(`Fleet child delivery failed: ${errorMessage(error)}`);
                    settleAcceptance(error);
                  })
                  .finally(() => {
                    fleetTurns.delete(turn);
                    // specs/fleet-tool.md#delivery-modes
                    if (mode === "followUp" && childRegistered && fleetChildId) {
                      this.fleet?.recordChildTurnStart(fleetChildId);
                    }
                    settleAcceptance();
                    poke();
                  });
                fleetTurns.add(turn);
                poke();
                return accepted;
              },
              runBuiltinCommand: (name) => {
                const current = currentChild();
                if (name !== "compact" && name !== "abort") return false;
                const operation = name === "compact" ? current.compact() : current.abort();
                void operation.catch((error: unknown) => {
                  warnFleet(`Fleet child /${name} failed: ${errorMessage(error)}`);
                });
                return true;
              },
              // specs/agent-tool.md#child-session
              runQuery: (query) =>
                this.runIsolatedQuery(childHost, query, childLedger, () => plan.projectTrusted),
              // specs/agent-tool.md#tools
              notify: (text) => emitWarning(warningChannel, text),
            },
            plan.task,
          );
          if (registration === "refused") {
            warnFleet(ownedElsewhereWarning(session.sessionId));
          } else if (registration === "own") {
            warnFleet(ownSessionWarning(session.sessionId));
          } else if (registration === "closed") {
            warnFleet(
              `Fleet child registration for session ${session.sessionId} skipped: the local session store is closed`,
            );
          } else {
            childRegistered = true;
          }
        } catch (error) {
          warnFleet(`Fleet child registration failed: ${errorMessage(error)}`);
        }
      }
      sessionPath = session.sessionFile;
      if (sessionPath) registry.amend(registryRow, { sessionPath });

      // oxlint-disable-next-line max-lines-per-function -- accepted size debt: child session event subscriber
      unsubscribe = session.subscribe((event) => {
        // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- default: an event type this extension does not track only re-arms the idle timer
        switch (event.type) {
          case "agent_start":
            if (childRegistered && fleetChildId) {
              this.fleet?.recordChildTurnStart(fleetChildId);
            }
            for (const acceptance of accepting) acceptance.resolve();
            accepting.clear();
            waiting = false;
            armIdle();
            break;
          case "agent_settled":
            if (childRegistered && fleetChildId) this.fleet?.recordTurnEnd(fleetChildId);
            poke();
            break;
          case "message_start":
            if (event.message.role === "custom" && event.message.customType === "pi-dent-tasks")
              pending.delete(notificationToken(event.message.details));
            if (event.message.role === "assistant") {
              state.streamText = "";
              childCohorts.onMessageStartAssistant();
            }
            armIdle();
            break;
          case "message_update": {
            if (
              event.message.role === "assistant" &&
              event.assistantMessageEvent.type === "text_delta"
            ) {
              state.streamText += event.assistantMessageEvent.delta;
              sendUpdate();
            }
            armIdle();
            break;
          }
          case "message_end": {
            const message = event.message;
            if (message.role === "user") writeContinuationRecords();
            if (message.role === "assistant") {
              const text = textOfContent(message.content);
              const usage = message.usage;
              if (usage) {
                state.usage.input += usage.input;
                state.usage.output += usage.output;
                state.usage.cacheRead += usage.cacheRead;
                state.usage.cacheWrite += usage.cacheWrite;
                state.usage.cost += usage.cost.total;
                state.usage.contextTokens = Math.max(state.usage.contextTokens, usage.totalTokens);
              }
              state.usage.turns += 1;
              // specs/agent-tool.md#usage
              if (registryRow.status === "running") {
                registry.amend(registryRow, {
                  usage: addMessage(registryRow.usage, message.usage),
                  toolCalls: (registryRow.toolCalls ?? 0) + toolCallCount(message.content),
                  context: contextOccupancy(message, childHost.contextWindow()),
                });
                this.usageTally.addMessage(message.usage);
              }
              // specs/agent-tool.md#terminal-candidate, specs/agent-tool.md#child-session
              const messageError = message.errorMessage ?? "";
              state.committedError =
                message.stopReason === "aborted"
                  ? undefined
                  : message.stopReason === "error" || messageError !== ""
                    ? messageError === ""
                      ? `model error (stopReason ${message.stopReason})`
                      : messageError
                    : undefined;
              const eligible =
                message.stopReason === "stop" ||
                message.stopReason === "error" ||
                message.stopReason === "aborted" ||
                (message.errorMessage ?? "") !== "" ||
                !hasToolCall(message.content);
              if (eligible) {
                supersede();
                state.candidate = {
                  text,
                  stopReason: message.stopReason,
                  errorMessage: message.errorMessage,
                };
              } else {
                flushIntermediate(text);
              }
            }
            armIdle();
            break;
          }
          case "turn_start":
            supersede();
            armIdle();
            break;
          case "compaction_end":
            // specs/task.md#task-tree-widget
            if (
              registryRow.status === "running" &&
              event.result !== undefined &&
              !event.aborted &&
              (event.errorMessage ?? "") === ""
            ) {
              registry.amend(registryRow, {
                context: { used: 0, capacity: registryRow.context?.capacity ?? 0 },
              });
            }
            break;
          case "tool_execution_start":
            childCohorts.onToolExecutionStart(event.toolCallId, event.toolName);
            childLedger?.calls.started(event.toolCallId, event.parentToolCallId);
            state.trace.push({
              kind: "tool_call",
              agent: plan.agent,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
            });
            pushProgress(`tool_call ${event.toolName}`);
            armIdle();
            break;
          case "tool_execution_end":
            childLedger?.calls.ended(event.toolCallId);
            state.trace.push({
              kind: "tool_result",
              agent: plan.agent,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              isError: event.isError,
            });
            pushProgress(`tool_result ${event.toolName}`);
            supersede();
            armIdle();
            break;
          default:
            armIdle();
            break;
        }
      });

      const sessionFile = () => session?.sessionFile;
      let retriesLeft = this.boot.maxRecoveryRetries;
      let taskText = plan.task;
      let outcome: AttemptOutcome | undefined;

      const buildRecord = (result: AttemptOutcome): AttemptRecord => ({
        agent: plan.agent,
        status: result.status,
        stopReason: result.stopReason,
        failureCode: result.failureCode,
        failurePhase: result.failurePhase,
        model: plan.modelLabel,
        modelSource: plan.modelSource,
        previousModel: plan.previousModel,
        usage: { ...state.usage },
        sessionPath: sessionFile(),
        trace: [...state.trace],
      });

      const classify = (
        promptError: string | undefined,
        abortedDuringRun: boolean,
      ): AttemptOutcome =>
        classifyAttempt(
          state.candidate,
          state.committedError,
          Boolean(sessionFile()),
          abortedDuringRun,
          promptError,
          timedOut,
          timedOutWhy,
        );

      // specs/agent-tool.md#child-session
      const waitForTasks = async (current: AgentSession, tasks: TaskRegistry) => {
        const unwatch = tasks.subscribe(poke);
        try {
          while (!abortRequested && !timedOut) {
            // specs/agent-tool.md#child-session
            if (state.candidate !== null && state.candidate.stopReason !== "stop") break;
            if (fleetTurns.size > 0) {
              // Why: the child is idle until the Fleet turn's preflight sets it running, so both windows count as busy.
              suspendIdle();
            } else if (current.isIdle) {
              if (state.candidate?.stopReason !== "stop") break;
              if (pending.size > 0) {
                if (current.agent.hasQueuedMessages()) {
                  // Why: a message left on the SDK followUp queue after the run settled is delivered as a new run.
                  current.agent.clearFollowUpQueue();
                  for (const [token, message] of pending) {
                    void sendNotification(current, token, message).catch(() => {
                      pending.delete(token);
                      poke();
                    });
                  }
                } else {
                  await new Promise((done) => setImmediate(done));
                  if (current.isIdle && !current.agent.hasQueuedMessages()) pending.clear();
                }
                continue;
              }
              if (tasks.holdingCount === 0) {
                endAttemptRegistry();
                break;
              }
              suspendIdle();
            }
            await new Promise<void>((done) => {
              wake = done;
            });
            wake = undefined;
          }
          // Why: an aborted notification turn must reach the session file before disposal.
          if (!current.isIdle) {
            let grace: NodeJS.Timeout | undefined;
            await Promise.race([
              current.abort(),
              new Promise((done) => {
                grace = setTimeout(done, 2000);
              }),
            ]);
            clearTimeout(grace);
          }
        } finally {
          unwatch();
          wake = undefined;
          waiting = false;
        }
      };

      /**
       * specs/agent-tool.md#child-session
       */
      const waitForFleetTurns = async (): Promise<void> => {
        if (fleetTurns.size === 0) return;
        suspendIdle();
        while (fleetTurns.size > 0 && !abortRequested && !timedOut) {
          await new Promise<void>((done) => {
            wake = done;
          });
          wake = undefined;
        }
        waiting = false;
      };

      /**
       * specs/agent-tool.md#child-session
       */
      const endFleetTurns = async (): Promise<void> => {
        if (fleetTurns.size === 0) return;
        const child = sessionBox.current;
        if (child) {
          try {
            await child.abort();
          } catch (error) {
            warnFleet(`Fleet child abort failed: ${errorMessage(error)}`);
          }
        }
        while (fleetTurns.size > 0 && !timedOut) {
          await new Promise<void>((done) => {
            wake = done;
          });
          wake = undefined;
        }
      };

      /**
       * specs/agent-tool.md#result-contract. Why: it never clears a liveness expiry, which stays the attempt's until the loop settles on it.
       */
      const resetAttempt = (): void => {
        state.candidate = null;
        state.committedError = undefined;
        state.trace = [];
        state.streamText = "";
        state.usage = emptyUsage();
        pending.clear();
        waiting = false;
      };

      for (let attempt = 1; ; attempt++) {
        resetAttempt();

        // specs/agent-tool.md#result-contract
        if (!host.activeTools().includes("Agent")) {
          outcome = {
            status: "failed",
            stopReason: "error",
            failureCode: "missing-tool-authority",
            failurePhase: "plan-resolution",
            errorMessage: "the main session's tool cap no longer includes Agent",
          };
          records.push(buildRecord(outcome));
          break;
        }

        // specs/agent-tool.md#cancellation
        if (abortRequested) {
          outcome = cancelledOutcome;
          records.push(buildRecord(outcome));
          break;
        }

        // specs/agent-tool.md#background-contract
        endAttemptRegistry();
        // specs/task-registry.md#cohorts, specs/task-registry.md#registry-end, specs/agent-tool.md#tools
        // (specs/task-registry.md#registry-end): a Fleet query dispatch's attempt reports neither.
        const childDeps: EngineDeps = {
          bashSettings: this.bashSettings,
          // specs/agent-tool.md#child-session
          projectTrusted: () => plan.projectTrusted,
          settingsWarned: this.warned,
          reportWarning: this.deps.reportWarning,
          reportNotification: opts.fleetQuery === true ? undefined : notifyWarning,
          builtinExtensions: this.deps.builtinExtensions,
          extensionTasks: this.deps.extensionTasks,
          liveCatalog: this.liveCatalog,
          // specs/agent-tool.md#usage
          usageTally: this.usageTally,
          ledger: childLedger,
        };
        childEngine = new DispatchEngine(
          this.boot,
          () => (sessionBox.current ? childHost : undefined),
          this.fleet,
          this.billing,
          this.responseBus,
          childDeps,
        );
        registry.attach(registryRow, childEngine.registry);
        // specs/agent-tool.md#child-session
        await waitForFleetTurns();
        if (abortRequested || timedOut) {
          outcome = classify(undefined, abortRequested);
          records.push(buildRecord(outcome));
          break;
        }
        resetAttempt();

        armIdle();
        if (liveness.absoluteTimeoutMs > 0) {
          absoluteTimer = setTimeout(() => {
            timedOut = true;
            timedOutWhy = `absolute timeout after ${liveness.absoluteTimeoutMs}ms`;
            controller.abort();
          }, liveness.absoluteTimeoutMs);
          absoluteTimer.unref?.();
        }

        let promptError: string | undefined;
        let abortedDuringRun = false;
        try {
          await session.prompt(taskText, { expandPromptTemplates: false });
          if (opts.fleetQuery !== true) await waitForTasks(session, childEngine.registry);
          abortedDuringRun = abortRequested;
        } catch (error) {
          abortedDuringRun = abortRequested;
          promptError = errorMessage(error);
        }
        // specs/agent-tool.md#child-session
        await endFleetTurns();
        if (idleTimer) clearTimeout(idleTimer);
        if (absoluteTimer) clearTimeout(absoluteTimer);
        idleTimer = undefined;
        absoluteTimer = undefined;

        outcome = classify(promptError, abortedDuringRun);
        records.push(buildRecord(outcome));
        endAttemptRegistry();

        const canRetry =
          outcome.retry !== undefined &&
          retriesLeft > 0 &&
          !abortRequested &&
          !timedOut &&
          registry.holderLive(registryRow);
        if (!canRetry) break;
        retriesLeft -= 1;
        taskText =
          outcome.retry === "ask-why"
            ? `${plan.task}\n\nWhy did you previously decline? Explain, then complete the task if you legitimately can.`
            : plan.task;
      }

      if (!outcome) throw new Error("attempt loop exited without an outcome");
      let final = outcome;
      if (final.status === "completed") {
        const file = session.sessionFile;
        if (!file || !existsSync(file) || !statSync(file).isFile()) {
          final = {
            status: "failed",
            stopReason: "error",
            failureCode: "execution-error",
            failurePhase: "execution",
            errorMessage: "attempt completed without a retained session file (contract violation)",
          };
          const record = buildRecord(final);
          records[records.length - 1] = record;
        }
      }

      return this.settleAndFormat(
        registry,
        registryRow,
        plan,
        final,
        records,
        sessionPath,
        agentsDir,
        cancelCause === "registry-end",
      );
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
      for (const key of claimedSessions) inFlightSessions.delete(key);
      registryRow.cancel = undefined;
      unsubscribe?.();
      searchRuntimeForChild.stop();
      endAttemptRegistry();
      if (fleetChildId) {
        try {
          this.fleet?.unregisterChild(fleetChildId);
        } catch (error) {
          warnFleet(`Fleet child cleanup failed: ${errorMessage(error)}`);
        }
      }
      if (session) {
        // specs/agent-tool.md#tools
        const shutdownMs = this.deps.extensionShutdownTimeoutMs ?? EXTENSION_SHUTDOWN_TIMEOUT_MS;
        const shutdown = await extensionShutdown(session, shutdownMs);
        if (shutdown === "timeout") {
          notifyWarning(
            `extension shutdown timed out after ${shutdownMs}ms; resources may remain active`,
          );
        } else if (shutdown !== "done") {
          notifyWarning(`extension session shutdown failed: ${errorMessage(shutdown.error)}`);
        }
      }
      try {
        session?.dispose();
      } catch (error) {
        notifyWarning(`child session dispose failed: ${errorMessage(error)}`);
      }
      sessionBox.current = undefined;
    }
  }

  private failureResult(
    registry: TaskRegistry,
    row: AgentTaskRow,
    plan: DispatchPlan,
    code: FailureCode,
    phase: FailurePhase,
    message: string,
    agentsDir?: string,
  ): ToolResult {
    const record: AttemptRecord = {
      agent: plan.agent,
      status: "failed",
      stopReason: "error",
      failureCode: code,
      failurePhase: phase,
      model: plan.modelLabel,
      modelSource: plan.modelSource,
      previousModel: plan.previousModel,
      usage: emptyUsage(),
      trace: [],
    };
    return this.settleAndFormat(
      registry,
      row,
      plan,
      {
        status: "failed",
        stopReason: "error",
        failureCode: code,
        failurePhase: phase,
        errorMessage: message,
      },
      [record],
      undefined,
      agentsDir,
    );
  }

  private settleAndFormat(
    registry: TaskRegistry,
    row: AgentTaskRow,
    plan: DispatchPlan,
    outcome: AttemptOutcome,
    records: AttemptRecord[],
    sessionPath: string | undefined,
    agentsDir: string | undefined,
    registryEndCancellation = false,
  ): ToolResult {
    const isError = outcome.status !== "completed";
    const finalText = outcome.finalText ?? "";
    let text: string;
    if (isError) {
      // specs/agent-tool.md#terminal-candidate
      const message =
        (outcome.errorMessage === "" ? undefined : outcome.errorMessage) ??
        (finalText === "" ? undefined : finalText) ??
        outcome.stopReason;
      text = `Agent ${outcome.stopReason}: ${message}`;
      // specs/agent-tool.md#result-contract. Why: a fresh session cancelled before its first prompt has a path the host never wrote.
      if (sessionPath && mayBeFile(sessionPath)) {
        text += `\nSession: ${sessionPath}`;
      }
    } else {
      text = finalText === "" ? "(no output)" : finalText;
    }

    // specs/agent-tool.md#result-contract
    let resultPath: string | undefined;
    if (row.background && text.length > SPILL_THRESHOLD && agentsDir) {
      try {
        const spillPath = join(agentsDir, `${safeName(row.taskId)}.result.md`);
        writeFileSync(spillPath, text, "utf8");
        resultPath = spillPath;
      } catch {
        resultPath = undefined;
      }
    }

    registry.settle(row, {
      status: outcome.status,
      result: text,
      resultPath,
    });
    // specs/task-record.md#lifecycle. Why: a cancellation the task registry's own end caused leaves the
    // record running, so the next rebuild reports the task interrupted.
    const cancelledByEnd = outcome.status === "cancelled" && registryEndCancellation;
    if (row.background && row.recordPath && !cancelledByEnd) {
      try {
        rewriteSettledRecord(row.recordPath, {
          status: outcome.status,
          settledAt: row.settledAt ?? Date.now(),
          resultPath,
        });
        // ast-grep-ignore: no-empty-catch -- specs/task-record.md#lifecycle
      } catch {}
    }
    return {
      content: [{ type: "text", text }],
      details: {
        taskId: row.taskId,
        agent: plan.agent,
        results: records,
        final: !isError || undefined,
      },
      ...(isError ? { isError: true } : {}),
    };
  }
}
