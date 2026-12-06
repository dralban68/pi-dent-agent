import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Static, TSchema } from "typebox";
import { type JsonObject, type JsonValue, validateToolArguments } from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { scriptImports } from "./bundled.ts";
import type { PluginEntry } from "./plugins.ts";
import { resolvePluginScriptPath } from "./plugins.ts";
import {
  runScript,
  type ScriptRunHandle,
  type ScriptRunResult,
  type ScriptRunTools,
} from "./script-runner.ts";
import { callBoundTool, type NestedCallOutcome } from "./script-tool-calls.ts";
import {
  allowMatches,
  type CallableTool,
  DEFAULT_TOOLS_ALLOW,
  selectTools,
  toolDeclarations,
} from "./script-tool-types.ts";
import { type Diagnostic, errorCode, errorMessage, isPlainObject } from "./util.ts";
import type { PluginUiToolProxy } from "./plugin-ui-proxy.ts";
import { isMcpServerToolName } from "./mcp/names.ts";
import { mcpRegistrationDeadline, waitForMcpTool } from "./plugin-ui/registration.ts";

/**
 * Plugin UI protocol controller (specs/plugin-ui.md): handles `/dent-ui run`
 * and `/dent-ui cancel`, executes plugin scripts with `dent.ui.send`, pi-dent's
 * own tools, and no time limit, and emits `message` and `reply` records on the
 * `pi-dent-ui` widget feed.
 */

export const PLUGIN_UI_WIDGET_KEY = "pi-dent-ui";
export const PLUGIN_UI_PROTOCOL = "ui/1";
export const PLUGIN_UI_PAYLOAD_CAP_BYTES = 262_144;

export const PLUGIN_UI_RUN_OVERRIDE_EVENT = "pi-dent:plugin-ui-run-override:v1" as const;
export const PLUGIN_UI_CANCEL_TAG_EVENT = "pi-dent:plugin-ui-cancel-tag:v1" as const;
export const PLUGIN_CATALOG_EVENT = "pi-dent:plugin-catalog:v1" as const;

export interface PluginUiRunOverrideRequest {
  check: string;
  round?: string;
  sessionToolNames: string[];
  result?: { ok: true; tools?: ScriptRunTools; stateDir?: string } | { ok: false; error: string };
}

export interface PluginUiCancelTagPayload {
  check: string;
  reason?: string;
}

/** One plugin of `pi-dent:plugin-catalog:v1`'s payload (specs/plugin-ui.md#extension-event-seam). */
export interface PluginCatalogEntry {
  namespace: string;
  root: string;
}

export interface PluginCatalogEventPayload {
  plugins?: PluginCatalogEntry[];
}

export interface PluginUiEventEmitter {
  emit(channel: string, data: unknown): void;
}

/** Tools pi-dent registers that are never callable from a plugin UI call (specs/plugin-ui.md#tool-functions). */
export const PLUGIN_UI_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "Script",
  "AskUserQuestion",
  "PluginUI",
]);

/** One pi-dent tool adapted for execution from a plugin UI call (specs/plugin-ui.md#tool-functions). */
export interface UiCallableTool extends CallableTool {
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext | undefined,
  ): Promise<NestedCallOutcome>;
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (const item of value) {
      const converted = toJsonValue(item);
      if (converted === undefined) return undefined;
      out.push(converted);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      const converted = toJsonValue(v);
      if (converted === undefined) return undefined;
      out[k] = converted;
    }
    return out;
  }
  return undefined;
}

function toJsonObject(value: unknown): JsonObject {
  if (!isPlainObject(value)) return {};
  const converted = toJsonValue(value);
  return converted !== undefined && isPlainObject(converted) ? converted : {};
}

/**
 * Adapt a pi `ToolDefinition` for direct execution from a plugin UI call:
 * validates arguments with pi's `validateToolArguments` and normalises the
 * returned `AgentToolResult` into a `NestedCallOutcome`.
 */
