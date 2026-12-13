import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { mayBeFile, realPath, statOrUndefined } from "./fs-probe.ts";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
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
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import {
  type AgentDefinition,
  applyAgentsOverride,
  type SkillEntry,
  composePluginCatalogs,
  discoverAgents,
  discoverSkills,
} from "./catalogs.ts";
import { resolveCwdParam } from "./cwd-param.ts";
import {
  type PluginEntry,
  appendPluginContext,
  discoverPlugins,
  LivePluginCatalog,
  readFreshPluginCatalog,
} from "./plugins.ts";
import { planPluginMcpSession, pluginMcpExtensionFactory } from "./plugin-mcp.ts";
import { type BootConfig, parseScript, parseTaskBrowser, readConfig } from "./config.ts";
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
  modelClassDiagnostics,
} from "./model-string.ts";
import { mergedObject } from "./config.ts";
import { type FleetCoordinator, ownedElsewhereWarning, ownSessionWarning } from "./fleet.ts";
import { AgentTaskRow, TaskRegistry, type TaskStatus, SPILL_THRESHOLD } from "./registry.ts";
import type { SettleStatus } from "./task-row.ts";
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
import {
  type Diagnostic,
  errorCode,
  errorMessage,
  firstLine,
  isNonNegativeInteger,
  isPlainObject,
  safeName,
} from "./util.ts";

/**
 * Dispatch engine per specs/agent-tool.md: frozen dispatch plans, in-process
 * SDK child sessions, bounded caller-owned recovery, in-place continuation,
 * liveness deadlines, cooperative cancellation, result spill, and observation.
 */

type StopReason = "stop" | "error" | "aborted" | "timeout";
export type FailurePhase = "plan-resolution" | "startup" | "execution";

/** Failure codes per specs/agent-tool.md#dispatch-plan, specs/agent-tool.md#child-session, and specs/agent-tool.md#result-contract. */
type PlanFailureCode =
  | "missing-tool-authority"
  | "missing-model"
  | "missing-model-class"
  | "ambiguous-model"
  | "unsupported-thinking"
  | "unguided-model"
  | "provider-not-configured"
  | "invalid-plan";
type StartupFailureCode = "missing-runtime" | "missing-model";
type ExecutionFailureCode = "invalid-turn" | "timeout" | "aborted" | "execution-error";
export type FailureCode = PlanFailureCode | StartupFailureCode | ExecutionFailureCode;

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

export interface BootSnapshot {
  cwd: string;
  config: BootConfig;
  agents: AgentDefinition[];
  agentIndex: Map<string, AgentDefinition>;
  skills: SkillEntry[];
  skillIndex: Map<string, SkillEntry>;
  plugins: PluginEntry[];
  /** Namespace -> first admitted plugin (specs/plugin.md#plugin-catalog). */
  pluginIndex: Map<string, PluginEntry>;
  diagnostics: Diagnostic[];
  maxRecoveryRetries: number;
  sessionTtlDays: number;
}

/** Result shape returned by every pi-dent tool (specs/agent-tool.md#result-contract). */
export type ToolResult = AgentToolResult<Record<string, unknown>>;

export type UpdateCallback = (partial: ToolResult) => void;

export interface DispatchCall {
  toolCallId: string;
  params: AgentToolParams;
  signal?: AbortSignal | undefined;
  onUpdate?: UpdateCallback | undefined;
  /** Undefined when no live main session exists: the dispatch has no tool cap (specs/agent-tool.md#tools). */
  host: HostSession | undefined;
  cohortId: string;
  /**
   * Restricted plan tool cap (Fleet `query` children, specs/fleet-tool.md#query):
   * the exact tools the child binds; dispatch authority still comes from the
   * host tool cap.
   */
  planToolCap?: string[] | undefined;
  /** Set only by the Fleet `query` path: its attempt never waits for running rows (specs/agent-tool.md#child-session). */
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

/** One tool of the dispatching session that an inherited extension source provided. */
interface InheritedTool {
  readonly name: string;
  readonly source: string;
}

/**
 * The extension sources a child inherits (specs/agent-tool.md#tools), snapshotted
 * from the dispatching session's complete tool inventory before the child starts.
 */
export interface InheritedExtensions {
  /** Sources the child loads: file paths first, then built-ins, each group in inventory order. */
  readonly sources: readonly string[];
  /** The tools those sources provided in the dispatching session, in inventory order. */
  readonly tools: readonly InheritedTool[];
}

export interface ExecutionSnapshot {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly agentsDir: string;
  readonly compaction: CompactionSettings | undefined;
  /** The extension sources the child loads, and the tools they provide (specs/agent-tool.md#tools). */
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
  /** The effective thinking level: the selection of thinking precedence. */
  readonly thinking?: ThinkingLevel | undefined;
  /** The level the child starts at: a resume's clamped run level, else `thinking` (specs/agent-tool.md#model-thinking). */
  readonly runLevel?: ThinkingLevel | undefined;
  /** The child's project trust, for its settings reads (specs/agent-tool.md#child-session). */
  readonly projectTrusted: boolean;
  readonly modelSource: "call" | "agent" | "persisted" | "inherited";
  readonly previousModel?: string | undefined;
  /** The agent record the dispatch appends to its session file (specs/agent-tool.md#resume). */
  readonly agentRecord: AgentRecord;
  readonly sessionPolicy:
    | { readonly kind: "persistent" }
    | {
        readonly kind: "resume";
        readonly resume: string;
        /** Persisted facts read at plan time, before the dispatch appends anything (specs/agent-tool.md#resume). */
        readonly persistedModel?: { readonly provider: string; readonly id: string } | undefined;
        readonly persistedThinking?: ThinkingLevel | undefined;
        readonly persistedAgent?: AgentRecord | undefined;
      };
  readonly task: string;
  readonly descriptor: Descriptor;
}

const REFUSAL_PATTERN = /cannot assist with that request/i;
/** Longest trimmed final text still read as a refusal; a longer one merely quotes the phrase. */
const REFUSAL_MAX_LENGTH = 300;

function isRefusal(text: string): boolean {
  return text.trim().length <= REFUSAL_MAX_LENGTH && REFUSAL_PATTERN.test(text);
}
const TRANSIENT_PATTERN =
  /(\b429\b|\b(500|502|503|504|52\d)\b|rate.?limit|overload|quota|service unavailable|network|timeout|timed out|econn|fetch failed|etimedout|eai_again|retryable)/i;
const NON_TRANSIENT_PATTERN =
  /(\b401\b|\b403\b|unauthorized|forbidden|api key|authentication|invalid request|missing model|not found)/i;

/** Session files held by a running dispatch, shared across every engine (per resolved path). */
const inFlightSessions = new Set<string>();

function planError(code: PlanFailureCode, message: string): PlanError {
  return new PlanError(code, message);
}

/**
 * pi's built-in tool names. The SDK does not export its built-in name set
 * ("allToolNames" in "dist/core/tools/index.js" of @earendil-works/pi-coding-agent
 * 1.7.0 is not re-exported from the package root), so the set is mirrored here
 * from that source.
 */
const PI_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

/**
 * Tool names pi-dent never binds in a child (specs/agent-tool.md#tools): the tool-cap name
 * `bash`, and `Schedule`, `AskUserQuestion`, and `PluginUI`, which an extension registering
 * them does not make bindable. `PluginUI` serves the host application's plugin UI, which a
 * child session has no surface for.
 */
const UNBINDABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "Schedule",
  "AskUserQuestion",
  "PluginUI",
]);

/**
 * The MCP resource tool names pi treats as MCP tools (`isMcpToolName` in
 * dist/core/mcp-servers.js), which stay callable without the allowlist naming
 * them.
 */
const MCP_RESOURCE_TOOL_NAMES: readonly string[] = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

/**
 * Parent inventory names preserve tools registered only at session_start (MCP proxies).
 * The cap remains the authority (specs/agent-tool.md#tools). A supplied name binds as a child tool;
 * the only name it lifts out of the unbindable set is `PluginUI`
 * (specs/agent-tool.md#child-tools-event).
 */
export function effectiveToolCap(
  toolCap: readonly string[],
  childTools: readonly { name: string }[],
  inheritedTools: readonly string[],
  suppliedToolNames: readonly string[] = [],
): string[] {
  const bound = new Set(childTools.map((tool) => tool.name));
  // An in-process definition wins over an extension tool of the same name: pi-dent's
  // child tools remain its own (specs/agent-tool.md#tools).
  const external = new Set(inheritedTools.filter((name) => !bound.has(name)));
  const pluginUiSupplied = suppliedToolNames.includes("PluginUI");
  return toolCap.filter(
    (name) =>
      (!UNBINDABLE_TOOL_NAMES.has(name) || (pluginUiSupplied && name === "PluginUI")) &&
      (PI_BUILTIN_TOOL_NAMES.has(name) || bound.has(name) || external.has(name)),
  );
}

/** The event a listener supplies a child's tools through (specs/agent-tool.md#child-tools-event). */
export const CHILD_TOOLS_EVENT = "pi-dent:child-tools:v1" as const;

