import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { scriptImports } from "./bundled.ts";
import type { PluginEntry } from "./plugins.ts";
import { LivePluginCatalog, resolvePluginScriptPath } from "./plugins.ts";
import {
  runScript,
  type ScriptRunHandle,
  type ScriptRunResult,
  type ScriptRunTools,
} from "./script-runner.ts";
import {
  callBoundTool,
  type NestedCallOutcome,
  toolCallFailure,
  type ToolCallReply,
} from "./script-tool-calls.ts";
import {
  allowMatches,
  type CallableTool,
  DEFAULT_TOOLS_ALLOW,
  selectTools,
  toolDeclarations,
} from "./script-tool-types.ts";
import { errorCode, errorMessage, isPlainObject } from "./util.ts";
import { restrictRunTools } from "./disabled.ts";
import type { PluginUiToolProxy } from "./plugin-ui-proxy.ts";
import { isMcpServerToolName } from "./mcp/names.ts";
import { mcpFailureFields, type McpFailure, type McpStatusProbe } from "./plugin-ui/mcp-failure.ts";
import { mcpRegistrationDeadline, waitForMcpTool } from "./plugin-ui/registration.ts";
import {
  isProxiedCandidate,
  PLUGIN_UI_EXCLUDED_TOOLS,
  proxiedOwner,
  type SessionToolInfo,
  type UiCallableTool,
} from "./plugin-ui/callable-tool.ts";
import {
  suppliedPluginUiTools,
  type PluginUiToolsEventPayload,
} from "./plugin-ui/supplied-tools.ts";
import { hostTagsOf, withHostTagCall, type TaskTags } from "./task-tags.ts";

export {
  asUiCallableTool,
  makeUiToolContext,
  PLUGIN_UI_EXCLUDED_TOOLS,
} from "./plugin-ui/callable-tool.ts";
export type { SessionToolInfo, UiCallableTool } from "./plugin-ui/callable-tool.ts";
export { PLUGIN_UI_TOOLS_EVENT } from "./plugin-ui/supplied-tools.ts";
export type {
  PluginUiSuppliedTool,
  PluginUiToolsEventPayload,
} from "./plugin-ui/supplied-tools.ts";

// specs/plugin-ui.md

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

export interface PluginUiToolDeps {
  ownedTools: () => readonly UiCallableTool[];
  allTools?: () => readonly SessionToolInfo[];
  builtinMcpEnabled?: () => boolean;
  activeToolNames?: () => readonly string[];
  allToolNames?: () => readonly string[];
  /** `script.tools.allow` (specs/script-tool.md#configuration); absent gives the default. */
  toolsAllow?: () => readonly string[];
  disabledTools?: ReadonlySet<string> | undefined;
  /**
   * Report a plugin-UI warning of this session (specs/plugin-ui.md#tool-proxy), such as a proxy that
   * fails to start.
   */
  reportWarning: (message: string) => void;
  createProxy?: () => PluginUiToolProxy | undefined;
  /**
   * Emit `pi-dent:plugin-ui-tools:v1` so a listener may supply in-process definitions for proxied
   * tools of a call (specs/plugin-ui.md#supplied-tools).
   */
  emitPluginUiTools?: (payload: PluginUiToolsEventPayload) => void;
}

export interface PluginUiCommandContext {
  cwd: string;
  setWidget(key: string, lines: string[] | undefined): void;
  toolContext?: ExtensionToolContext;
  extraEnv?: Record<string, string>;
}

/** The code of a failed reply, with its `server` and `detail` when it carries them (specs/plugin-ui.md#ui-feed). */
interface ReplyFailure {
  code: string;
  server?: string;
  detail?: string;
}

