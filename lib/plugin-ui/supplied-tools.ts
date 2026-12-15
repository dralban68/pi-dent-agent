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

/** An entry's fields, each read once when the payload is read (specs/plugin-ui.md#supplied-tools). */
interface SuppliedEntry {
  name: string;
  execute: (...args: unknown[]) => unknown;
  prepare: ((raw: Record<string, unknown>) => unknown) | undefined;
}

/** One warning naming the event and the reason (specs/plugin-ui.md#supplied-tools). */
function warn(reportWarning: (message: string) => void, reason: string): void {
  reportWarning(`${PLUGIN_UI_TOOLS_EVENT} ${reason}`);
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

/** Read an entry's fields once; undefined, after one warning, when it is not usable. */
function snapshotEntry(
  entry: unknown,
  warnSkip: (reason: string) => void,
): SuppliedEntry | undefined {
  if (!isPlainObject(entry)) {
    warnSkip("a supplied tool definition is not an object: it was skipped");
    return undefined;
  }
  const name: unknown = entry.name;
  const execute: unknown = entry.execute;
  const prepare: unknown = entry.prepareArguments;
  if (typeof name !== "string") {
    warnSkip("a supplied tool definition has no string name: it was skipped");
    return undefined;
  }
  if (!isFunction(execute)) {
    warnSkip(`supplied tool ${name} has no execute function: it was skipped`);
    return undefined;
  }
  return {
    name,
    execute: (...args) => execute.apply(entry, args),
    prepare: isFunction(prepare) ? (raw) => prepare.call(entry, raw) : undefined,
  };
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
    ...(entry.prepare === undefined ? {} : { prepare: entry.prepare }),
    run: async (toolCallId, validated, signal, ctx) =>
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
  for (const raw of entries) {
    const entry = snapshotEntry(raw, (reason) => warn(reportWarning, reason));
    if (entry === undefined) continue;
    const proxiedTool = proxied.get(entry.name);
    // A name that is not one of the call's proxied tools binds nothing and draws no warning.
    if (proxiedTool === undefined) continue;
    if (supplied.has(proxiedTool.name)) {
      warn(reportWarning, `tool ${proxiedTool.name} was supplied already: it was skipped`);
      continue;
    }
    supplied.set(proxiedTool.name, suppliedCallable(proxiedTool, entry));
  }
  return supplied;
}