export function asUiCallableTool<TParams extends TSchema, TDetails = unknown>(
  tool: ToolDefinition<TParams, TDetails>,
): UiCallableTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    async execute(toolCallId, params, signal, ctx) {
      const raw = isPlainObject(params) ? params : {};
      const prepared = tool.prepareArguments ? tool.prepareArguments(raw) : raw;
      const validated: Static<TParams> = validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        { type: "toolCall", id: toolCallId, name: tool.name, arguments: toJsonObject(prepared) },
      );
      if (ctx === undefined) {
        return {
          result: {
            content: [{ type: "text", text: "No host context available for tool call" }],
          },
          isError: true,
        };
      }
      const result = await tool.execute(toolCallId, validated, signal, undefined, ctx);
      const structured = "structuredContent" in result ? result.structuredContent : undefined;
      return {
        result: {
          content: result.content,
          details: result.details,
          ...(structured === undefined ? {} : { structuredContent: structured }),
        },
        isError: "isError" in result && result.isError === true,
      };
    },
  };
}

/** Build an `ExtensionToolContext` from a command/session `ExtensionContext`. */
export function makeUiToolContext(ctx: ExtensionContext): ExtensionToolContext {
  return {
    ui: ctx.ui,
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    cwd: ctx.cwd,
    sessionManager: ctx.sessionManager,
    modelRegistry: ctx.modelRegistry,
    model: ctx.model,
    scopedModels: ctx.scopedModels,
    ...(ctx.thinkingLevel === undefined ? {} : { thinkingLevel: ctx.thinkingLevel }),
    isIdle: () => ctx.isIdle(),
    isProjectTrusted: () => ctx.isProjectTrusted(),
    signal: ctx.signal,
    abort: () => ctx.abort(),
    hasPendingMessages: () => ctx.hasPendingMessages(),
    shutdown: () => ctx.shutdown(),
    getContextUsage: () => ctx.getContextUsage(),
    compact: (options) => ctx.compact(options),
    getSystemPrompt: () => ctx.getSystemPrompt(),
    tools: [],
    executeTool: async (name) => ({
      toolCall: { type: "toolCall", id: "ui:unsupported", name, arguments: {} },
      result: {
        content: [
          { type: "text", text: "Nested tool calls are not available in a plugin UI call" },
        ],
        details: {},
      },
      isError: true,
    }),
  };
}

/** Minimal shape of a tool from `pi.getAllTools()` needed for proxy binding. */
export interface SessionToolInfo extends CallableTool {
  exposure?: string | undefined;
  namespace?: { aliases?: readonly string[] };
  sourceInfo?: { path: string };
}

export interface PluginUiToolDeps {
  /** pi-dent's own registered tools eligible for direct execution in UI calls. */
  ownedTools: () => readonly UiCallableTool[];
  /** All tools configured in the session (from `pi.getAllTools()`). */
  allTools?: () => readonly SessionToolInfo[];
  /** Whether the host loaded pi's built-in MCP extension. */
  builtinMcpEnabled?: () => boolean;
  /** Active tool names in the session (from `pi.getActiveTools()`). */
  activeToolNames?: () => readonly string[];
  /** Fallback list of session tool names when `allTools` is omitted (used by unit tests). */
  allToolNames?: () => readonly string[];
  /** `script.tools.allow` (specs/script-tool.md#configuration); absent gives the default. */
  toolsAllow?: () => readonly string[];
  /** Lazily creates the parent session's long-lived tool proxy on the first proxied call. */
  createProxy?: () => PluginUiToolProxy | undefined;
}

function isProxiedCandidate(tool: SessionToolInfo, active?: ReadonlySet<string>): boolean {
  if (PLUGIN_UI_EXCLUDED_TOOLS.has(tool.name)) return false;
  const exposure = tool.exposure ?? "direct";
  if (exposure === "codemode" || exposure === "deferred") return true;
  return exposure === "direct" && (active === undefined || active.has(tool.name));
}

export interface PluginUiCommandContext {
  cwd: string;
  setWidget(key: string, lines: string[] | undefined): void;
  toolContext?: ExtensionToolContext;
  extraEnv?: Record<string, string>;
}

