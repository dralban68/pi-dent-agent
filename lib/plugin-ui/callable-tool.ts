import type { Static, TSchema } from "typebox";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { toJsonObject } from "../json.ts";
import { isPlainObject } from "../util.ts";
import type { CallableTool } from "../script-tool-types.ts";
import type { NestedCallOutcome } from "../script-tool-calls.ts";

/**
 * The tools of a plugin UI call (specs/plugin-ui.md#tool-functions): pi-dent's own tools adapted
 * for direct execution from the call, the host tool shape the proxy binds, and which session tools
 * the call binds.
 */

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

/** A plugin UI callable tool's schema and the in-process run its validated args go to. */
export interface UiToolRun<V = unknown> {
  name: string;
  description: string | undefined;
  parameters: unknown;
  outputSchema?: unknown;
  prepare?: (raw: Record<string, unknown>) => unknown;
  run: (
    toolCallId: string,
    validated: V,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
  ) => Promise<unknown>;
}

/**
 * Validate a call's args against the tool's schema with pi's `validateToolArguments`, run it
 * in-process, and normalise the returned `AgentToolResult` into a `NestedCallOutcome`.
 */
export function uiCallableTool<V = unknown>(spec: UiToolRun<V>): UiCallableTool {
  const schema = isPlainObject(spec.parameters) ? spec.parameters : {};
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    ...(spec.outputSchema === undefined ? {} : { outputSchema: spec.outputSchema }),
    async execute(toolCallId, params, signal, ctx) {
      const raw = isPlainObject(params) ? params : {};
      const prepared = spec.prepare ? spec.prepare(raw) : raw;
      const validated: V = validateToolArguments(
        { name: spec.name, description: spec.description ?? "", parameters: schema },
        { type: "toolCall", id: toolCallId, name: spec.name, arguments: toJsonObject(prepared) },
      );
      if (ctx === undefined) {
        return {
          result: {
            content: [{ type: "text", text: "No host context available for tool call" }],
          },
          isError: true,
        };
      }
      const result = await spec.run(toolCallId, validated, signal, ctx);
      if (!isPlainObject(result)) throw new Error(`tool ${spec.name} returned no result`);
      const structured = result.structuredContent;
      return {
        result: {
          content: Array.isArray(result.content) ? result.content : [],
          details: result.details,
          ...(structured === undefined ? {} : { structuredContent: structured }),
        },
        isError: result.isError === true,
      };
    },
  };
}

/** Adapt a pi `ToolDefinition` for direct execution from a plugin UI call. */
export function asUiCallableTool<TParams extends TSchema, TDetails = unknown>(
  tool: ToolDefinition<TParams, TDetails>,
): UiCallableTool {
  return uiCallableTool<Static<TParams>>({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    ...(tool.prepareArguments ? { prepare: tool.prepareArguments } : {}),
    run: (toolCallId, validated, signal, ctx) =>
      tool.execute(toolCallId, validated, signal, undefined, ctx),
  });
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

/**
 * The owner of a proxied tool for the proxy's MCP wait and status read: undefined when the host
 * reports no source (name rules apply), the namespace alias for builtin:mcp, else null
 * (specs/plugin-ui.md#tool-proxy).
 */
export function proxiedOwner(tool: SessionToolInfo): string | null | undefined {
  const source = tool.sourceInfo?.path;
  if (source === undefined) return undefined;
  return source === "builtin:mcp" ? (tool.namespace?.aliases?.[0] ?? null) : null;
}

/** Whether the session tool `tool` is one of the call's proxied tools (specs/plugin-ui.md#tool-functions). */
export function isProxiedCandidate(tool: SessionToolInfo, active?: ReadonlySet<string>): boolean {
  if (PLUGIN_UI_EXCLUDED_TOOLS.has(tool.name)) return false;
  const exposure = tool.exposure ?? "direct";
  if (exposure === "codemode" || exposure === "deferred") return true;
  return exposure === "direct" && (active === undefined || active.has(tool.name));
}
