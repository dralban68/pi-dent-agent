import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { errorMessage, isPlainObject } from "../util.ts";
import { type SessionToolInfo, type UiCallableTool, uiCallableTool } from "./callable-tool.ts";

/**
 * Supplied tools of a plugin UI call (specs/plugin-ui.md#supplied-tools): a listener of
 * `pi-dent:plugin-ui-tools:v1` replaces a proxied tool's definition with one that runs in-process.
 */

/** The event a listener supplies a proxied tool's definition through (specs/plugin-ui.md#supplied-tools). */
export const PLUGIN_UI_TOOLS_EVENT = "pi-dent:plugin-ui-tools:v1" as const;

/** The mutable payload of `pi-dent:plugin-ui-tools:v1` (specs/plugin-ui.md#supplied-tools). */
export interface PluginUiToolsEventPayload {
  version: 1;
  id: string;
  namespace: string;
  cwd: string;
  tools: PluginUiSuppliedTool[];
}

/** One definition a listener supplies (specs/plugin-ui.md#supplied-tools). */
export interface PluginUiSuppliedTool {
  name: string;
  execute: (
    toolCallId: string,
    args: unknown,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ctx: ExtensionToolContext,
  ) => Promise<AgentToolResult<unknown>>;
}

/** An entry of the payload before its shape is checked. */
interface SuppliedEntry {
  name: string;
  execute: (
    toolCallId: string,
    args: unknown,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ctx: ExtensionToolContext,
  ) => Promise<unknown>;
}

/** One warning naming the event and the reason (specs/plugin-ui.md#supplied-tools). */
function warn(reportWarning: (message: string) => void, reason: string): void {
  reportWarning(`${PLUGIN_UI_TOOLS_EVENT} ${reason}`);
}

function isUsableEntry(value: unknown): value is SuppliedEntry {
  return (
    isPlainObject(value) && typeof value.name === "string" && typeof value.execute === "function"
  );
}

/**
 * A proxied tool's callable replaced by the supplied definition: the proxied tool's host schema
 * validates the args, then the supplied `execute` runs in-process as a direct tool does
 * (specs/plugin-ui.md#supplied-tools).
 */
function suppliedCallable(proxied: SessionToolInfo, entry: SuppliedEntry): UiCallableTool {
  return uiCallableTool({
    name: proxied.name,
    description: proxied.description,
    parameters: proxied.parameters,
    ...(proxied.outputSchema === undefined ? {} : { outputSchema: proxied.outputSchema }),
    run: (toolCallId, validated, signal, ctx) =>
      entry.execute(toolCallId, validated, signal, undefined, ctx),
  });
}

/**
 * Emits `pi-dent:plugin-ui-tools:v1` once for a plugin UI call and returns the supplied definitions
 * that replace a proxied tool, by name; each bad payload, unusable entry and duplicate is reported
 * once (specs/plugin-ui.md#supplied-tools).
 */
export function suppliedPluginUiTools(
  emit: ((payload: PluginUiToolsEventPayload) => void) | undefined,
  run: { id: string; namespace: string; cwd: string },
  proxied: ReadonlyMap<string, SessionToolInfo>,
  reportWarning: (message: string) => void,
): Map<string, UiCallableTool> {
  const supplied = new Map<string, UiCallableTool>();
  if (emit === undefined) return supplied;
  const payload: PluginUiToolsEventPayload = {
    version: 1,
    id: run.id,
    namespace: run.namespace,
    cwd: run.cwd,
    tools: [],
  };
  try {
    emit(payload);
  } catch (error) {
    warn(reportWarning, `event emission failed: ${errorMessage(error)}`);
  }
  // Read `payload.tools` alone, once, as soon as the emission returns; a later push is not bound
  // (specs/plugin-ui.md#supplied-tools).
  const entries: unknown = payload.tools;
  if (!Array.isArray(entries)) {
    warn(reportWarning, "payload tools is not an array: no supplied tool was bound");
    return supplied;
  }
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.name !== "string") {
      warn(reportWarning, "a supplied tool definition has no string name: it was skipped");
      continue;
    }
    if (!isUsableEntry(entry)) {
      warn(reportWarning, `supplied tool ${entry.name} has no execute function: it was skipped`);
      continue;
    }
    const proxiedTool = proxied.get(entry.name);
    // A name that is not one of the call's proxied tools binds nothing and draws no warning.
    if (proxiedTool === undefined) continue;
    if (supplied.has(entry.name)) {
      warn(reportWarning, `tool ${entry.name} was supplied already: it was skipped`);
      continue;
    }
    supplied.set(entry.name, suppliedCallable(proxiedTool, entry));
  }
  return supplied;
}