/** What a fresh configuration read offers the `run` late admission tier (specs/plugin-ui.md#plugin-admission). */
export interface PluginUiLateRead {
  readonly byNamespace: ReadonlyMap<string, PluginEntry>;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * The late admission tier of a `run` request: a fresh configuration read for a namespace outside
 * the plugin catalog, injected so the controller holds no configuration code
 * (specs/plugin-ui.md#plugin-admission).
 */
export interface PluginUiLateAdmission {
  /** The directory whose configuration layers are read: the boot window's working directory. */
  cwd: string;
  /** Reads the configuration and discovers its plugins, fresh from disk. */
  read: (cwd: string) => PluginUiLateRead;
  /** Reports one diagnostic of a late read (specs/config-file.md#diagnostics). */
  reportDiagnostic: (diagnostic: Diagnostic) => void;
}

type PluginResolution = { ok: true; plugin: PluginEntry } | { ok: false; error: string };

/** The outcome of one late configuration read: its result, or the text of the value it threw. */
type LateReadOutcome = { ok: true; read: PluginUiLateRead } | { ok: false; error: string };

/**
 * The text of a thrown value for a reply: its string `message` when it has one, else the value as a
 * string (specs/plugin-ui.md#plugin-admission). `errorMessage` reads only an `Error`'s message.
 */
function thrownMessage(error: unknown): string {
  if (isPlainObject(error) && typeof error.message === "string") return error.message;
  return String(error);
}

interface ActiveUiCall {
  handle: ScriptRunHandle;
  checkId?: string;
  cancelReason?: string;
}

function formatThrownError(
  error: { name: string; message: string; stack: string } | undefined,
): string {
  if (!error) return "Script threw an error";
  return error.message === "" ? error.name : `${error.name}: ${error.message}`;
}

export class PluginUiController {
  private readonly pluginIndex: ReadonlyMap<string, PluginEntry>;
  private readonly toolDeps: PluginUiToolDeps | undefined;
  private readonly events: PluginUiEventEmitter | undefined;
  private readonly lateAdmission: PluginUiLateAdmission | undefined;
  /** Namespaces this extension instance resolved from a fresh read, apart from the plugin catalog (specs/plugin-ui.md#plugin-admission). */
  private readonly latePlugins = new Map<string, PluginEntry>();
  private readonly active = new Map<string, ActiveUiCall>();
  private proxy: PluginUiToolProxy | undefined;

  constructor(
    pluginIndex: ReadonlyMap<string, PluginEntry>,
    toolDeps?: PluginUiToolDeps,
    events?: PluginUiEventEmitter,
    lateAdmission?: PluginUiLateAdmission,
  ) {
    this.pluginIndex = pluginIndex;
    this.toolDeps = toolDeps;
    this.events = events;
    this.lateAdmission = lateAdmission;
  }

  /** Number of UI calls currently executing. */
  activeCount(): number {
    return this.active.size;
  }

  /** Handle one `/dent-ui <args>` command (specs/plugin-ui.md#registration-gating, specs/plugin-ui.md#run, specs/plugin-ui.md#cancel). */
  handleCommand(args: string, ctx: PluginUiCommandContext): void {
    const trimmed = args.trim();
    if (trimmed === "") return;
    const space = trimmed.search(/\s/);
    const subcommand = space === -1 ? trimmed : trimmed.slice(0, space);
    const payload = space === -1 ? "" : trimmed.slice(space).trim();
    if (subcommand === "run") {
      this.handleRun(payload, ctx);
    } else if (subcommand === "cancel") {
      this.handleCancel(payload);
    }
  }

  /** Cancel every executing UI call tagged with `checkId` (specs/plugin-ui.md#extension-event-seam). */
  cancelForCheck(checkId: string, reason = "UI call was cancelled"): void {
    for (const entry of this.active.values()) {
      if (entry.checkId !== checkId) continue;
      entry.cancelReason = reason;
      entry.handle.cancel("killed");
    }
  }

  /** Cancel every executing UI call (specs/plugin-ui.md#lifecycle). */
  cancelAll(reason = "Session ended"): void {
    for (const entry of this.active.values()) {
      entry.cancelReason = reason;
      entry.handle.cancel("killed");
    }
  }

  /** Dispose the parent session's tool proxy, if one was created (specs/plugin-ui.md#tool-proxy). */
  async disposeProxy(): Promise<void> {
    const current = this.proxy;
    this.proxy = undefined;
    if (current) await current.dispose();
  }

  private getOrCreateProxy(): PluginUiToolProxy | undefined {
    if (this.proxy) return this.proxy;
    const created = this.toolDeps?.createProxy?.();
    if (created) this.proxy = created;
    return this.proxy;
  }

  private sessionToolNames(): string[] {
    if (!this.toolDeps) return [];
    const names = new Set<string>();
    for (const tool of this.toolDeps.allTools?.() ?? []) names.add(tool.name);
    for (const name of this.toolDeps.allToolNames?.() ?? []) names.add(name);
    for (const tool of this.toolDeps.ownedTools()) names.add(tool.name);
    return [...names];
  }

  private buildRunTools(id: string, ctx: PluginUiCommandContext): ScriptRunTools | undefined {
    if (!this.toolDeps) return undefined;
    const allow = this.toolDeps.toolsAllow?.() ?? DEFAULT_TOOLS_ALLOW;
    const lateMcpTools =
      this.toolDeps.createProxy !== undefined && this.toolDeps.builtinMcpEnabled?.() === true;
    const activeNames = this.toolDeps.activeToolNames?.();
    const activeSet = activeNames ? new Set(activeNames) : undefined;
    const ownedList = this.toolDeps.ownedTools();
    const directCandidates = ownedList.filter(
      (tool) =>
        !PLUGIN_UI_EXCLUDED_TOOLS.has(tool.name) &&
        (activeSet === undefined || activeSet.has(tool.name)),
    );
    const directSelection = selectTools(directCandidates, allow);
    const directMap = new Map<string, UiCallableTool>();
    for (const tool of directSelection.bound) directMap.set(tool.name, tool);

    const allSessionTools = this.toolDeps.allTools?.() ?? [];
    const proxiedMap = new Map<string, SessionToolInfo>();
    if (this.toolDeps.createProxy && allSessionTools.length > 0) {
      const proxiedCandidates = allSessionTools.filter(
        (tool) => !directMap.has(tool.name) && isProxiedCandidate(tool, activeSet),
      );
      const proxiedSelection = selectTools(proxiedCandidates, allow);
      for (const tool of proxiedSelection.bound) proxiedMap.set(tool.name, tool);
    }

    const combined: CallableTool[] = [...directSelection.bound, ...proxiedMap.values()].toSorted(
      (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    const boundNames = combined.map((tool) => tool.name);
    const boundSet = new Set(boundNames);

    const unavailableSet = new Set<string>();
    for (const tool of allSessionTools) {
      if (!boundSet.has(tool.name)) unavailableSet.add(tool.name);
    }
    for (const name of this.toolDeps.allToolNames?.() ?? []) {
      if (!boundSet.has(name)) unavailableSet.add(name);
    }
    for (const tool of ownedList) {
      if (!boundSet.has(tool.name)) unavailableSet.add(tool.name);
    }
    const unavailableNames = [...unavailableSet].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    let callSeq = 0;
    return {
      names: boundNames,
      unavailableNames,
      lateMcpTools,
      declarations: toolDeclarations({ bound: combined, unbound: [] }),
      call: async (name, args, callSignal) => {
        const directTool = directMap.get(name);
        if (directTool !== undefined) {
          const toolCallId = `ui:${id}/${++callSeq}`;
          return callBoundTool(
            directTool,
            args,
            async (_toolName, toolArgs, options) => {
              try {
                return await directTool.execute(
                  toolCallId,
                  toolArgs,
                  options.signal,
                  ctx.toolContext,
                );
              } catch (error) {
                return {
                  result: { content: [{ type: "text", text: errorMessage(error) }] },
                  isError: true,
                };
              }
            },
            callSignal,
          );
        }

        let proxiedTool = proxiedMap.get(name);
        const deadline = isMcpServerToolName(name) ? mcpRegistrationDeadline() : undefined;
        if (
          proxiedTool === undefined &&
          lateMcpTools &&
          deadline !== undefined &&
          !unavailableSet.has(name) &&
          allowMatches(allow, name)
        ) {
          try {
            void this.getOrCreateProxy()
              ?.warm()
              .catch((error: unknown) => {
                if (!callSignal.aborted) {
                  process.stderr.write(
                    `pi-dent: Plugin UI proxy failed to start: ${errorMessage(error)}\n`,
                  );
                }
              });
            const registered = await waitForMcpTool(
              name,
              "host",
              () => this.toolDeps?.allTools?.().find((tool) => tool.name === name),
              callSignal,
              deadline,
            );
            const active = this.toolDeps?.activeToolNames?.();
            if (
              isProxiedCandidate(registered, active === undefined ? undefined : new Set(active))
            ) {
              proxiedTool = selectTools([registered], allow).bound[0];
            }
          } catch (error) {
            return { ok: false, error: { name: "ToolError", message: errorMessage(error) } };
          }
        }
        if (proxiedTool !== undefined) {
          const proxy = this.getOrCreateProxy();
          if (proxy === undefined) {
            return {
              ok: false,
              error: { name: "Error", message: "No live host session for proxied tool call" },
            };
          }
          return callBoundTool(
            proxiedTool,
            args,
            async (_toolName, toolArgs, options) => {
              try {
                // builtin:mcp registers the original server name as its tool namespace alias.
                const source = proxiedTool.sourceInfo?.path;
                const owner =
                  source === "builtin:mcp" ? proxiedTool.namespace?.aliases?.[0] : undefined;
                return await proxy.call(
                  name,
                  toolArgs,
                  options.signal,
                  deadline,
                  source === undefined ? undefined : (owner ?? null),
                );
              } catch (error) {
                return {
                  result: { content: [{ type: "text", text: errorMessage(error) }] },
                  isError: true,
                };
              }
            },
            callSignal,
          );
        }

        return {
          ok: false,
          error: { name: "Error", message: `tool ${name} is unavailable in a plugin UI call` },
        };
      },
    };
  }

  /**
   * The plugin catalog a synchronous extension event answers with: the boot entries in plugin
   * admission order, then the plugins one fresh read resolves for a namespace outside the boot
   * catalog, sorted by namespace (specs/plugin-ui.md#extension-event-seam).
   */
  catalog(): PluginCatalogEntry[] {
    this.refreshLatePlugins();
    const entries: PluginCatalogEntry[] = [];
    for (const [namespace, plugin] of this.pluginIndex) {
      entries.push({ namespace, root: plugin.root });
    }
    const late = [...this.latePlugins].toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [namespace, plugin] of late) entries.push({ namespace, root: plugin.root });
    return entries;
  }

  /**
   * The plugin a `run` request names: the boot entry when the catalog holds one, else a namespace
   * resolved from a fresh configuration read and remembered for the life of this extension
   * instance (specs/plugin-ui.md#plugin-admission).
   */
  private admitPlugin(namespace: string): PluginResolution {
    const boot = this.pluginIndex.get(namespace);
    if (boot !== undefined) return { ok: true, plugin: boot };
    const remembered = this.latePlugins.get(namespace);
    if (remembered !== undefined) return { ok: true, plugin: remembered };
    const outcome = this.readLateConfiguration();
    if (outcome === undefined) {
      return { ok: false, error: `Plugin "${namespace}" not found in the configuration` };
    }
    if (!outcome.ok) {
      return {
        ok: false,
        error: `Failed to read the configuration for plugin "${namespace}": ${outcome.error}`,
      };
    }
    const plugin = outcome.read.byNamespace.get(namespace);
    if (plugin === undefined) {
      const detail = outcome.read.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
      return {
        ok: false,
        error: `Plugin "${namespace}" not found in the configuration${detail === "" ? "" : `: ${detail}`}`,
      };
    }
    this.latePlugins.set(namespace, plugin);
    return { ok: true, plugin };
  }

  /**
   * One fresh configuration read of the late tier, with every diagnostic reported through the
   * extension instance's reporter; `undefined` when this instance holds no late read
   * (specs/plugin-ui.md#plugin-admission).
   */
  private readLateConfiguration(): LateReadOutcome | undefined {
    const late = this.lateAdmission;
    if (late === undefined) return undefined;
    let read: PluginUiLateRead;
    try {
      read = late.read(late.cwd);
    } catch (error) {
      return { ok: false, error: thrownMessage(error) };
    }
    for (const diagnostic of read.diagnostics) this.reportLateDiagnostic(diagnostic);
    return { ok: true, read };
  }

  /** Report one diagnostic of a late read without letting a failed notification escape. */
  private reportLateDiagnostic(diagnostic: Diagnostic): void {
    const late = this.lateAdmission;
    if (late === undefined) return;
    try {
      late.reportDiagnostic(diagnostic);
    } catch (error) {
      // A failed notification must not take the request down (specs/plugin-ui.md#plugin-admission).
      process.stderr.write(
        `pi-dent: failed to report the plugin UI diagnostic: ${errorMessage(error)}\n`,
      );
    }
  }

  /**
   * One fresh read for the catalog event: it replaces the remembered entry of every namespace the
   * read declares outside the boot catalog and forgets the remembered ones it no longer declares
   * (specs/plugin-ui.md#extension-event-seam).
   */
  private refreshLatePlugins(): void {
    const outcome = this.readLateConfiguration();
    if (outcome === undefined) return;
    if (!outcome.ok) {
      this.reportLateDiagnostic({
        level: "warning",
        message: `plugin-ui: failed to read the configuration for the plugin catalog: ${outcome.error}`,
      });
      return;
    }
    const declared = outcome.read.byNamespace;
    const forgotten = [...this.latePlugins.keys()].filter((namespace) => !declared.has(namespace));
    for (const namespace of forgotten) this.latePlugins.delete(namespace);
    for (const [namespace, plugin] of declared) {
      if (this.pluginIndex.has(namespace)) continue;
      this.latePlugins.set(namespace, plugin);
    }
  }

  private handleRun(rawJson: string, ctx: PluginUiCommandContext): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== "string" || parsed.id === "") {
      return;
    }
    const id = parsed.id;
    const emitLine = (line: string): void => {
      try {
        ctx.setWidget(PLUGIN_UI_WIDGET_KEY, [line]);
      } catch {
        // Widget update failures are unreported per specs/AGENTS.md.
      }
    };
    const emitMessageJson = (dataJson: string): void => {
      emitLine(
        `{"piDent":${JSON.stringify(PLUGIN_UI_PROTOCOL)},"type":"message","id":${JSON.stringify(id)},"data":${dataJson}}`,
      );
    };
    const emitReplyOkJson = (valueJson: string): void => {
      emitLine(
        `{"piDent":${JSON.stringify(PLUGIN_UI_PROTOCOL)},"type":"reply","id":${JSON.stringify(id)},"ok":true,"value":${valueJson}}`,
      );
    };
    const emitReplyError = (error: string): void => {
      emitLine(
        JSON.stringify({
          piDent: PLUGIN_UI_PROTOCOL,
          type: "reply",
          id,
          ok: false,
          error,
        }),
      );
    };

    if (this.active.has(id)) {
      emitReplyError(`UI call "${id}" is already running`);
      return;
    }
    if (typeof parsed.namespace !== "string" || parsed.namespace === "") {
      emitReplyError("Invalid plugin namespace");
      return;
    }
    const admission = this.admitPlugin(parsed.namespace);
    if (!admission.ok) {
      emitReplyError(admission.error);
      return;
    }
    const plugin = admission.plugin;
    if (typeof parsed.root !== "string" || parsed.root !== plugin.root) {
      // A late entry is forgotten on a mismatch, so a corrected path is read again
      // (specs/plugin-ui.md#plugin-admission).
      if (this.latePlugins.get(parsed.namespace) === plugin)
        this.latePlugins.delete(parsed.namespace);
      emitReplyError(`Plugin "${parsed.namespace}" root mismatch`);
      return;
    }
    let checkId: string | undefined;
    let overrideTools: ScriptRunTools | undefined;
    let overrideStateDir: string | undefined;
    const hasCheck = "check" in parsed && parsed.check !== undefined;
    const hasRound = "round" in parsed && parsed.round !== undefined;
    if (hasCheck) {
      if (typeof parsed.check !== "string") {
        emitReplyError("Invalid UI check");
        return;
      }
      if (hasRound && typeof parsed.round !== "string") {
        emitReplyError("Invalid check round");
        return;
      }
      const round = typeof parsed.round === "string" ? parsed.round : undefined;
      const req: PluginUiRunOverrideRequest = {
        check: parsed.check,
        ...(round === undefined ? {} : { round }),
        sessionToolNames: this.sessionToolNames(),
      };
      this.events?.emit(PLUGIN_UI_RUN_OVERRIDE_EVENT, req);
      if (req.result === undefined) {
        emitReplyError(`Unknown UI check "${parsed.check}"`);
        return;
      }
      if (!req.result.ok) {
        emitReplyError(req.result.error);
        return;
      }
      checkId = parsed.check;
      overrideTools = req.result.tools;
      overrideStateDir = req.result.stateDir;
    } else if (hasRound) {
      emitReplyError("Invalid check round");
      return;
    }
    if (typeof parsed.path !== "string" || parsed.path.trim() === "") {
      emitReplyError("Invalid script path");
      return;
    }
    const resolved = resolvePluginScriptPath(plugin.root, parsed.path);
    if ("error" in resolved) {
      emitReplyError(`plugin "${parsed.namespace}": ${resolved.error}`);
      return;
    }
    let code: string;
    try {
      code = readFileSync(resolved.path, "utf8");
    } catch (error) {
      const codeName = errorCode(error);
      emitReplyError(
        codeName === "ENOENT"
          ? `plugin "${parsed.namespace}": missing script ${resolved.path}`
          : `plugin "${parsed.namespace}": failed to read ${resolved.path}: ${codeName ?? errorMessage(error)}`,
      );
      return;
    }

    const data = parsed.data === undefined ? null : parsed.data;
    const tools = overrideTools ?? this.buildRunTools(id, ctx);
    const stateWorkspaceRoot =
      overrideStateDir === undefined ? ctx.cwd : join(overrideStateDir, "workspace");
    const stateUserRoot =
      overrideStateDir === undefined ? undefined : join(overrideStateDir, "user");
    let handle: ScriptRunHandle;
    try {
      handle = runScript({
        code,
        filename: resolved.path,
        cwd: ctx.cwd,
        input: { ui: data },
        aliases: scriptImports().aliases,
        uiCall: true,
        pluginNamespace: plugin.name,
        stateWorkspaceRoot,
        ...(stateUserRoot === undefined ? {} : { stateUserRoot }),
        ...(tools === undefined ? {} : { tools }),
        ...(ctx.extraEnv && Object.keys(ctx.extraEnv).length > 0 ? { extraEnv: ctx.extraEnv } : {}),
        onUiMessage: (dataJson) => {
          emitMessageJson(dataJson);
        },
      });
    } catch (error) {
      emitReplyError(`Failed to start script: ${errorMessage(error)}`);
      return;
    }

    const entry: ActiveUiCall = {
      handle,
      ...(checkId === undefined ? {} : { checkId }),
    };
    this.active.set(id, entry);

    void handle.promise
      .then((result) => {
        this.active.delete(id);
        this.emitSettlementReply(result, entry, emitReplyOkJson, emitReplyError);
      })
      .catch((error: unknown) => {
        this.active.delete(id);
        emitReplyError(errorMessage(error));
      });
  }

  private emitSettlementReply(
    result: ScriptRunResult,
    entry: ActiveUiCall,
    emitOkJson: (valueJson: string) => void,
    emitError: (error: string) => void,
  ): void {
    switch (result.exitReason) {
      case "ok":
        if (result.uiReturn?.ok === true) {
          emitOkJson(result.uiReturn.json);
        } else if (result.uiReturn?.ok === false) {
          emitError(result.uiReturn.error);
        } else {
          emitOkJson("null");
        }
        return;
      case "exit-called":
        if ((result.exitCode ?? 0) === 0) {
          emitOkJson("null");
        } else {
          emitError(`Script exited with code ${result.exitCode}`);
        }
        return;
      case "threw":
        emitError(formatThrownError(result.error));
        return;
      case "killed":
      case "aborted":
        emitError(entry.cancelReason ?? "UI call was cancelled");
        return;
      case "timeout":
        emitError("UI call timed out");
        return;
    }
  }

  private handleCancel(rawJson: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.ids)) return;
    for (const id of parsed.ids) {
      if (typeof id !== "string") continue;
      const entry = this.active.get(id);
      if (!entry) continue;
      entry.cancelReason = "UI call was cancelled";
      entry.handle.cancel("killed");
    }
  }
}