type PluginResolution =
  | { ok: true; plugin: PluginEntry }
  | ({ ok: false; error: string } & ReplyFailure);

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
    // specs/config-file.md#diagnostics: a controller wired to no live catalog answers from the
    // boot catalog alone; its diagnostics go to stderr, so none is dropped.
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
    // specs/plugin-ui.md#tool-proxy: a controller with no session deps creates no proxy, so no proxy
    // failure reaches here.
    this.toolDeps?.reportWarning(message);
  }

  private sessionToolNames(): string[] {
    if (!this.toolDeps) return [];
    const names = new Set<string>();
    for (const tool of this.toolDeps.allTools?.() ?? []) names.add(tool.name);
    for (const name of this.toolDeps.allToolNames?.() ?? []) names.add(name);
    for (const tool of this.toolDeps.ownedTools()) names.add(tool.name);
    return [...names].filter((name) => !this.toolDeps?.disabledTools?.has(name));
  }

  // oxlint-disable-next-line max-lines-per-function -- accepted size debt: plugin UI run tools builder
  private buildRunTools(
    id: string,
    namespace: string,
    ctx: PluginUiCommandContext,
    hostTags: TaskTags,
  ): ScriptRunTools | undefined {
    if (!this.toolDeps) return undefined;
    const allow = this.toolDeps.toolsAllow?.() ?? DEFAULT_TOOLS_ALLOW;
    // specs/config-file.md#disabled-tools
    const disabled = this.toolDeps.disabledTools;
    const lateMcpTools =
      this.toolDeps.createProxy !== undefined && this.toolDeps.builtinMcpEnabled?.() === true;
    const activeNames = this.toolDeps.activeToolNames?.();
    const activeSet = activeNames ? new Set(activeNames) : undefined;
    const ownedList = this.toolDeps.ownedTools();
    const directCandidates = ownedList.filter(
      (tool) =>
        !disabled?.has(tool.name) &&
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
        (tool) =>
          !disabled?.has(tool.name) &&
          !directMap.has(tool.name) &&
          isProxiedCandidate(tool, activeSet),
      );
      const proxiedSelection = selectTools(proxiedCandidates, allow);
      for (const tool of proxiedSelection.bound) proxiedMap.set(tool.name, tool);
    }

    const supplied = suppliedPluginUiTools(
      this.toolDeps.emitPluginUiTools,
      { id, namespace, cwd: ctx.cwd },
      proxiedMap,
      (message) => this.reportWarning(message),
    );
    for (const [name, tool] of supplied) directMap.set(name, tool);

    const combined: CallableTool[] = [...directSelection.bound, ...proxiedMap.values()].toSorted(
      (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    const boundNames = combined.map((tool) => tool.name);
    const boundSet = new Set(boundNames);

    const unavailableSet = new Set(disabled);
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
        return callBoundTool(
          directTool,
          args,
          async (_toolName, toolArgs, options) => {
            try {
              // specs/plugin-ui.md#tool-functions: the host tags go by tool call ID, only while it
              // executes.
              return await withHostTagCall(id, hostTags, (toolCallId) =>
                directTool.execute(toolCallId, toolArgs, options.signal, ctx.toolContext),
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
      // specs/plugin-ui.md#tool-proxy: another extension's tool can carry an MCP-shaped name, and a
      // shortened MCP name need not match the shape, so either signal makes the call wait.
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
          // specs/plugin-ui.md#tool-functions: the proxy starts for this read too; the wait runs until
          // the probe answers.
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
          return toolCallFailure(
            failure?.code ?? "tool-error",
            errorMessage(error),
            "ToolError",
            failure?.server,
          );
        }
      }
      if (proxiedTool !== undefined) {
        const proxy = this.getOrCreateProxy();
        if (proxy === undefined) {
          return toolCallFailure("proxy-failed", "No live host session for proxied tool call");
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
              const code = errorCode(error);
              return {
                result: {
                  content: [{ type: "text", text: errorMessage(error) }],
                  ...(code === undefined ? {} : { details: { code } }),
                },
                isError: true,
                ...(failure === undefined ? {} : { mcpFailure: failure }),
              };
            }
            if (!outcome.isError) return outcome;
            // specs/plugin-ui.md#tool-functions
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

      return toolCallFailure("tool-unavailable", `tool ${name} is unavailable in a plugin UI call`);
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
          code: "config-read-failed",
          detail: resolution.error,
        };
      case "not-found": {
        const detail = resolution.diagnostics.map((diagnostic) => diagnostic.message).join("; ");
        return {
          ok: false,
          error: `Plugin "${namespace}" not found in the configuration${detail === "" ? "" : `: ${detail}`}`,
          code: "plugin-not-found",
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
        // specs/plugin-ui.md#ui-feed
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
    const emitReplyError = (error: string, failure: ReplyFailure): void => {
      const mcp = runMcpFailure();
      emitLine(
        JSON.stringify({
          piDent: PLUGIN_UI_PROTOCOL,
          type: "reply",
          id,
          ok: false,
          error,
          code: failure.code,
          ...(failure.server === undefined ? {} : { server: failure.server }),
          ...(failure.detail === undefined ? {} : { detail: failure.detail }),
          ...(mcp === undefined ? {} : { mcpFailure: mcp }),
        }),
      );
    };

    if (this.active.has(id)) {
      return emitReplyError(`UI call "${id}" is already running`, { code: "duplicate-id" });
    }
    if (typeof parsed.namespace !== "string" || parsed.namespace === "") {
      emitReplyError("Invalid plugin namespace", { code: "plugin-not-found" });
      return;
    }
    const admission = this.admitPlugin(parsed.namespace);
    if (!admission.ok) {
      emitReplyError(admission.error, admission);
      return;
    }
    const plugin = admission.plugin;
    if (typeof parsed.root !== "string" || parsed.root !== plugin.root) {
      // specs/plugin-ui.md#plugin-admission: a late entry is forgotten on a mismatch, so a corrected
      // path is read again.
      this.live.forget(parsed.namespace);
      emitReplyError(`Plugin "${parsed.namespace}" root mismatch`, { code: "root-mismatch" });
      return;
    }
    let checkId: string | undefined;
    let overrideTools: ScriptRunTools | undefined;
    let overrideStateDir: string | undefined;
    const hasCheck = "check" in parsed && parsed.check !== undefined;
    const hasRound = "round" in parsed && parsed.round !== undefined;
    if (hasCheck) {
      if (typeof parsed.check !== "string") {
        emitReplyError("Invalid UI check", { code: "invalid-check" });
        return;
      }
      if (hasRound && typeof parsed.round !== "string") {
        emitReplyError("Invalid check round", { code: "invalid-round" });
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
        emitReplyError(`Unknown UI check "${parsed.check}"`, { code: "unknown-check" });
        return;
      }
      if (!req.result.ok) {
        emitReplyError(req.result.error, { code: "check-refused" });
        return;
      }
      checkId = parsed.check;
      overrideTools = req.result.tools;
      overrideStateDir = req.result.stateDir;
    } else if (hasRound) {
      emitReplyError("Invalid check round", { code: "invalid-round" });
      return;
    }
    if (typeof parsed.path !== "string" || parsed.path.trim() === "") {
      emitReplyError("Invalid script path", { code: "invalid-path" });
      return;
    }
    const resolved = resolvePluginScriptPath(plugin.root, parsed.path);
    if ("error" in resolved) {
      emitReplyError(`plugin "${parsed.namespace}": ${resolved.error}`, { code: "invalid-path" });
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
        { code: "script-unreadable" },
      );
      return;
    }

    const data = parsed.data === undefined ? null : parsed.data;
    const hostTags = hostTagsOf({
      id,
      namespace: parsed.namespace,
      path: parsed.path,
      root: parsed.root,
    });
    // specs/plugin-ui.md#tool-functions
    const bound = overrideTools ?? this.buildRunTools(id, parsed.namespace, ctx, hostTags);
    tools = bound && restrictRunTools(bound, this.toolDeps?.disabledTools);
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

    const handle = runScript({
      code,
      filename: resolved.path,
      cwd: ctx.cwd,
      input: { ui: data },
      aliases: imports.aliases,
      uiCall: true,
      pluginNamespace: plugin.name,
      reportTermination: (failure) =>
        this.live.report({ level: "warning", message: `plugin-ui: ${plugin.name}: ${failure}` }),
      // specs/plugin-ui.md#run: a failed diagnostic report leaves the call's stderr line in its
      // place (specs/plugin-state.md#dent-state), so this report must be allowed to throw.
      reportStateWatchFailure: (failure) =>
        this.live.reportOrThrow({
          level: "warning",
          message: `plugin-ui: ${plugin.name}: ${failure}`,
        }),
      stateWorkspaceRoot,
      ...(stateUserRoot === undefined ? {} : { stateUserRoot }),
      ...(tools === undefined ? {} : { tools }),
      ...(ctx.extraEnv && Object.keys(ctx.extraEnv).length > 0 ? { extraEnv: ctx.extraEnv } : {}),
      onUiMessage: (dataJson) => {
        emitMessageJson(dataJson);
      },
    });

    const entry: ActiveUiCall = {
      handle,
      ...(checkId === undefined ? {} : { checkId }),
    };
    this.active.set(id, entry);

    void handle.promise.then(
      (result) => {
        this.active.delete(id);
        // specs/plugin-ui.md#ui-feed: a run that threw before its worker existed failed to start.
        if (result.exitReason === "threw" && handle.startedAt() === undefined) {
          emitReplyError(`Failed to start script: ${result.error?.message ?? ""}`, {
            code: "start-failed",
          });
          return;
        }
        this.emitSettlementReply(result, entry, emitReplyOkJson, emitReplyError);
      },
      (error: unknown) => {
        this.active.delete(id);
        emitReplyError(
          `Failed to start script: ${errorMessage(error)}`,
          mcpFailureFields(error) ?? { code: "start-failed" },
        );
      },
    );
  }

  private emitSettlementReply(
    result: ScriptRunResult,
    entry: ActiveUiCall,
    emitOkJson: (valueJson: string) => void,
    emitError: (error: string, failure: ReplyFailure) => void,
  ): void {
    switch (result.exitReason) {
      case "ok":
        if (result.uiReturn?.ok === true) {
          emitOkJson(result.uiReturn.json);
        } else if (result.uiReturn?.ok === false) {
          emitError(result.uiReturn.error, { code: result.uiReturn.code });
        } else {
          emitOkJson("null");
        }
        return;
      case "exit-called":
        if ((result.exitCode ?? 0) === 0) {
          emitOkJson("null");
        } else {
          emitError(`Script exited with code ${result.exitCode}`, { code: "exit-nonzero" });
        }
        return;
      case "threw":
        emitError(formatThrownError(result.error), {
          code: result.error?.code ?? "script-threw",
          ...(result.error?.server === undefined ? {} : { server: result.error.server }),
        });
        return;
      case "killed":
      case "aborted":
        emitError(entry.cancelReason ?? "UI call was cancelled", { code: "cancelled" });
        return;
      case "timeout":
        // Why: a plugin UI call passes no timeout to the run (specs/plugin-ui.md#run), so the run never settles as timeout.
        throw new Error("plugin UI call reached a timeout it has no limit for");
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