/** The mutable payload of `pi-dent:child-tools:v1` (specs/agent-tool.md#child-tools-event). */
export interface ChildToolsEventPayload {
  version: 1;
  taskId: string;
  cwd: string;
  tools: ToolDefinition[];
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/**
 * Whether `value` is a definition the child can bind: a string `name` and an `execute` function
 * (specs/agent-tool.md#child-tools-event). The rest of `ToolDefinition` is the listener's.
 */
function isUsableToolDefinition(value: unknown): value is ToolDefinition {
  if (!isPlainObject(value)) return false;
  return typeof value.name === "string" && typeof value.execute === "function";
}

/**
 * The definitions a listener supplied that the child may bind (specs/agent-tool.md#child-tools-event):
 * payload order, each skip reported once, and no name taken from a pi-dent child tool, a pi built-in
 * tool, a tool the child's loaded extensions registered, or an earlier entry.
 */
function suppliedChildTools(
  entries: unknown,
  childToolNames: ReadonlySet<string>,
  registeredToolNames: ReadonlySet<string>,
  report: (message: string) => void,
): ToolDefinition[] {
  if (!isUnknownArray(entries)) {
    report(
      "child-tools listener left a tools value that is not an array: no supplied tool was bound",
    );
    return [];
  }
  const supplied = new Set<string>();
  const accepted: ToolDefinition[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.name !== "string") {
      report(
        "child-tools listener supplied a tool definition without a string name: it was skipped",
      );
      continue;
    }
    const name = entry.name;
    if (!isUsableToolDefinition(entry)) {
      report(
        `child-tools listener supplied tool ${name} without an execute function: it was skipped`,
      );
      continue;
    }
    if (childToolNames.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is a pi-dent child tool: it was skipped`,
      );
      continue;
    }
    if (PI_BUILTIN_TOOL_NAMES.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is a pi built-in tool: it was skipped`,
      );
      continue;
    }
    if (registeredToolNames.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is registered by the child's extension: it was skipped`,
      );
      continue;
    }
    if (supplied.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener was supplied already: it was skipped`,
      );
      continue;
    }
    supplied.add(name);
    accepted.push(entry);
  }
  return accepted;
}

/**
 * The child's active tools: each registered tool of the effective tool cap whose
 * exposure declares it to the model, over an extension's own selection (specs/agent-tool.md#tools).
 */
function capActiveTools(
  cap: readonly string[],
  registered: readonly { name: string; exposure: string }[],
): string[] {
  const declarable = new Set(
    registered
      .filter((tool) => tool.exposure === "direct" || tool.exposure === "model-only")
      .map((tool) => tool.name),
  );
  return cap.filter((name) => declarable.has(name));
}

/** Prefix of a built-in extension path, `builtin:<name>` (pi's source-info module). */
const BUILTIN_PATH_PREFIX = "builtin:";

/** pi-dent's package directory, whose own code a child never loads again (specs/agent-tool.md#tools). */
const PI_DENT_PACKAGE_ROOT = realPath(dirname(dirname(fileURLToPath(import.meta.url))));

/** The subtree under which a dependency source stays eligible for inheritance (specs/agent-tool.md#tools). */
const PI_DENT_DEPENDENCY_ROOT = join(PI_DENT_PACKAGE_ROOT, "node_modules");

/**
 * Whether `path` is pi-dent's own code: its package root or a descendant, except the
 * dependency sources under its `node_modules/` subtree (specs/agent-tool.md#tools). Paths are
 * compared canonically, so a symbolic link to pi-dent's code is excluded too.
 */
function isPiDentOwnCode(path: string): boolean {
  const canonical = realPath(path);
  if (canonical === PI_DENT_PACKAGE_ROOT) return true;
  if (!canonical.startsWith(`${PI_DENT_PACKAGE_ROOT}${sep}`)) return false;
  return (
    canonical !== PI_DENT_DEPENDENCY_ROOT &&
    !canonical.startsWith(`${PI_DENT_DEPENDENCY_ROOT}${sep}`)
  );
}

/**
 * The extension source a tool's path names, or undefined when it names none: a
 * pi built-in tool (`builtin:read`), an inline extension, or a path in pi-dent's
 * own package. A path outside the package is kept even when it does not exist,
 * so the loader reports it rather than the snapshot dropping it silently.
 */
function extensionSourceOf(path: string): string | undefined {
  if (path.startsWith(BUILTIN_PATH_PREFIX)) {
    const name = path.slice(BUILTIN_PATH_PREFIX.length);
    return PI_BUILTIN_TOOL_NAMES.has(name) ? undefined : path;
  }
  if (!isAbsolute(path) || isPiDentOwnCode(path)) return undefined;
  return path;
}

/**
 * Snapshot the parent inventory (specs/agent-tool.md#tools). Files precede built-ins
 * so file extensions can replace replaceable built-ins, as in the SDK loader.
 */
export function inheritedExtensions(host: HostSession): InheritedExtensions {
  const files: string[] = [];
  const builtins: string[] = [];
  const tools: InheritedTool[] = [];
  const seen = new Set<string>();
  for (const tool of host.allTools?.() ?? []) {
    const path = tool.sourceInfo?.path;
    if (typeof path !== "string") continue;
    const source = extensionSourceOf(path);
    if (source === undefined) continue;
    if (!seen.has(source)) {
      seen.add(source);
      if (source.startsWith(BUILTIN_PATH_PREFIX)) builtins.push(source);
      else files.push(source);
    }
    tools.push({ name: tool.name, source });
  }
  return { sources: [...files, ...builtins], tools };
}

/** What the loader made of the sources a dispatch requested (specs/agent-tool.md#tools). */
interface InheritedLoadOutcome {
  /** Requested sources the loader neither loaded nor reported an error for. */
  readonly omitted: readonly string[];
  /** Canonical keys of the requested sources whose tools are unavailable. */
  readonly unavailable: ReadonlySet<string>;
  /** Requested sources that reported an error and did not load. */
  readonly failures: readonly { readonly path: string; readonly error: string }[];
  /** Errors of sources that did load: a conflict between extensions (specs/agent-tool.md#tools). */
  readonly conflicts: readonly { readonly path: string; readonly error: string }[];
  /** Errors no requested source accounts for: pi-dent's own inline extension factories. */
  readonly others: readonly { readonly path: string; readonly error: string }[];
}

/** The SDK can omit sources without errors, including replaced built-ins. Report those too. */
function inheritedLoadOutcome(
  requested: readonly string[],
  loaded: {
    readonly extensions: readonly { readonly path: string; readonly resolvedPath: string }[];
    readonly errors: readonly { readonly path: string; readonly error: string }[];
  },
): InheritedLoadOutcome {
  const loadedKeys = new Set<string>();
  for (const extension of loaded.extensions) {
    loadedKeys.add(realPath(extension.path));
    loadedKeys.add(realPath(extension.resolvedPath));
  }
  const requestedKeys = new Set(requested.map((source) => realPath(source)));
  const failures: { path: string; error: string }[] = [];
  const conflicts: { path: string; error: string }[] = [];
  const others: { path: string; error: string }[] = [];
  const errorKeys = new Set<string>();
  for (const failure of loaded.errors) {
    const key = realPath(failure.path);
    // A source that did load reports a conflict, not a load failure, and does not
    // hide the warning of a source the loader dropped without an error.
    if (loadedKeys.has(key)) conflicts.push(failure);
    else if (requestedKeys.has(key)) {
      failures.push(failure);
      errorKeys.add(key);
    } else others.push(failure);
  }
  const omitted: string[] = [];
  const unavailable = new Set<string>();
  for (const source of requested) {
    const key = realPath(source);
    if (loadedKeys.has(key)) continue;
    unavailable.add(key);
    if (!errorKeys.has(key)) omitted.push(source);
  }
  return { omitted, unavailable, failures, conflicts, others };
}

/**
 * The tool names the inherited sources make available (specs/agent-tool.md#tools): an unavailable source contributes none, so its tools are absent from the
 * effective tool cap while the rest still load.
 */
function availableInheritedTools(
  extensions: InheritedExtensions,
  unavailable: ReadonlySet<string>,
): string[] {
  if (unavailable.size === 0) return extensions.tools.map((tool) => tool.name);
  return extensions.tools
    .filter((tool) => !unavailable.has(realPath(tool.source)))
    .map((tool) => tool.name);
}

/**
 * The tool names the child's own instances of the inherited sources registered while loading
 * (specs/agent-tool.md#child-tools-event): a loaded extension carries its tool map by then, so a
 * name an instance registers only at session start, or never, is absent here.
 */
function childLoadedToolNames(loaded: {
  readonly extensions: readonly { readonly tools: ReadonlyMap<string, unknown> }[];
}): ReadonlySet<string> {
  const names = new Set<string>();
  for (const extension of loaded.extensions) {
    for (const name of extension.tools.keys()) names.add(name);
  }
  return names;
}

/**
 * The built-in extensions whose tools a child can inherit (specs/agent-tool.md#tools). llama.cpp is absent: it registers commands only, so it sources no tool a
 * snapshot could carry.
 */
export function defaultBuiltinExtensions(): InlineExtension[] {
  return [
    { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
    { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
    { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
  ];
}

/**
 * The resource-loader options that drop everything the SDK would read from disk — skills,
 * prompt templates, themes and context files. A child's skill catalog is its plan's
 * (specs/agent-tool.md#skills); the plugin UI proxy session is in-memory
 * (specs/plugin-ui.md#tool-proxy).
 */
export function droppedResourceOverrides() {
  return {
    noSkills: true,
    skillsOverride: () => ({ skills: [], diagnostics: [] }),
    promptsOverride: () => ({ prompts: [], diagnostics: [] }),
    themesOverride: () => ({ themes: [], diagnostics: [] }),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  };
}

/** The longest the child's extension shutdown may take (specs/agent-tool.md#tools). */
export const EXTENSION_SHUTDOWN_TIMEOUT_MS = 1000;

/** How the child's session-shutdown lifecycle ended (specs/agent-tool.md#tools). */
type ExtensionShutdownOutcome = "done" | "timeout" | { readonly error: unknown };

/**
 * Run the child's session-shutdown lifecycle, waiting at most `deadlineMs`
 * (specs/agent-tool.md#tools). A failure after the deadline is reported to
 * stderr, never left unhandled.
 */
export function extensionShutdown(
  session: AgentSession,
  deadlineMs: number,
): Promise<ExtensionShutdownOutcome> {
  return new Promise((complete) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      complete("timeout");
    }, deadlineMs);
    const finish = (outcome: ExtensionShutdownOutcome): void => {
      if (settled) {
        // The deadline already reported; a late failure still reaches stderr.
        if (outcome !== "done" && outcome !== "timeout") {
          process.stderr.write(
            `pi-dent: extension shutdown failed after the deadline: ${errorMessage(outcome.error)}\n`,
          );
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      complete(outcome);
    };
    try {
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).then(
        () => finish("done"),
        (error: unknown) => finish({ error }),
      );
    } catch (error) {
      finish({ error });
    }
  });
}

/** The read-only tools a Fleet `query` child may bind (specs/fleet-tool.md#query). */
const QUERY_READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * The Fleet `query` child's tool cap: exactly the read-only tools present in
 * the target session's tool cap (specs/fleet-tool.md#query).
 */
export function queryToolCap(targetTools: readonly string[]): string[] {
  return QUERY_READ_ONLY_TOOLS.filter((name) => targetTools.includes(name));
}

/**
 * The context occupancy a just-ended child assistant message leaves (specs/task.md#task-tree-widget): unknown, `used` 0,
 * for an aborted or failed message or one without a positive token total; the child model's capacity beside it.
 */
export function contextOccupancy(
  message: AssistantMessage,
  capacity: number | undefined,
): ContextOccupancy {
  const failed = message.stopReason === "aborted" || message.stopReason === "error";
  const usage = message.usage;
  const total = usage?.totalTokens ?? 0;
  // A provider may report 0 or a negative total; the token counts are then the sum pi's own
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

/** The default prompt of a dynamic dispatch with no other agent source (specs/agent-tool.md#dispatch-plan). */
export const DEFAULT_AGENT_PROMPT =
  "You are a general-purpose agent dispatched by another agent to carry out the task in the user message. Work autonomously with your tools, stay within the task's scope, and end with a complete report of what you did and found.";

/** The `customType` of the agent record entry (specs/agent-tool.md#resume). */
const AGENT_RECORD_TYPE = "pi-dent-agent";

/** An agent record: a catalog key, a prompt text, or neither for the default prompt. */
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

/** Persisted session facts read from a retained session file. */
interface PersistedSession {
  cwd?: string;
  /** Whether the line the host reads as the header was met (specs/agent-tool.md#resume). */
  headerRead?: boolean;
  model?: { provider: string; id: string };
  thinking?: ThinkingLevel;
  agent?: AgentRecord;
}

/**
 * The persisted facts of a session file (specs/agent-tool.md#resume), read once, line by line in
 * bounded chunks, as the host's own loader does. A read error throws: it is the caller's to
 * report, never a file without records. Synchronous, so `dispatch` reaches the arming of its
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

/** One session file line into the persisted facts; a line that is no JSON object is skipped. */
function applyPersistedLine(result: PersistedSession, line: string): void {
  if (line.trim() === "") return;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
    // ast-grep-ignore: no-catch-return-silently -- specs/agent-tool.md#resume: a line that is no JSON object is skipped, and no failure is reported for it
  } catch {
    return;
  }
  // The header is the first truthy JSON value, as the host's header scan takes it.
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

/** Decimal-digit environment count no smaller than `min`; any other value reports one diagnostic and falls back. */
function parseEnvCount(name: string, fallback: number, diagnostics: Diagnostic[], min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !isNonNegativeInteger(value) || value < min) {
    diagnostics.push({
      level: "warning",
      message: `pi-dent: ${name} must be ${min > 0 ? "a positive" : "a non-negative"} integer; using ${fallback}`,
    });
    return fallback;
  }
  return value;
}

/**
 * Append the `<available_skills>` injection to a system prompt after a blank
 * line (specs/skill-tool.md#binding); the prompt is returned unchanged for an
 * empty skill catalog.
 */
export function appendSkillCatalog(prompt: string, skills: readonly SkillEntry[]): string {
  if (skills.length === 0) return prompt;
  const lines = skills
    .map((skill) => `${skill.name} — ${skill.description.replace(/(?:\r\n|[\r\n])+/g, " ")}`)
    .join("\n");
  return `${prompt}\n\n<available_skills>\n${lines}\n</available_skills>`;
}

const SESSION_NOTE_LINES: readonly (readonly [tools: readonly string[], line: string])[] = [
  [["read"], "Read a file with `read` before editing it, not through `Bash`."],
  [["edit"], "Change files with `edit`; use `write` only for new files and full rewrites."],
  [["Script"], "Run JavaScript or TypeScript with `Script`, never through `Bash`."],
  [
    ["Bash"],
    "Run a long-running command with `Bash` and `background: true`, never with `&` or `nohup`.",
  ],
  [
    ["Bash"],
    "Before every `Bash` call, check the command: if it ends in `| tail`, `| head`, `| grep` or `> file`, delete that ending. `Bash` already returns only the last 50 lines and saves the full output to a file the result names.",
  ],
  [["Skill"], "Load a `Skill` when the task matches one in `<available_skills>`."],
  [
    // A child that can dispatch an agent needs the transcript it can look back into.
    ["Search", "Agent"],
    "Everything an agent you dispatched ran, printed, or said is in its transcript, not only its final message: `Search` `find` with `session` set to its task ID, or to its session file path for a resumed agent, then `get` the hit by its address. A bare `find` searches this session; use it before redoing work and after a summary replaced earlier turns. Never read session files through `Bash`.",
  ],
  [
    ["Task"],
    "A background task that a tool other than `Agent`, `Script` or `Bash` started can still be running when your session ends; its completion then goes to your caller. When you need its result, call `Task` `wait` with its task ID before your final message.",
  ],
  [
    [],
    "Your final message (after every background task your session waits for has settled) is the result returned to the caller: make it complete, and claim only what you verified.",
  ],
];

/** The session notes of a dynamic dispatch (specs/agent-tool.md#child-session). */
export function sessionNotes(dir: string, tools: readonly string[]): string {
  const lines = [
    `\`PI_DENT_SESSION_DIR\` (${dir}) is this session's own directory, set in your tools' environment. Write temporary files there, never in the project tree.`,
    ...SESSION_NOTE_LINES.filter(([required]) =>
      required.every((tool) => tools.includes(tool)),
    ).map(([, line]) => line),
  ];
  return `Session notes:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

/**
 * Build child session system prompt per specs/agent-tool.md#child-session, specs/plugin.md#plugin-context, specs/model-guidance.md#session-rules, and specs/session-tool.md#prompt-mode:
 * prompt, skill catalog, plugin context, session rules, child guidance, session mode line.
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
 * The child guidance of one dispatch (specs/model-guidance.md#session-rules): only for a
 * child whose tool cap includes `Agent`, after the cached query on the main
 * session's billing service where specs/billing.md#cached-query requires one.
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

/** Read the boot snapshot: configuration, agent, skill, and plugin catalogs. */
export function readBootSnapshot(cwd = process.cwd()): BootSnapshot {
  const config = readConfig(cwd);
  const diagnostics = [...config.diagnostics];
  for (const message of [
    ...modelClassDiagnostics(config),
    ...parseTaskBrowser(config).diagnostics,
    ...parseScript(config).diagnostics,
    ...parsedModelGuidance(config).diagnostics,
  ]) {
    diagnostics.push({ level: "warning", message });
  }
  const agents = discoverAgents(cwd, diagnostics);
  const skills = discoverSkills(cwd, diagnostics);
  const pluginCatalog = discoverPlugins(config, diagnostics);
  // Plugin entries join after pi-dent's own (specs/plugin.md#catalog-composition); the `agents`
  // override applies over the composed catalog, so `namespace:name` keys are
  // overridable (specs/agent.md#agents-override).
  composePluginCatalogs(agents, skills, pluginCatalog.plugins, diagnostics);
  applyAgentsOverride(config, agents, diagnostics);
  return {
    cwd,
    config,
    agents,
    agentIndex: new Map(agents.map((agent) => [agent.name, agent])),
    skills,
    skillIndex: new Map(skills.map((skill) => [skill.name, skill])),
    plugins: pluginCatalog.plugins,
    pluginIndex: pluginCatalog.byNamespace,
    diagnostics,
    maxRecoveryRetries: parseEnvCount("PI_DENT_AGENT_RECOVERY_MAX_RETRIES", 2, diagnostics),
    sessionTtlDays: parseEnvCount("PI_DENT_SESSION_TTL_DAYS", 30, diagnostics, 1),
  };
}

/**
 * Whether any of `dir`, every entry inside it at any depth, or `extra` paths has a
 * modification time of `cutoff` or later. Stops at the first one; symlinks are not
 * followed; an entry or listing that cannot be read counts as recent, so the
 * directory is left whole (specs/agent-tool.md#retention-sweep).
 */
function isActiveSince(dir: string, cutoff: number, extra: readonly string[] = []): boolean {
  const recent = (path: string): boolean => {
    try {
      return lstatSync(path).mtimeMs >= cutoff;
    } catch (error) {
      // Absent is old; an unreadable time leaves the directory whole, unreported
      // (specs/agent-tool.md#retention-sweep).
      return errorCode(error) !== "ENOENT";
    }
  };
  const visit = (path: string): boolean => {
    if (recent(path)) return true;
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch (error) {
      // A directory removed meanwhile has no newer entry; an unreadable listing leaves the
      // directory whole, unreported (specs/agent-tool.md#retention-sweep).
      return errorCode(error) !== "ENOENT";
    }
    return entries.some((entry) => {
      const child = join(path, entry.name);
      return entry.isDirectory() ? visit(child) : recent(child);
    });
  };
  if (visit(dir)) return true;
  return extra.some(recent);
}

/**
 * The retention sweep (specs/agent-tool.md#retention-sweep): at boot-window start only,
 * delete each top-level agent directory (`<stem>.agents` in a session-store
 * project directory, or a directory under `<tmpdir>/pi-dent-sessions/`) whose
 * last activity is older than `PI_DENT_SESSION_TTL_DAYS` days, whole, unless it is
 * or contains the agent directory of a live session (`liveDirs`; undefined —
 * the store was unreadable — deletes no agent directory). Output files have no
 * sweep of their own: they are deleted only with their agent directory. Nothing
 * else is deleted.
 */
export function retentionSweep(ttlDays: number, liveDirs: readonly string[] | undefined): void {
  const cutoff = Date.now() - ttlDays * 86_400_000;
  const live = (liveDirs ?? []).map((dir) => resolve(dir));
  const pruneIfOld = (path: string, sessionFile?: string) => {
    if (liveDirs === undefined) return;
    const top = resolve(path);
    if (live.some((dir) => dir === top || dir.startsWith(top + sep))) return;
    try {
      if (!isActiveSince(path, cutoff, sessionFile ? [sessionFile] : [])) {
        rmSync(path, { recursive: true, force: true });
      }
      // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep
    } catch {
      // An agent directory the sweep cannot delete is left in place; no failure is reported
      // (specs/agent-tool.md#retention-sweep).
    }
  };
  const sweepAgentsDirs = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
      // ast-grep-ignore: no-catch-return-silently -- specs/agent-tool.md#retention-sweep: an unreadable directory is left
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.endsWith(".agents")) {
        const stem = entry.name.slice(0, -".agents".length);
        pruneIfOld(join(dir, entry.name), join(dir, `${stem}.jsonl`));
      }
    }
  };
  try {
    for (const entry of readdirSync(join(tmpdir(), "pi-dent-sessions"), { withFileTypes: true })) {
      if (entry.isDirectory()) pruneIfOld(join(tmpdir(), "pi-dent-sessions", entry.name));
    }
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: no fallback root to sweep
  } catch {
    // No fallback root.
  }
  try {
    const sessionsRoot = join(getAgentDir(), "sessions");
    for (const project of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (project.isDirectory()) sweepAgentsDirs(join(sessionsRoot, project.name));
    }
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: no sessions root to sweep
  } catch {
    // No sessions root.
  }
}

/** A session's agent directory: `<sessionDir>/<sessionStem>.agents/`, else under `<tmpdir>/pi-dent-sessions/`. */
export function agentsDirFor(sessionFile: string | undefined, sessionId: string): string {
  if (sessionFile) {
    const stem = basename(sessionFile).replace(/\.jsonl$/, "");
    return join(dirname(sessionFile), `${stem}.agents`);
  }
  return join(tmpdir(), "pi-dent-sessions", sessionId);
}

/**
 * The agent directory of the session a host adapter speaks for (specs/agent-tool.md#child-session): the value `openMainSessionDir` creates and exposes, computed
 * from the host rather than read from the environment, so a child session's
 * tools never resolve the main session's directory.
 */
export function agentDirForHost(host: HostSession): string {
  return agentsDirFor(host.sessionFile(), host.sessionId());
}

/**
 * Create the main session's agent directory and expose it as `PI_DENT_SESSION_DIR`
 * in the process environment (specs/agent-tool.md#child-session). A failure leaves the
 * variable unset.
 */
export function openMainSessionDir(sessionFile: string | undefined, sessionId: string): void {
  const dir = agentsDirFor(sessionFile, sessionId);
  try {
    mkdirSync(dir, { recursive: true });
    process.env.PI_DENT_SESSION_DIR = dir;
  } catch {
    delete process.env.PI_DENT_SESSION_DIR;
  }
}

/**
 * Refresh the directory's modification time (the end of the session, specs/agent-tool.md#retention-sweep) and unset `PI_DENT_SESSION_DIR`; never removes the directory.
 */
export function closeMainSessionDir(sessionFile: string | undefined, sessionId: string): void {
  const dir = agentsDirFor(sessionFile, sessionId);
  if (process.env.PI_DENT_SESSION_DIR === dir) delete process.env.PI_DENT_SESSION_DIR;
  try {
    const now = new Date();
    utimesSync(dir, now, now);
    // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#retention-sweep: a failure to set the time is not reported
  } catch {
    // Absent or unwritable.
  }
}

/** Host adapter over the main session's extension context. */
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
      // Each settings file that cannot be read contributes nothing and is named
      // in one warning (specs/agent-tool.md#compaction).
      for (const error of errors) ctx.ui.notify(error, "warning");
      return compaction;
    },
    // Completion notification: into the conversation, followUp (specs/task-registry.md#cohorts).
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

/** Send one completion notification into a child session; `token` identifies it in `details`. */
function sendNotification(session: AgentSession, token: number, message: string): Promise<void> {
  return session.sendCustomMessage(
    { customType: "pi-dent-tasks", content: message, display: true, details: { token } },
    { deliverAs: "followUp", triggerTurn: true },
  );
}

/** The token a notification carries in its `details`, or -1. */
function notificationToken(details: unknown): number {
  if (typeof details !== "object" || details === null || !("token" in details)) return -1;
  return typeof details.token === "number" ? details.token : -1;
}

/** Host adapter over a child AgentSession (nested dispatch authority). */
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
    // The session's own model, a virtual selection's routed model included, without building the
    // whole-session token estimate `getContextUsage` costs (specs/task.md#task-tree-widget).
    contextWindow: () => {
      const current = session();
      const window = (current?.routedModel?.model ?? current?.model)?.contextWindow;
      // The host reports no window when it has none or one that is not positive.
      return window !== undefined && window > 0 ? window : undefined;
    },
    compaction: () => {
      // The compaction the child session actually runs with, which a nested dispatch
      // inherits (specs/agent-tool.md#compaction); reading it back cannot fail.
      const current = session();
      return current ? current.settingsManager.getSettings().compaction : undefined;
    },
    // Completion notification: into the child conversation, followUp (specs/task-registry.md#cohorts).
    notify: (message) => {
      const current = session();
      // Rows are consumed only once the host accepted the message, so a missing child
      // session fails the send and leaves the rows unconsumed (specs/agent-tool.md#foreground-contract).
      if (!current) throw new Error("no live child session for the completion notification");
      const token = nextToken++;
      hooks?.sent(token, message);
      void sendNotification(current, token, message).catch(() => {
        // The child session may be gone; settlement stands.
        hooks?.failed(token);
      });
    },
    // A warning into the child conversation: displayed, with no triggered turn and no
    // completion bookkeeping (specs/agent-tool.md#tools).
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

/** The compaction defaults of specs/agent-tool.md#compaction (pi's own defaults). */
const COMPACTION_DEFAULTS: Required<CompactionSettings> = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

/**
 * The child's compaction settings (specs/agent-tool.md#compaction): the dispatching
 * session's, each field it leaves out taking the default. The child's own
 * working directory contributes none of them.
 */
function childCompaction(inherited: CompactionSettings | undefined): Required<CompactionSettings> {
  return {
    enabled: inherited?.enabled ?? COMPACTION_DEFAULTS.enabled,
    reserveTokens: inherited?.reserveTokens ?? COMPACTION_DEFAULTS.reserveTokens,
    keepRecentTokens: inherited?.keepRecentTokens ?? COMPACTION_DEFAULTS.keepRecentTokens,
  };
}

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

/** A Fleet-delivered message waiting for the child session to accept it (specs/fleet-tool.md#delivery-modes). */
interface TurnAcceptance {
  resolve: () => void;
  reject: (error: unknown) => void;
}

export interface AttemptOutcome {
  status: SettleStatus;
  stopReason: StopReason;
  failureCode?: FailureCode | undefined;
  failurePhase?: FailurePhase | undefined;
  errorMessage?: string | undefined;
  finalText?: string | undefined;
  retry?: "ask-why" | "auto-resume" | undefined;
}

export function classifyAttempt(
  candidate: TerminalCandidate | null,
  committedError: string | undefined,
  hasSessionFile: boolean,
  abortedDuringRun: boolean,
  promptError: string | undefined,
  timedOut = false,
  timedOutWhy = "",
): AttemptOutcome {
  if (abortedDuringRun && !timedOut) {
    return cancelledOutcome;
  }
  if (timedOut) {
    return {
      status: "failed",
      stopReason: "timeout",
      failureCode: "timeout",
      failurePhase: "execution",
      errorMessage: timedOutWhy || "liveness deadline expired",
    };
  }
  const finalText = candidate?.text ?? "";
  if (isRefusal(finalText) && hasSessionFile) {
    return {
      status: "failed",
      stopReason: "error",
      failureCode: "execution-error",
      failurePhase: "execution",
      // specs/agent-tool.md#recovery item 3: the refusal text is the error text, even when the
      // candidate also carries an error message.
      errorMessage: finalText,
      finalText,
      retry: "ask-why",
    };
  }
  // specs/agent-tool.md#recovery: the prompt's error message precedes the committed error; a
  // transient message classifies `auto-resume`, any other error is not recovered.
  const attemptFailure = (message: string): AttemptOutcome => ({
    status: "failed",
    stopReason: "error",
    failureCode: "execution-error",
    failurePhase: "execution",
    errorMessage: message,
    finalText,
    retry: isTransient(message) ? "auto-resume" : undefined,
  });
  if (promptError !== undefined) return attemptFailure(promptError);
  if (committedError !== undefined) return attemptFailure(committedError);
  if (candidate) {
    const stopReason = mapStopReason(candidate.stopReason);
    if (stopReason === "stop") {
      return { status: "completed", stopReason: "stop", finalText };
    }
    if (stopReason === "aborted") {
      return { ...cancelledOutcome, finalText };
    }
    return {
      status: "failed",
      stopReason: "error",
      failureCode: "execution-error",
      failurePhase: "execution",
      finalText,
    };
  }
  return {
    status: "failed",
    stopReason: "error",
    failureCode: "invalid-turn",
    failurePhase: "execution",
    errorMessage: "the run closed with no committed error and no terminal candidate",
  };
}

const cancelledOutcome: AttemptOutcome = {
  status: "cancelled",
  stopReason: "aborted",
  failureCode: "aborted",
  failurePhase: "execution",
};

function mapStopReason(raw: string | undefined): StopReason {
  if (raw === "stop") return "stop";
  if (raw === "aborted") return "aborted";
  return "error";
}

function isTransient(message: string): boolean {
  if (NON_TRANSIENT_PATTERN.test(message)) return false;
  return TRANSIENT_PATTERN.test(message);
}

/**
 * The task row label of specs/agent-tool.md#invocation-lifecycle: `<agent> — <summary>` for a named agent, or
 * `<summary>` alone for a dynamic dispatch, the summary being the definition's `description` when
 * the catalog has the agent and it carries one, else the first line of `task` when that line is
 * not empty, else the literal `task`.
 */
function rowLabel(agent: string, definition: AgentDefinition | undefined, task: string): string {
  const firstTaskLine = task.split("\n", 1)[0] ?? "";
  const summary = definition?.description ?? (firstTaskLine === "" ? "task" : firstTaskLine);
  return agent === "dynamic" ? summary : `${agent} — ${summary}`;
}

const TASK_ID = /^[0-9a-f]{8}$/;
const STEM_TASK_ID = /-([0-9a-f]{8})$/;
/** The most resumable tasks the unresolved-`resume` text lists (specs/agent-tool.md#resume). */
const RESUMABLE_LIST_CAP = 5;
/** The longest task summary in that list, in UTF-16 code units, before `…`. */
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
 * The row a non-absolute `resume` names (specs/agent-tool.md#resume): a task ID, or a session
 * file stem `<safeAgent>-<taskId>` equal to that row's session file stem.
 */
function resolveResumeRow(registry: TaskRegistry, value: string): ResumableRow | undefined {
  if (TASK_ID.test(value)) return agentRowWithSession(registry, value);
  const taskId = STEM_TASK_ID.exec(value)?.[1];
  if (taskId === undefined) return undefined;
  const row = agentRowWithSession(registry, taskId);
  return row !== undefined && basename(row.sessionPath, ".jsonl") === value ? row : undefined;
}

/** The unresolved-`resume` rejection text with the resumable-task list (specs/agent-tool.md#resume). */
function unresolvedResumeText(registry: TaskRegistry, value: string): string {
  const head = `resume must be an absolute path to an Agent session file or the task ID of an agent task of this session; received ${JSON.stringify(value)}.`;
  // Newest first: latest startedAt, then the later-registered row.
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

/**
 * What the extension instance supplies the engine beyond its boot snapshot (index.ts): the
 * dependencies its child sessions and its task registry need.
 */
export interface EngineDeps {
  /**
   * The Bash settings dependency the child sessions call through (specs/bash-tool.md#execution-model): the
   * boot window's reporter and warned set, so a settings file that cannot be read is reported
   * once per boot window per file whichever session calls `Bash` first.
   */
  bashSettings: (cwd: string, projectTrusted: boolean) => BashSettings;
  /**
   * Whether the session's project is trusted (specs/agent-tool.md#child-session): the settings of
   * an untrusted project are not read. A child engine is given its plan's. Untrusted when absent.
   */
  projectTrusted?: (() => boolean) | undefined;
  /**
   * The boot window's settings files already reported (specs/agent-tool.md#child-session), shared
   * with child and query engines. The engine's own when absent.
   */
  settingsWarned?: Set<string> | undefined;
  /**
   * Reports a task notification the host did not deliver (specs/task-registry.md#cohorts) and the
   * results a registry end leaves untaken (specs/task-registry.md#registry-end) through the boot
   * window's UI. A child engine is given the dispatching session's warning channel instead,
   * prefixed `pi-dent: `, as its own `reportNotification`, except a `Fleet` query dispatch's child
   * engine, whose registry reports nothing.
   */
  reportNotification?: ((message: string) => void) | undefined;
  /** Boot-window warnings, shared with child engines, whose Fleet warnings report through it (specs/agent-tool.md#tools). */
  reportWarning?: ((message: string) => void) | undefined;
  /**
   * The main session's usage tally (specs/agent-tool.md#usage), shared with every child and
   * query engine so each assistant message is counted once. A new tally when absent.
   */
  usageTally?: UsageTally | undefined;
  /**
   * Where the session's task rows go in the task ledger (specs/task-ledger.md#parent-row and specs/task-ledger.md#write-rules),
   * shared in spirit with every child and query engine; no ledger row is written without it.
   */
  ledger?: LedgerScope | undefined;
  /**
   * The child's extension-shutdown deadline in milliseconds (specs/agent-tool.md#tools); a test shortens it so reaching the limit costs no wall time.
   */
  extensionShutdownTimeoutMs?: number | undefined;
  /**
   * The extension instance's live plugin catalog (specs/plugin.md#live-catalog), shared with
   * every child and query engine so a child's `Script` and `Plugin` resolve what the instance did.
   * The engine's own when absent.
   */
  liveCatalog?: LivePluginCatalog | undefined;
  /**
   * The built-in extension descriptors a child loads for the `builtin:<name>` sources of
   * its inherited extensions (specs/agent-tool.md#tools). Defaults to the SDK's
   * tool-sourcing built-ins; a test supplies its own.
   */
  builtinExtensions?: readonly InlineExtension[] | undefined;
  /**
   * The extension instance's extension task API (specs/extension-task-api.md#buses), shared with
   * every child and query engine: it answers on the event bus of each child session.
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
   * The Bash settings dependency of the session's children (specs/bash-tool.md#execution-model): the
   * extension instance's reader, so one warning per boot window per file appears whichever
   * session calls `Bash` first.
   */
  private readonly bashSettings: (cwd: string, projectTrusted: boolean) => BashSettings;
  /** The session's project trust, read when settings are (specs/agent-tool.md#child-session). */
  private readonly projectTrusted: () => boolean;
  /** The boot window's settings files already reported (specs/agent-tool.md#child-session). */
  private readonly warned: Set<string>;
  private current: TaskRegistry;

  /** The main session's billing service, shared by every child engine (specs/billing.md#queries). */
  readonly billing?: BillingService | undefined;

  /** The main session's usage tally, shared by every child engine (specs/agent-tool.md#usage). */
  readonly usageTally: UsageTally;

  /** The extension instance's live plugin catalog, shared by every child engine (specs/plugin.md#live-catalog). */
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
    // Without one from the extension instance, the engine's own catalog reports its reads through
    // the boot window's warnings (specs/plugin.md#live-catalog).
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
   * Answer the extension task API on the bus of every child session this engine creates from now
   * on (specs/extension-task-api.md#buses): for the main session's engine, whose extension instance
   * wires the API after creating it.
   */
  serveChildBuses(tasks: ChildBuses): void {
    this.deps.extensionTasks = tasks;
  }

  /** A live registry whose rows the task ledger records (specs/task-ledger.md#write-rules). */
  private newRegistry(): TaskRegistry {
    const scope = this.deps.ledger;
    return new TaskRegistry(
      this.hostProvider,
      undefined,
      this.deps.reportNotification,
      scope === undefined ? undefined : new LedgerTap(scope),
      // A row's tags come from its parent row, whether or not the ledger is usable
      // (specs/task-registry.md#tags).
      scope === undefined
        ? undefined
        : { parentRow: (toolCallId) => parentRowOf(scope, toolCallId) },
    );
  }

  /** Replace the registry with a new, empty, live one (specs/task-registry.md#registry-end). */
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
   * Run a Fleet `query` in an isolated child session owned by this session,
   * with local completion notification suppressed and isolated from the
   * session's public Task list (specs/fleet-tool.md#query). `ledger` is the target session's
   * ledger scope, this engine's own by default: a child session's query is run by the engine that
   * dispatched it, with the child's scope (specs/task-ledger.md#parent-row, rule 2) and the child's
   * project trust as `projectTrusted` (specs/agent-tool.md#child-session).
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
      // A query's registry sends no notification (specs/task-registry.md#cohorts); its Bash reads the
      // boot window's settings.
      {
        bashSettings: this.bashSettings,
        projectTrusted,
        settingsWarned: this.warned,
        reportWarning: this.deps.reportWarning,
        builtinExtensions: this.deps.builtinExtensions,
        extensionTasks: this.deps.extensionTasks,
        liveCatalog: this.liveCatalog,
        // A query counts in the main session's tally, like the dispatch it is (specs/agent-tool.md#usage).
        usageTally: this.usageTally,
        // Its row is the target session's, under its ledger session ID (specs/task-ledger.md#ledger-row).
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

  /** One Agent invocation. */
  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: Agent invocation
  async dispatch(call: DispatchCall): Promise<ToolResult> {
    const { host } = call;
    // Reassignable so a `resume` task ID can be replaced by its session path (specs/agent-tool.md#resume).
    let params = call.params;
    // The registry registered into, kept even if the session's registry is replaced.
    const registry = this.registry;
    // Reassigned when a `resume` with neither agent nor prompt takes its recorded agent key.
    let agentIdentity = params.agent ?? "dynamic";
    const definition = params.agent ? this.boot.agentIndex.get(params.agent) : undefined;
    // One row per invocation, registered before execution begins (specs/agent-tool.md#invocation-lifecycle);
    // registration into a registry that is not live fails the invocation
    // (specs/task-registry.md#ownership).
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
      // Pre-start rejection rows suppress the completion notification.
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

    // specs/task-ledger.md#write-rules: the row a `resume` continues, by task ID or by path.
    let ledgerResume: LedgerResume | undefined;
    // A `resume` task ID resolves to the session file of that agent row; every
    // settled `agent` row naming that file, the resolved one included, is
    // consumed, so the two forms consume alike (specs/agent-tool.md#resume). Rows are consumed
    // only once the dispatch passes its pre-start checks, so a rejection
    // consumes none.
    const consumeResumed: AgentTaskRow[] = [];
    let resumeSource: string | undefined;
    if (typeof params.resume === "string" && !isAbsolute(params.resume)) {
      // A task ID or a session file stem (specs/agent-tool.md#resume); nothing else resolves.
      const resumed = resolveResumeRow(registry, params.resume);
      if (resumed === undefined) return rejection(unresolvedResumeText(registry, params.resume));
      resumeSource = resumed.sessionPath;
      ledgerResume = { by: "task", row: resumed.ledger?.ref };
      // The resolved row is consumed even when it already is: a consumed row's
      // record outlives the completion notification and is deleted here.
      if (resumed.status !== "running") consumeResumed.push(resumed);
      // A running row is left unchanged, so the in-flight check still applies.
      params = { ...params, resume: resumeSource };
    } else if (typeof params.resume === "string") {
      resumeSource = params.resume;
      ledgerResume = { by: "path" };
    }
    // Validation, plan and credential check repeat after a credential wait on a `resume`: another
    // continuation may have claimed or appended to the source meanwhile, so the in-flight check
    // and the persisted facts are taken again (specs/agent-tool.md#resume). A pass whose plan names
    // the model already checked does not wait again, and ends the loop.
    const callParams = params;
    let plan: DispatchPlan;
    let snapshot: ExecutionSnapshot | undefined;
    let checkedModel: string | undefined;
    for (;;) {
      params = callParams;
      agentIdentity = params.agent ?? "dynamic";
      const validation = this.validateParams(params, host);
      if ("inherited" in validation && validation.inherited !== undefined) {
        // A `resume` with neither agent nor prompt continues as its recorded agent source
        // (specs/agent-tool.md#dispatch-plan); the default prompt needs no rewrite.
        const inherited = validation.inherited;
        if ("agent" in inherited) {
          agentIdentity = inherited.agent;
          params = { ...params, agent: inherited.agent };
        } else if ("prompt" in inherited) {
          params = { ...params, prompt: inherited.prompt };
        }
      }
      if ("error" in validation) return rejection(validation.error);

      // A dispatch with no live main session has no tool cap and fails the
      // plan the same way as a tool cap without Agent (specs/agent-tool.md#tools).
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
        // Unexpected engine bugs still reject the launch, as invalid-plan.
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
          // The extension sources the child loads are frozen with the snapshot, before
          // any asynchronous dispatch starts (specs/agent-tool.md#tools). A Fleet query child loads none
          // and does not read the inventory (specs/agent-tool.md#tools, specs/fleet-tool.md#query).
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

    // The child's agent directory (specs/agent-tool.md#invocation-lifecycle and specs/agent-tool.md#child-session) is a pre-start step,
    // the dispatch's only creation of it: it is created here, before any row is
    // consumed and before a background call reports startup, so a failure rejects
    // the dispatch as pre-start.
    const childSessionPath =
      plan.sessionPolicy.kind === "persistent"
        ? join(snapshot.agentsDir, `${safeName(plan.agent)}-${row.taskId}.jsonl`)
        : plan.sessionPolicy.resume;
    try {
      mkdirSync(agentsDirFor(childSessionPath, row.taskId), { recursive: true });
    } catch (error) {
      return rejection(`agent directory failed: ${errorMessage(error)}`, "invalid-plan");
    }

    // Gathered only now, after any credential wait, so a row settled meanwhile is consumed too. Real
    // paths are compared, so a symbolic link or a `..` segment does not hide the row a
    // continuation by another name would leave behind.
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
    // Consuming a settled resumed row deletes its record; a rejected resume keeps it.
    for (const resumed of consumeResumed) registry.consume(resumed);

    // Every pre-start check passed, so this dispatch counts in the usage tally
    // (specs/agent-tool.md#usage); a recovery attempt of it does not count again.
    this.usageTally.countTask();
    // The pre-start checks passed (specs/task-ledger.md#ledger-row). A path resume matches the path
    // the row's session_path takes, set only once the child session opens it.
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
      // The child session file path is known before the child opens it, so it
      // matches what runDispatch opens (specs/agent-tool.md#background-contract).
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
   * Parameter validation (specs/agent-tool.md#parameter-schema),
   * ending with the `cwd` check of specs/task.md#cwd-parameter. The
   * resolved `cwd` is returned so the plan carries it without resolving twice.
   * The check needs a live session to resolve a relative path; a dispatch with
   * no live session is rejected before its plan is resolved.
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
    // The source's persisted facts, read once per dispatch for this check and the plan; a read
    // failure is a rejection, never a file without records (specs/agent-tool.md#parameter-schema).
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
   * Whether an unknown `agent` value is model-like (specs/agent-tool.md#parameter-schema): a
   * concrete model string, or a class reference naming a `modelClasses` key.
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
      // A value that is not an absolute path was resolved or rejected before validation.
      // One `stat` decides both checks: a path that cannot be examined is the
      // not-found rejection, so no failure escapes a dispatch that already
      // registered its row (specs/agent-tool.md#invocation-lifecycle).
      const source = statOrUndefined(params.resume);
      if (source === undefined) {
        return `resume source not found: ${params.resume}. The retention sweep may have deleted it (PI_DENT_SESSION_TTL_DAYS=${this.boot.sessionTtlDays}).`;
      }
      if (!source.isFile()) {
        return `resume source is not a regular file: ${params.resume}`;
      }
      // Real paths are compared at check time: a held file may not have existed when claimed.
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
    /** The `resume` source's facts, read once by validation. */
    persisted: PersistedSession | undefined,
  ): DispatchPlan {
    // Tool authority: the main session's live active tool set.
    if (!host.activeTools().includes("Agent")) {
      throw planError(
        "missing-tool-authority",
        "the main session's tool cap does not include Agent; dispatch is not authorized",
      );
    }

    // A restricted plan tool cap (Fleet `query` child) narrows only the tools
    // the child binds; the authority check above still comes from the host cap
    // (specs/fleet-tool.md#query). A restricted child carries no skills.
    const tools = planToolCap ?? host.activeTools();

    const definition = params.agent ? this.boot.agentIndex.get(params.agent) : undefined;
    // Agent source (specs/agent-tool.md#dispatch-plan); a recorded one was folded into params.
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
    // One canonical directory, frozen here: trust is decided for the one it runs in (specs/agent-tool.md#child-session).
    const cwd = childCwd(resolvedCwd ?? persisted?.cwd ?? host.cwd());

    // Model precedence: call > agent model (static only) > persisted (resume source) > main session.
    // The inventory is the registered model list (possibly empty); exact matching always applies.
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
      // A call model that fails to resolve fails the plan; it never falls through.
      selected = { ...selectedFrom(params.model), source: "call" };
    }
    if (!selected && definition?.model !== undefined) {
      selected = { ...selectedFrom(definition.model), source: "agent" };
    }
    if (!selected && sessionPolicy.kind === "resume" && persisted?.model) {
      // specs/agent-tool.md#model-thinking: a level taken from the persisted thinking is not checked,
      // so the persisted tier resolves from the bare persisted model below;
      // the persisted level is applied by the thinking-precedence branch.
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

    // Thinking precedence: selected tier > persisted (same model) > main (same model) > absent.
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
    // The canonical model label carries the final thinking level (specs/agent-tool.md#foreground-contract serialization).
    const finalDescriptor: Descriptor = {
      provider: selected.descriptor.provider,
      id: selected.descriptor.id,
      thinking,
    };

    // The inherited tier is the dispatching session's own model and is never unguided (specs/model-guidance.md#dispatch-restriction).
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

    // A continuation runs, records and reports one level: the run level, resolved here with the
    // child's settings, read with the child's trust and their failures reported
    // (specs/agent-tool.md#model-thinking, specs/agent-tool.md#child-session). A fresh dispatch leaves it to the host.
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
      // Skills follow the tool cap: no `Skill` in the cap, no skills (specs/agent-tool.md#skills).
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

  /** Settle a row after an engine-level failure outside the attempt loop. */
  private settleExecutionFailure(
    registry: TaskRegistry,
    row: AgentTaskRow,
    plan: DispatchPlan,
    message: string,
    agentsDir?: string,
  ): ToolResult {
    // The row object is held by the dispatch, so adoption into another registry
    // cannot hide it from settlement (specs/task-registry.md#registry-end).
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

  /** One dispatch, from child session creation to settlement. */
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
       * The dispatch is a Fleet `query` child: its attempt never waits for running rows
       * and it registers no child session record (specs/agent-tool.md#child-session).
       */
      fleetQuery?: boolean | undefined;
    } = {},
  ): Promise<ToolResult> {
    const agentsDir = snapshot.agentsDir;
    const resumeKey = plan.sessionPolicy.kind === "resume" ? plan.sessionPolicy.resume : undefined;
    const claimedSessions: string[] = [];
    // A running dispatch holds its session file, so a concurrent resume is rejected (specs/agent-tool.md#resume).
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
    /** Whether the store holds this child's record: only then may its turns be recorded. */
    let childRegistered = false;
    // The dispatching session's warning channel: its UI where it has one, a displayed
    // message where it is a child, and never a triggered model turn (specs/agent-tool.md#tools).
    const warningChannel = host.warn ?? host.notify;
    const notifyWarning = (message: string): void => {
      emitWarning(warningChannel, `pi-dent: ${message}`);
    };
    // A Fleet child warning (specs/agent-tool.md#child-session): the boot window's reporter where it has one,
    // which prefixes the text it shows, else the dispatching session's warning channel.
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
    // The attempt's Search runtime: its continuation of catch-up ends with the attempt
    // (specs/search-tool.md#coverage; a child's boot window is its attempt).
    const searchRuntimeForChild = searchRuntime({ zone: readLocalZone() });

    registryRow.cancel = () => {
      // Why the attempt is being cancelled decides the record rule (specs/task-record.md#lifecycle): only a cancellation the registry's own end asked for keeps the
      // record `running`. The first request names the cause; a later one does not
      // take it over.
      if (cancelCause === undefined) {
        cancelCause = registry.holderLive(registryRow) ? "requested" : "registry-end";
      }
      controller.abort();
    };
    // Wakes the wait for running rows; `waiting` suspends the idle deadline meanwhile.
    let wake: (() => void) | undefined;
    const poke = () => wake?.();
    let waiting = false;
    /** Notifications sent into the child and not yet in a turn, by token (per attempt). */
    const pending = new Map<number, string>();
    /**
     * Fleet-delivered turns of the child that are starting or running: each
     * settles at that turn's end. A dispatch MUST NOT settle, and a recovery
     * attempt MUST NOT prompt, while one is in flight (specs/agent-tool.md#child-session).
     */
    const fleetTurns = new Set<Promise<void>>();
    /**
     * Delivered turns the child has not accepted yet: each settles at the child's next
     * turn start, or rejects with the early error of its send (specs/fleet-tool.md#delivery-modes). Kept apart from `fleetTurns`, which the dispatch waits for.
     */
    const accepting = new Set<TurnAcceptance>();
    /** Stops the idle deadline while the attempt waits (specs/agent-tool.md#child-session). */
    const suspendIdle = (): void => {
      waiting = true;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    // The abort listener is attached before the outer signal is inspected and is
    // never reset, so a cancellation requested during startup is honoured (specs/agent-tool.md#cancellation).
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

    // The attempt's child-session task registry ends with the attempt
    // (specs/task-registry.md#registry-end and specs/task-registry.md#nesting): no further registration, and every
    // still-running nested row is adopted into this registry or cancelled.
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
    // The child session's rows go under this dispatch's row (specs/task-ledger.md#parent-row, rule 2).
    const childLedger =
      this.deps.ledger === undefined
        ? undefined
        : childScope(this.deps.ledger, registryRow, () => plan.cwd);
    const records: AttemptRecord[] = [];
    let sessionPath: string | undefined;

    try {
      // Startup: a live model runtime is required before any child starts.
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
      // The child runs a model of an extension provider with the dispatching session's
      // credentials even when no inherited source registers it (specs/agent-tool.md#child-session).
      const providers = host.extensionProviders?.();
      if (providers !== undefined) syncExtensionProviders(runtime, providers, notifyWarning);

      const manager =
        plan.sessionPolicy.kind === "persistent"
          ? SessionManager.open(
              join(agentsDir, `${safeName(plan.agent)}-${registryRow.taskId}.jsonl`),
              agentsDir,
              plan.cwd,
            )
          : // plan.cwd, never the host's own header read, so trust is decided and applied for one
            // directory (specs/agent-tool.md#child-session).
            SessionManager.open(plan.sessionPolicy.resume, undefined, plan.cwd);
      sessionPath = manager.getSessionFile();
      claimSessionFile(sessionPath);

      // The continuation records (specs/agent-tool.md#resume): the agent source, model and run level
      // a later bare `resume` inherits. They are written once per dispatch, when the child records
      // its first user message, so a dispatch that never prompts leaves the file unchanged; the
      // listener runs before the host persists that message, so they land right before it.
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
        // Compared with the file as it now stands: the host records a selection itself when a run
        // starts (a virtual model, or a level the branch does not imply after clamping), and keeps
        // a requested level it clamped, which the run level replaces.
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

      // The child's own agent directory (specs/agent-tool.md#child-session), exposed to its tools as
      // PI_DENT_SESSION_DIR; a resumed session maps to the same directory. It was
      // created before delivery, so a creation failure is a pre-start rejection.
      const childDir = agentsDirFor(sessionPath, manager.getSessionId());

      // The task record (specs/task-record.md#lifecycle): written once per task, for a
      // background task, once its child session file path is fixed and before
      // the first prompt. The host creates the file itself at the first message,
      // so only the path is known here. A record failure MUST NOT fail the
      // dispatch.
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
        } catch {
          // A record failure MUST NOT fail the dispatch.
        }
      }

      const childSettings = readSettings(plan.cwd, plan.projectTrusted, notifyWarning, this.warned);
      // Plugin-declared HTTPS MCP servers (specs/plugin.md#mcp-servers): the child loads the
      // host's MCP extension even when no server connected in the parent yet, and registers
      // nothing when settings disable it. A Fleet query child registers none, so it plans no
      // plugin MCP session at all: no `builtin:mcp` for plugin servers, no registration, and
      // no `-builtin:mcp` warning.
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
      // The child's Agent description, computed once with the child session (specs/agent-tool.md#registration).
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
      // Set once the effective tool cap is known, before the child's first run.
      let childCap: readonly string[] | undefined;
      // The child's extensions share a bus of the child's own; its requests register into the
      // running attempt's task registry. A Fleet query child loads no extension source and gets
      // no such subscription (specs/extension-task-api.md#buses).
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
        // The inherited sources, in the parent inventory's order (specs/agent-tool.md#tools): file
        // paths first, then `builtin:<name>` paths, each enabled explicitly. The
        // child discovers no extensions from its own settings or working directory.
        additionalExtensionPaths: [...pluginMcpPlan.sources],
        extensionFactories: [
          // The built-in extensions supply the code of the `builtin:<name>` sources.
          ...(this.deps.builtinExtensions ?? defaultBuiltinExtensions()),
          // The read hint searches the child's own agent directory (specs/agent-tool.md#background-contract).
          (pi) => registerReadErrorHint(pi, () => childDir),
          // Plugin-declared HTTPS MCP servers (specs/plugin.md#mcp-servers).
          ...(pluginMcpPlan.register
            ? [
                pluginMcpExtensionFactory(this.boot.plugins, (d) =>
                  this.deps.reportWarning?.(d.message),
                ),
              ]
            : []),
          // Inline extensions load after the inherited ones, so this runs after their own
          // start-of-run handlers and replaces their selection for the first run (specs/agent-tool.md#tools).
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
        // An inherited extension may discover resources; the child's skill catalog is
        // the plan's, so what the SDK would load is dropped (specs/agent-tool.md#tools and specs/agent-tool.md#skills).
        ...droppedResourceOverrides(),
        systemPrompt,
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      const loadOutcome = inheritedLoadOutcome(snapshot.extensions.sources, loaded);
      // An inherited source that fails to load, a source the loader drops without an
      // error, a conflict between loaded sources, and a failing inline factory are each
      // named to the dispatching session; its tools are unavailable and the remaining
      // sources still load (specs/agent-tool.md#tools).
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
      // Each attempt below creates its own child DispatchEngine; the child
      // tools dereference it dynamically so nested Agent/Script/Task calls
      // always register into the CURRENT attempt's registry (specs/agent-tool.md#background-contract).
      const childEngineOrThrow = (): DispatchEngine => {
        if (!childEngine) throw new Error("child engine not initialized");
        return childEngine;
      };
      // Bash and Script run their tasks through the same child registry, host session,
      // cohorts, agent directory and environment (specs/agent-tool.md#child-session).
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
        // A child session binds `Search` when the tool cap includes it
        // (specs/agent-tool.md#tools); its own session file is the invoking one.
        makeSearchTool({
          runtime: searchRuntimeForChild,
          host: () => ({
            sessionFile: childHost.sessionFile(),
            agentDirectory: childDir,
            main: false,
          }),
        }),
        // A child session binds `Markdown` when the tool cap includes it
        // (specs/agent-tool.md#tools, pi-dent-markdown markdown-tool.md#registration).
        makeMarkdownTool(markdownRuntime()),
      ];
      if (this.fleet)
        childTools.push(makeFleetTool({ fleet: this.fleet, hostProvider: () => childHost }));
      if (plan.skills.length > 0) childTools.push(makeSkillTool(this.boot));

      const inheritedTools = availableInheritedTools(snapshot.extensions, loadOutcome.unavailable);
      // A listener of the root session may supply the child's tools; the cap below still gates them
      // (specs/agent-tool.md#child-tools-event). A Fleet query child emits nothing (specs/agent-tool.md#tools).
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
          // An emission that throws is reported, and the dispatch keeps what the payload holds; a
          // listener's own throw is the host's to report (specs/agent-tool.md#child-tools-event).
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

      // The child binds exactly the names of the effective tool cap (specs/agent-tool.md#tools);
      // the allowlist also gates customTools in the SDK.
      const cap = effectiveToolCap(plan.tools, childTools, inheritedTools, suppliedToolNames);
      childCap = cap;
      // The SDK keeps an MCP tool callable without the allowlist naming it, so the
      // ones outside the cap are excluded explicitly: every resource tool, and every
      // proxy when the cap names none (specs/agent-tool.md#tools).
      const excludedToolNames = MCP_RESOURCE_TOOL_NAMES.filter((name) => !cap.includes(name));
      if (!cap.some((name) => name.startsWith("mcp__"))) excludedToolNames.push("mcp__*");
      // A continuation starts at its run level; the host would otherwise replay the file's last
      // level, whatever model recorded it (specs/agent-tool.md#model-thinking).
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
      // The child's compaction is the dispatching session's, completed from the
      // defaults; the child's own working directory contributes none of it
      // (specs/agent-tool.md#compaction). Applied after the loader's reload, which re-reads the settings
      // files and would drop the override.
      childSettings.applyOverrides({ compaction: childCompaction(snapshot.compaction) });
      const created = await createAgentSession(sessionOptions);
      session = created.session;
      sessionBox.current = session;
      // The inherited extensions get the session start the parent's host gives them, so
      // one that registers its tools then (an MCP proxy) declares them before the first
      // prompt (specs/agent-tool.md#tools). A lifecycle error is named to the dispatching session.
      await session.bindExtensions({
        onError: (event) => {
          notifyWarning(
            `extension ${event.extensionPath} failed in ${event.event}: ${event.error}`,
          );
        },
      });
      // The cap's tools are active even when an extension deactivated its own at session
      // start; one the child never registered is named to the dispatching session, and one
      // an extension registers later is allowed (specs/agent-tool.md#tools).
      const registeredTools = session.getAllTools();
      session.setActiveToolsByName(capActiveTools(cap, registeredTools));
      const registeredNames = new Set(registeredTools.map((tool) => tool.name));
      for (const name of cap) {
        if (!registeredNames.has(name))
          notifyWarning(`tool ${name} of the effective tool cap is not registered`);
      }
      // A supplied name a child extension registered after the load — at its session start, say —
      // binds as the supplied definition, which the host sets over extension tools of the same
      // name; the dispatching session is told (specs/agent-tool.md#child-tools-event).
      const extensionRegisteredNames = new Set(
        session.extensionRunner.getAllRegisteredTools().map((tool) => tool.definition.name),
      );
      for (const name of suppliedToolNames) {
        if (cap.includes(name) && extensionRegisteredNames.has(name))
          notifyWarning(
            `tool ${name} supplied by the child-tools listener replaces a tool the child's extension registered: the supplied definition is bound`,
          );
      }
      // No virtual model is copied; only an inherited extension can register one in the
      // child (specs/agent-tool.md#child-session).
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
              // A Fleet-delivered turn is starting or running: the dispatch does
              // not settle meanwhile, so the child is busy (specs/agent-tool.md#child-session).
              isIdle: () => fleetTurns.size === 0 && currentChild().isIdle,
              abortTurn: () => {
                void currentChild()
                  .abort()
                  .catch((error: unknown) => {
                    warnFleet(`Fleet child abort failed: ${errorMessage(error)}`);
                  });
              },
              // Resolves when the child takes the message for a turn — at its turn
              // start, or at once for a steer into the streaming turn — and rejects on
              // an early error, which leaves the message undelivered (specs/agent-tool.md#child-session).
              // The turn's end is tracked apart, because the dispatch waits for the
              // turn, not for the message's outcome (specs/fleet-tool.md#delivery-modes). A
              // followUp the host defers settles before any turn starts: the child has
              // taken it, which is its acceptance (specs/fleet-tool.md#delivery-modes).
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
                // Compaction keeps the session busy without streaming: a prompt sent
                // then is refused, so only a streaming turn has taken the message.
                if (mode === "steer" && child.isStreaming) settleAcceptance();
                const turn = child
                  .sendUserMessage(text, { deliverAs: mode })
                  .catch((error: unknown) => {
                    warnFleet(`Fleet child delivery failed: ${errorMessage(error)}`);
                    settleAcceptance(error);
                  })
                  .finally(() => {
                    fleetTurns.delete(turn);
                    // A followUp whose prompt the host deferred starts no turn here, so
                    // its followUp lock must not outlive the message (specs/fleet-tool.md#delivery-modes).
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
              // The query's trust is the child's (specs/agent-tool.md#child-session).
              runQuery: (query) =>
                this.runIsolatedQuery(childHost, query, childLedger, () => plan.projectTrusted),
              // A warning of the boot window that runs the child: displayed, and never
              // a triggered model turn (specs/agent-tool.md#tools).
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
            // The child took every message still awaiting a turn for this one.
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
            // The completion notification entered a turn.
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
              // specs/agent-tool.md#usage: the row's usage and tool-call count sum every attempt's assistant
              // messages and are never reset; the tally takes the same message's usage.
              if (registryRow.status === "running") {
                registry.amend(registryRow, {
                  usage: addMessage(registryRow.usage, message.usage),
                  toolCalls: (registryRow.toolCalls ?? 0) + toolCallCount(message.content),
                  context: contextOccupancy(message, childHost.contextWindow()),
                });
                this.usageTally.addMessage(message.usage);
              }
              // specs/agent-tool.md#terminal-candidate: the attempt's committed error comes from the
              // LAST assistant message — an earlier one the child went on
              // from (its host retried the request or compacted) commits
              // none. An empty errorMessage falls back to the model error. An
              // `aborted` turn's message reports the abort, which is no
              // execution error: the attempt settles `cancelled` instead
              // (specs/agent-tool.md#child-session).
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
            // A successful compaction leaves the occupancy unknown until the next message ends
            // (specs/task.md#task-tree-widget); a failed one keeps the last measurement.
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

      // Attempt loop with bounded caller-owned recovery.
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

      // Waits while the registry holds a holding row, a notification awaits its turn, or a
      // Fleet-delivered turn is starting or running; a non-`stop` turn, cancellation, or
      // liveness expiry ends the attempt at once. A running extension row that is not a holding
      // row does not wait: the registry ends at the decision, adopting it, so it cannot settle
      // into the child session after the attempt has ended (specs/agent-tool.md#child-session).
      const waitForTasks = async (current: AgentSession, tasks: TaskRegistry) => {
        const unwatch = tasks.subscribe(poke);
        try {
          while (!abortRequested && !timedOut) {
            // A model turn that ended in anything but `stop` ends the attempt at once,
            // even while a Fleet-delivered turn is in flight (specs/agent-tool.md#child-session).
            if (state.candidate !== null && state.candidate.stopReason !== "stop") break;
            if (fleetTurns.size > 0) {
              // The child is idle until the Fleet turn's preflight sets it running:
              // treat both windows as busy, so the attempt does not end early.
              suspendIdle();
            } else if (current.isIdle) {
              if (state.candidate?.stopReason !== "stop") break;
              if (pending.size > 0) {
                if (current.agent.hasQueuedMessages()) {
                  // Left on the SDK followUp queue after the run settled: deliver it as a new run.
                  current.agent.clearFollowUpQueue();
                  for (const [token, message] of pending) {
                    void sendNotification(current, token, message).catch(() => {
                      pending.delete(token);
                      poke();
                    });
                  }
                } else {
                  // Yield past a deferred send, then drop notifications that never arrived.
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
          // Let an aborted notification turn reach the session file before disposal.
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
       * Wait until no Fleet-delivered turn of the child is starting or running. The
       * wait suspends the idle deadline, as the wait for running rows does: a turn
       * the user is answering through Fleet is not the attempt being idle.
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
       * End the Fleet turns still in flight once a non-`stop` turn has ended the attempt:
       * abort the child's run and wait for them to settle, so none starts in a session
       * that is being shut down (specs/agent-tool.md#child-session).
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
       * Start an attempt from no candidate, usage, trace or notification (specs/agent-tool.md#result-contract). It
       * never clears a liveness expiry: `timedOut` stays the attempt's until the loop
       * settles on it.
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

        // The dispatch-authority check runs on every dispatch path. It reads
        // no attempt state, but the recorded failure must not repeat any
        // previous attempt's usage or trace (specs/agent-tool.md#result-contract), so the reset above
        // comes first.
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

        // A cancellation requested while the dispatch was starting settles without
        // prompting an attempt (specs/agent-tool.md#cancellation).
        if (abortRequested) {
          outcome = cancelledOutcome;
          records.push(buildRecord(outcome));
          break;
        }

        // End the previous attempt's registry, then give this attempt its own child
        // engine and attach its registry; recovery attempts replace it (specs/agent-tool.md#background-contract).
        endAttemptRegistry();
        // A child's registry reports a notification it could not deliver, and the results its end
        // leaves untaken, through the dispatching session's warning channel with the texts
        // specs/task-registry.md#cohorts and specs/task-registry.md#registry-end give
        // (specs/agent-tool.md#tools); its Bash calls the boot window's settings reader. A `Fleet`
        // query dispatch's attempt reports neither, its registry having no reporter
        // (specs/task-registry.md#registry-end).
        const childDeps: EngineDeps = {
          bashSettings: this.bashSettings,
          // A nested dispatch takes the child as its dispatching session (specs/agent-tool.md#child-session).
          projectTrusted: () => plan.projectTrusted,
          settingsWarned: this.warned,
          reportWarning: this.deps.reportWarning,
          reportNotification: opts.fleetQuery === true ? undefined : notifyWarning,
          builtinExtensions: this.deps.builtinExtensions,
          extensionTasks: this.deps.extensionTasks,
          liveCatalog: this.liveCatalog,
          // The child's messages count in the main session's tally (specs/agent-tool.md#usage).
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
        // A Fleet-delivered turn of the previous attempt may still be starting or
        // running: the host refuses a prompt while it is, so the attempt waits for
        // it first, exactly as it waits for its running rows (specs/agent-tool.md#child-session). A
        // cancellation or liveness expiry during that wait settles now, before the
        // reset would drop what it recorded.
        await waitForFleetTurns();
        if (abortRequested || timedOut) {
          outcome = classify(undefined, abortRequested);
          records.push(buildRecord(outcome));
          break;
        }
        // The attempt starts fresh: that turn's usage, trace and candidate are no
        // attempt's.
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
        // A non-`stop` turn can end the attempt with a Fleet turn still in flight; it
        // must not start in a session that is being shut down (specs/agent-tool.md#child-session). The
        // liveness deadlines still bound this wait.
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
        // The child's extensions get their session shutdown before the session goes
        // away, so a connection one opened (an MCP server) is closed, but never for
        // longer than the deadline (specs/agent-tool.md#tools).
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
      // An empty error message carries no information (specs/agent-tool.md#terminal-candidate); the
      // final text and the stop reason follow.
      const message =
        (outcome.errorMessage === "" ? undefined : outcome.errorMessage) ??
        (finalText === "" ? undefined : finalText) ??
        outcome.stopReason;
      text = `Agent ${outcome.stopReason}: ${message}`;
      // Only a file that exists is named: a fresh session cancelled or failed before its first
      // prompt was assigned a path the host never wrote (specs/agent-tool.md#result-contract).
      if (sessionPath && mayBeFile(sessionPath)) {
        text += `\nSession: ${sessionPath}`;
      }
    } else {
      text = finalText === "" ? "(no output)" : finalText;
    }

    // Result spill for background tasks above the threshold (specs/agent-tool.md#result-contract).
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
    // Rewrite the task record with the terminal status (specs/task-record.md#lifecycle).
    // A cancellation that the task registry's own end caused leaves the record
    // running, so the next start's rebuild reports the task interrupted, whatever
    // the order of the settlement and the rebuild; a cancellation requested before
    // the registry ended (`Task` `kill`) is rewritten like any other settlement.
    // A rewrite failure MUST NOT fail the dispatch.
    const cancelledByEnd = outcome.status === "cancelled" && registryEndCancellation;
    if (row.background && row.recordPath && !cancelledByEnd) {
      try {
        rewriteSettledRecord(row.recordPath, {
          status: outcome.status,
          settledAt: row.settledAt ?? Date.now(),
          resultPath,
        });
        // ast-grep-ignore: no-empty-catch -- specs/task-record.md#lifecycle
      } catch {
        // A record failure MUST NOT fail the dispatch.
      }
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
