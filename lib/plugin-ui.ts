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
import { LivePluginCatalog, resolvePluginScriptPath } from "./plugins.ts";
import {
  runScript,
  type ScriptRunHandle,
  type ScriptRunResult,
  type ScriptRunTools,
} from "./script-runner.ts";
import { callBoundTool, type NestedCallOutcome, type ToolCallReply } from "./script-tool-calls.ts";
import {
  allowMatches,
  type CallableTool,
  DEFAULT_TOOLS_ALLOW,
  selectTools,
  toolDeclarations,
} from "./script-tool-types.ts";
import { errorCode, errorMessage, isPlainObject } from "./util.ts";
import type { PluginUiToolProxy } from "./plugin-ui-proxy.ts";
import { isMcpServerToolName } from "./mcp/names.ts";
import { mcpFailureFields, type McpFailure, type McpStatusProbe } from "./plugin-ui/mcp-failure.ts";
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
  /**
   * Report a plugin-UI warning of this session (specs/plugin-ui.md#tool-proxy), such as a proxy that
   * fails to start.
   */
  reportWarning: (message: string) => void;
  /** Lazily creates the parent session's long-lived tool proxy on the first proxied call. */
  createProxy?: () => PluginUiToolProxy | undefined;
}

/**
 * The owner of a proxied tool for the proxy's MCP wait and status read: undefined when the host
 * reports no source (name rules apply), the namespace alias for builtin:mcp, else null
 * (specs/plugin-ui.md#tool-proxy).
 */
