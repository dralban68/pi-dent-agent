import { LivePluginCatalog, type FreshPluginCatalog, type PluginEntry } from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";

/**
 * A fresh read that counts its calls and resolves nothing (specs/plugin-ui.md#plugin-admission): a
 * surface that reads at all is the finding.
 */
export function countingRead(): {
  read: (cwd: string) => FreshPluginCatalog;
  /** How many times a surface asked for a fresh configuration read. */
  reads: number;
} {
  const counter = {
    reads: 0,
    read: (): FreshPluginCatalog => {
      counter.reads += 1;
      return { byNamespace: new Map(), diagnostics: [] };
    },
  };
  return counter;
}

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
