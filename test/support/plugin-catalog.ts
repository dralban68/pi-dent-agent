import { LivePluginCatalog, type FreshPluginCatalog, type PluginEntry } from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";

/**
 * The live catalog a tool under test resolves plugin namespaces from
 * (specs/plugin-ui.md#plugin-admission): a boot catalog and, when given, the fresh read and the
 * diagnostic reporter of the extension instance.
 */
export function livePluginCatalog(
  options: {
    pluginIndex?: ReadonlyMap<string, PluginEntry>;
    cwd?: string;
    /** The fresh configuration read; none by default, so no test touches the layers unless it says so. */
    read?: (cwd: string) => FreshPluginCatalog;
    reportDiagnostic?: (diagnostic: Diagnostic) => void;
  } = {},
): LivePluginCatalog {
  return new LivePluginCatalog({
    pluginIndex: options.pluginIndex ?? new Map(),
    cwd: options.cwd ?? "",
    ...(options.read === undefined ? {} : { read: options.read }),
    ...(options.reportDiagnostic === undefined
      ? {}
      : { reportDiagnostic: options.reportDiagnostic }),
  });
}