function proxiedOwner(tool: SessionToolInfo): string | null | undefined {
  const source = tool.sourceInfo?.path;
  if (source === undefined) return undefined;
  return source === "builtin:mcp" ? (tool.namespace?.aliases?.[0] ?? null) : null;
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

type PluginResolution = { ok: true; plugin: PluginEntry } | { ok: false; error: string };

interface ActiveUiCall {
  handle: ScriptRunHandle;
  checkId?: string;
  cancelReason?: string;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function formatThrownError(
  error: { name: string; message: string; stack: string } | undefined,
): string {
  if (!error) return "Script threw an error";
  return error.message === "" ? error.name : `${error.name}: ${error.message}`;
}

export class PluginUiController {
  private readonly live: LivePluginCatalog;
  private readonly toolDeps: PluginUiToolDeps | undefined;
  private readonly events: PluginUiEventEmitter | undefined;
  private readonly active = new Map<string, ActiveUiCall>();
  /** Host-package problem lines this instance reported, so each is one diagnostic (specs/script-tool.md#execution-model). */
  private readonly reportedHostPackageProblems = new Set<string>();
  private proxy: PluginUiToolProxy | undefined;

  constructor(
    pluginIndex: ReadonlyMap<string, PluginEntry>,
    toolDeps?: PluginUiToolDeps,
    events?: PluginUiEventEmitter,
    live?: LivePluginCatalog,
  ) {
    // A controller its instance wired to no live catalog answers from the boot catalog alone; its
    // diagnostics go to stderr, so none is dropped (specs/config-file.md#diagnostics).
    this.live =
      live ??
      new LivePluginCatalog({
        pluginIndex,
        cwd: "",
        reportDiagnostic: (diagnostic) => {
          process.stderr.write(`pi-dent: ${diagnostic.message}\n`);
        },
      });
    this.toolDeps = toolDeps;
    this.events = events;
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
    if (subcommand !== "run" && subcommand !== "cancel") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      this.reportCommandProblem(`${subcommand} payload is not valid JSON; no effect`);
      return;
    }
    if (subcommand === "run") this.handleRun(parsed, ctx);
    else this.handleCancel(parsed);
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

  /** A proxy failure this session's user can act on (specs/plugin-ui.md#tool-proxy). */
  private reportWarning(message: string): void {
    // A controller with no session deps creates no proxy, so no proxy failure reaches here
    // (specs/plugin-ui.md#tool-proxy).
    this.toolDeps?.reportWarning(message);
  }

  private sessionToolNames(): string[] {
    if (!this.toolDeps) return [];
    const names = new Set<string>();
    for (const tool of this.toolDeps.allTools?.() ?? []) names.add(tool.name);
    for (const name of this.toolDeps.allToolNames?.() ?? []) names.add(name);
    for (const tool of this.toolDeps.ownedTools()) names.add(tool.name);
    return [...names];
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: plugin UI run tools builder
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
    /** The last MCP failure a tool call of this run raised (specs/plugin-ui.md#ui-feed). */
    let mcpFailure: McpFailure | undefined;
    /** Record a rejection's MCP failure when it names a server (specs/plugin-ui.md#ui-feed). */
    const remember = (reply: ToolCallReply): ToolCallReply => {
      if (!reply.ok) {
        const failure = mcpFailureFields(reply.error);
        if (failure?.server !== undefined) mcpFailure = failure;
      }
      return reply;
    };
    // oxlint-disable-next-line max-lines-per-function -- accepted size debt: plugin UI tool invoke
    const invoke = async (
      name: string,
      args: unknown,
      callSignal: AbortSignal,
    ): Promise<ToolCallReply> => {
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
      // Another extension's tool can carry an MCP-shaped name, and a shortened MCP name need not
      // match the shape, so either signal makes the call wait (specs/plugin-ui.md#tool-proxy).
      const registeredSource = proxiedTool?.sourceInfo?.path;
      const isMcpCall = registeredSource === "builtin:mcp" || isMcpServerToolName(name);
      const deadline = isMcpCall ? mcpRegistrationDeadline() : undefined;
      if (
        proxiedTool === undefined &&
        lateMcpTools &&
        deadline !== undefined &&
        !unavailableSet.has(name) &&
        allowMatches(allow, name)
      ) {
        let probe: (() => McpStatusProbe) | undefined;
        const proxy = this.getOrCreateProxy();
        if (proxy !== undefined) {
          // The proxy starts for this read too, and the wait keeps running until the probe
          // answers (specs/plugin-ui.md#tool-functions).
          void proxy.mcpStatus().then(
            (status) => {
              probe = status.probeOwner(
                name,
                undefined,
                () => !callSignal.aborted && performance.now() < deadline,
              );
            },
            (error: unknown) => {
              if (!callSignal.aborted) {
                this.reportWarning(`Plugin UI proxy failed to start: ${errorMessage(error)}`);
              }
            },
          );
        }
        try {
          const registered = await waitForMcpTool(
            name,
            "host",
            () => this.toolDeps?.allTools?.().find((tool) => tool.name === name),
            callSignal,
            deadline,
            { probe: () => probe?.() ?? {} },
          );
          const active = this.toolDeps?.activeToolNames?.();
          if (isProxiedCandidate(registered, active === undefined ? undefined : new Set(active))) {
            proxiedTool = selectTools([registered], allow).bound[0];
          }
        } catch (error) {
          const failure = mcpFailureFields(error);
          return {
            ok: false,
            error: {
              name: "ToolError",
              message: errorMessage(error),
              ...(failure === undefined
                ? {}
                : {
                    code: failure.code,
                    ...(failure.server === undefined ? {} : { server: failure.server }),
                  }),
            },
          };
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
        const target = proxiedTool;
        return callBoundTool(
          target,
          args,
          async (_toolName, toolArgs, options) => {
            const owner = proxiedOwner(target);
            let outcome: NestedCallOutcome;
            try {
              outcome = await proxy.call(name, toolArgs, options.signal, deadline, owner);
            } catch (error) {
              // A wait that ends with its owner's status names the failure (specs/plugin-ui.md#tool-functions).
              const rejection = options.signal.aborted
                ? undefined
                : await proxy.mcpRejection(name, owner);
              if (rejection !== undefined) {
                return {
                  result: { content: [{ type: "text", text: rejection.message }] },
                  isError: true,
                  mcpFailure: { code: rejection.code, server: rejection.server },
                };
              }
              // A proxy wait's MCP failure keeps its code and server (specs/plugin-ui.md#tool-functions).
              const failure = mcpFailureFields(error);
              return {
                result: { content: [{ type: "text", text: errorMessage(error) }] },
                isError: true,
                ...(failure === undefined ? {} : { mcpFailure: failure }),
              };
            }
            if (!outcome.isError) return outcome;
            // The owning server's status names the failure, not the tool's own error text.
            const rejection = await proxy.mcpRejection(name, owner);
            if (rejection === undefined) return outcome;
            return {
              result: { content: [{ type: "text", text: rejection.message }] },
              isError: true,
              mcpFailure: { code: rejection.code, server: rejection.server },
            };
          },
          callSignal,
        );
      }

      return {
        ok: false,
        error: { name: "Error", message: `tool ${name} is unavailable in a plugin UI call` },
      };
    };
    return {
      names: boundNames,
      unavailableNames,
      lateMcpTools,
      declarations: toolDeclarations({ bound: combined, unbound: [] }),
      mcpFailure: () =>
        mcpFailure?.server === undefined
          ? undefined
          : { code: mcpFailure.code, server: mcpFailure.server },
      call: async (name, args, callSignal) => remember(await invoke(name, args, callSignal)),
    };
  }

  /**
   * The plugin catalog a synchronous extension event answers with: the boot entries in plugin
   * admission order, then the plugins one late read resolves for a namespace outside the boot
   * catalog, sorted by namespace (specs/plugin-ui.md#extension-event-seam).
   */
  catalog(): PluginCatalogEntry[] {
    return this.live.entries();
  }

  /**
   * The plugin a `run` request names: the boot entry when the catalog holds one, else a namespace
   * resolved from a late read and remembered for the life of this extension instance
   * (specs/plugin.md#live-catalog).
   */
  private admitPlugin(namespace: string): PluginResolution {
    const resolution = this.live.resolve(namespace);
    switch (resolution.kind) {
      case "resolved":
        return { ok: true, plugin: resolution.plugin };
      case "failed":
        return {
          ok: false,
          error: `Failed to read the configuration for plugin "${namespace}": ${resolution.error}`,
        };
      case "not-found": {
        const detail = resolution.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
        return {
          ok: false,
          error: `Plugin "${namespace}" not found in the configuration${detail === "" ? "" : `: ${detail}`}`,
        };
      }
    }
  }

  /** Report a malformed `/dent-ui` payload as one warning (specs/plugin-ui.md#run, specs/plugin-ui.md#cancel). */
  private reportCommandProblem(text: string): void {
    this.live.report({ level: "warning", message: `plugin-ui: /dent-ui ${text}` });
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: plugin UI run handler
  private handleRun(parsed: unknown, ctx: PluginUiCommandContext): void {
    if (!isPlainObject(parsed) || typeof parsed.id !== "string" || parsed.id === "")
      return this.reportCommandProblem("run payload needs a non-empty string id; no effect");
    const id = parsed.id;
    const emitLine = (line: string): void => {
      try {
        ctx.setWidget(PLUGIN_UI_WIDGET_KEY, [line]);
        // ast-grep-ignore: no-empty-catch -- specs/plugin-ui.md#ui-feed
      } catch {
        // Widget update failures are unreported per specs/AGENTS.md.
      }
    };
    const emitMessageJson = (dataJson: string): void => {
      emitLine(
        `{"piDent":${JSON.stringify(PLUGIN_UI_PROTOCOL)},"type":"message","id":${JSON.stringify(id)},"data":${dataJson}}`,
      );
    };
    // The run's tool functions carry the MCP failure its tool calls raised (specs/plugin-ui.md#ui-feed).
    let tools: ScriptRunTools | undefined;
    const runMcpFailure = (): { code: string; server: string } | undefined => tools?.mcpFailure?.();
    const emitReplyOkJson = (valueJson: string): void => {
      const mcp = runMcpFailure();
      emitLine(
        `{"piDent":${JSON.stringify(PLUGIN_UI_PROTOCOL)},"type":"reply","id":${JSON.stringify(id)},"ok":true,"value":${valueJson}${mcp === undefined ? "" : `,"mcpFailure":${JSON.stringify(mcp)}`}}`,
      );
    };
    const emitReplyError = (error: string, failure?: { code?: string; server?: string }): void => {
      const mcp = runMcpFailure();
      emitLine(
        JSON.stringify({
          piDent: PLUGIN_UI_PROTOCOL,
          type: "reply",
          id,
          ok: false,
          error,
          ...(failure?.code === undefined ? {} : { code: failure.code }),
          ...(failure?.server === undefined ? {} : { server: failure.server }),
          ...(mcp === undefined ? {} : { mcpFailure: mcp }),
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
      this.live.forget(parsed.namespace);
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
    tools = overrideTools ?? this.buildRunTools(id, ctx);
    const stateWorkspaceRoot =
      overrideStateDir === undefined ? ctx.cwd : join(overrideStateDir, "workspace");
    const stateUserRoot =
      overrideStateDir === undefined ? undefined : join(overrideStateDir, "user");
    // specs/script-tool.md#execution-model: a plugin UI call's host-package problems are warning
    // diagnostics, each distinct line once per extension instance, and leave the call unchanged.
    const imports = scriptImports();
    for (const problem of imports.problems) {
      if (this.reportedHostPackageProblems.has(problem)) continue;
      this.reportedHostPackageProblems.add(problem);
      this.live.report({ level: "warning", message: problem });
    }

    let handle: ScriptRunHandle;
    try {
      handle = runScript({
        code,
        filename: resolved.path,
        cwd: ctx.cwd,
        input: { ui: data },
        aliases: imports.aliases,
        uiCall: true,
        pluginNamespace: plugin.name,
        reportTermination: (failure) =>
          this.live.report({ level: "warning", message: `plugin-ui: ${plugin.name}: ${failure}` }),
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
        emitReplyError(errorMessage(error), mcpFailureFields(error));
      });
  }

  private emitSettlementReply(
    result: ScriptRunResult,
    entry: ActiveUiCall,
    emitOkJson: (valueJson: string) => void,
    emitError: (error: string, failure?: { code?: string; server?: string }) => void,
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
        emitError(formatThrownError(result.error), result.error);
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

  private handleCancel(parsed: unknown): void {
    if (!isPlainObject(parsed) || !isStringArray(parsed.ids))
      return this.reportCommandProblem("cancel payload needs an ids array of strings; no effect");
    for (const id of parsed.ids) {
      const entry = this.active.get(id);
      if (!entry) continue;
      entry.cancelReason = "UI call was cancelled";
      entry.handle.cancel("killed");
    }
  }
}
