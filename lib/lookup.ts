import type { LivePluginCatalog, PluginEntry } from "./plugins.ts";

/**
 * Resolve a plugin namespace for a tool call: a failed configuration read is reported
 * as a warning, and an unresolved namespace gives the error text the caller returns.
 */
export function lookupPlugin(
  catalog: LivePluginCatalog,
  name: string,
): { plugin: PluginEntry } | { error: string } {
  const resolution = catalog.resolve(name);
  if (resolution.kind === "failed") {
    catalog.report({
      level: "warning",
      message: `plugin: failed to read the configuration for the plugin lookup: ${resolution.error}`,
    });
  }
  if (resolution.kind !== "resolved") {
    const namespaces = catalog.namespaces();
    const known = namespaces.length > 0 ? namespaces.join(", ") : "(none)";
    return { error: `unknown plugin "${name}". Known namespaces: ${known}` };
  }
  return { plugin: resolution.plugin };
}
