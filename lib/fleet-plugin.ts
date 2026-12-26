import { AsyncLocalStorage } from "node:async_hooks";
import { hostTagsOfCall } from "./task-tags.ts";

/**
 * Plugin addresses of the Fleet tool (specs/fleet-tool.md#plugin-address): the address of a
 * plugin namespace, and the plugin namespace a Fleet call runs for (specs/fleet-tool.md#plugin-caller).
 */

const PLUGIN_ADDRESS_PREFIX = "plugin:";

/** The Fleet address of a plugin namespace (specs/fleet-tool.md#plugin-address). */
export function pluginAddressOf(namespace: string): string {
  return `${PLUGIN_ADDRESS_PREFIX}${namespace}`;
}

/** Whether a Fleet session ID or address names a plugin address (specs/fleet-tool.md#plugin-target). */
export function isPluginAddress(value: string): boolean {
  return value.startsWith(PLUGIN_ADDRESS_PREFIX);
}

export function pluginNamespaceOf(address: string): string {
  return address.slice(PLUGIN_ADDRESS_PREFIX.length);
}

interface ScriptPluginCall {
  readonly namespace: string;
  readonly scriptToolCallId: string;
  open: boolean;
}

const scriptPluginCalls = new AsyncLocalStorage<ScriptPluginCall>();

// specs/fleet-tool.md#plugin-caller: a Script run of a plugin source makes its Fleet calls as the plugin.
// Why: the store is read only while the call runs. A child session or timer started by the
// call keeps the store it was created in, and `open` is false by then, so it is not a plugin call.
export async function withScriptPluginCall<T>(
  namespace: string,
  scriptToolCallId: string,
  body: () => Promise<T>,
): Promise<T> {
  const call: ScriptPluginCall = { namespace, scriptToolCallId, open: true };
  try {
    return await scriptPluginCalls.run(call, body);
  } finally {
    call.open = false;
  }
}

/**
 * The plugin namespace of a Fleet call, or undefined for a call that is not a plugin call: the
 * host tag of a plugin UI call (specs/plugin-ui.md#tool-functions), else the open Script run of a
 * plugin source (specs/fleet-tool.md#plugin-caller). Never read from the call's arguments.
 */
export function pluginCallNamespace(toolCallId: string): string | undefined {
  const tagged = hostTagsOfCall(toolCallId)?.["dent.plugin"];
  if (tagged !== undefined) return tagged;
  const scripted = scriptPluginCalls.getStore();
  if (scripted?.open !== true) return undefined;
  // Why: a turn that a plugin's send starts runs in the same async context while the send is open;
  // only the nested call's ID (the host's `<callerId>/<n>`) names the Script run that made the call.
  return toolCallId.startsWith(`${scripted.scriptToolCallId}/`) ? scripted.namespace : undefined;
}
