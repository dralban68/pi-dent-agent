import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type InlineExtension,
  type ToolDefinition,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
} from "@earendil-works/pi-coding-agent";
import { realPath } from "../fs-probe.ts";
import type { HostSession } from "../host.ts";
import { errorMessage, isPlainObject } from "../util.ts";

/**
 * The tools and extension sources a child inherits (specs/agent-tool.md#tools): the snapshot of
 * the dispatching session's tool inventory, the effective tool cap, the listener-supplied child
 * tools (specs/agent-tool.md#child-tools-event), and the child's extension shutdown.
 */

/** One tool of the dispatching session that an inherited extension source provided. */
interface InheritedTool {
  readonly name: string;
  readonly source: string;
}

/**
 * The extension sources a child inherits (specs/agent-tool.md#tools), snapshotted
 * from the dispatching session's complete tool inventory before the child starts.
 */
export interface InheritedExtensions {
  /** Sources the child loads: file paths first, then built-ins, each group in inventory order. */
  readonly sources: readonly string[];
  /** The tools those sources provided in the dispatching session, in inventory order. */
  readonly tools: readonly InheritedTool[];
}

/**
 * pi's built-in tool names. The SDK does not export its built-in name set
 * ("allToolNames" in "dist/core/tools/index.js" of @earendil-works/pi-coding-agent
 * 1.7.0 is not re-exported from the package root), so the set is mirrored here
 * from that source.
 */
const PI_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

/**
 * Tool names pi-dent never binds in a child (specs/agent-tool.md#tools): the tool-cap name
 * `bash`, and `Schedule`, `AskUserQuestion`, and `PluginUI`, which an extension registering
 * them does not make bindable. `PluginUI` serves the host application's plugin UI, which a
 * child session has no surface for.
 */
const UNBINDABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "Schedule",
  "AskUserQuestion",
  "PluginUI",
]);

/**
 * The MCP resource tool names pi treats as MCP tools (`isMcpToolName` in
 * dist/core/mcp-servers.js), which stay callable without the allowlist naming
 * them.
 */
export const MCP_RESOURCE_TOOL_NAMES: readonly string[] = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

/**
 * Parent inventory names preserve tools registered only at session_start (MCP proxies).
 * The cap remains the authority (specs/agent-tool.md#tools). A supplied name binds as a child tool;
 * the only name it lifts out of the unbindable set is `PluginUI`
 * (specs/agent-tool.md#child-tools-event).
 */
export function effectiveToolCap(
  toolCap: readonly string[],
  childTools: readonly { name: string }[],
  inheritedTools: readonly string[],
  suppliedToolNames: readonly string[] = [],
): string[] {
  const bound = new Set(childTools.map((tool) => tool.name));
  // An in-process definition wins over an extension tool of the same name: pi-dent's
  // child tools remain its own (specs/agent-tool.md#tools).
  const external = new Set(inheritedTools.filter((name) => !bound.has(name)));
  const pluginUiSupplied = suppliedToolNames.includes("PluginUI");
  return toolCap.filter(
    (name) =>
      (!UNBINDABLE_TOOL_NAMES.has(name) || (pluginUiSupplied && name === "PluginUI")) &&
      (PI_BUILTIN_TOOL_NAMES.has(name) || bound.has(name) || external.has(name)),
  );
}

/** The event a listener supplies a child's tools through (specs/agent-tool.md#child-tools-event). */
export const CHILD_TOOLS_EVENT = "pi-dent:child-tools:v1" as const;

/** The mutable payload of `pi-dent:child-tools:v1` (specs/agent-tool.md#child-tools-event). */
export interface ChildToolsEventPayload {
  version: 1;
  taskId: string;
  cwd: string;
  tools: ToolDefinition[];
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/**
 * Whether `value` is a definition the child can bind: a string `name` and an `execute` function
 * (specs/agent-tool.md#child-tools-event). The rest of `ToolDefinition` is the listener's.
 */
function isUsableToolDefinition(value: unknown): value is ToolDefinition {
  if (!isPlainObject(value)) return false;
  return typeof value.name === "string" && typeof value.execute === "function";
}

/**
 * The definitions a listener supplied that the child may bind (specs/agent-tool.md#child-tools-event):
 * payload order, each skip reported once, and no name taken from a pi-dent child tool, a pi built-in
 * tool, a tool the child's loaded extensions registered, or an earlier entry.
 */
export function suppliedChildTools(
  entries: unknown,
  childToolNames: ReadonlySet<string>,
  registeredToolNames: ReadonlySet<string>,
  report: (message: string) => void,
): ToolDefinition[] {
  if (!isUnknownArray(entries)) {
    report(
      "child-tools listener left a tools value that is not an array: no supplied tool was bound",
    );
    return [];
  }
  const supplied = new Set<string>();
  const accepted: ToolDefinition[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.name !== "string") {
      report(
        "child-tools listener supplied a tool definition without a string name: it was skipped",
      );
      continue;
    }
    const name = entry.name;
    if (!isUsableToolDefinition(entry)) {
      report(
        `child-tools listener supplied tool ${name} without an execute function: it was skipped`,
      );
      continue;
    }
    if (childToolNames.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is a pi-dent child tool: it was skipped`,
      );
      continue;
    }
    if (PI_BUILTIN_TOOL_NAMES.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is a pi built-in tool: it was skipped`,
      );
      continue;
    }
    if (registeredToolNames.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener is registered by the child's extension: it was skipped`,
      );
      continue;
    }
    if (supplied.has(name)) {
      report(
        `tool ${name} supplied by the child-tools listener was supplied already: it was skipped`,
      );
      continue;
    }
    supplied.add(name);
    accepted.push(entry);
  }
  return accepted;
}

/**
 * The child's active tools: each registered tool of the effective tool cap whose
 * exposure declares it to the model, over an extension's own selection (specs/agent-tool.md#tools).
 */
export function capActiveTools(
  cap: readonly string[],
  registered: readonly { name: string; exposure: string }[],
): string[] {
  const declarable = new Set(
    registered
      .filter((tool) => tool.exposure === "direct" || tool.exposure === "model-only")
      .map((tool) => tool.name),
  );
  return cap.filter((name) => declarable.has(name));
}

/** Prefix of a built-in extension path, `builtin:<name>` (pi's source-info module). */
const BUILTIN_PATH_PREFIX = "builtin:";

/**
 * pi-dent's package directory, whose own code a child never loads again (specs/agent-tool.md#tools).
 * This file sits under `lib/agent/`, so three `dirname`s reach it.
 */
const PI_DENT_PACKAGE_ROOT = realPath(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

/** The subtree under which a dependency source stays eligible for inheritance (specs/agent-tool.md#tools). */
const PI_DENT_DEPENDENCY_ROOT = join(PI_DENT_PACKAGE_ROOT, "node_modules");

/**
 * Whether `path` is pi-dent's own code: its package root or a descendant, except the
 * dependency sources under its `node_modules/` subtree (specs/agent-tool.md#tools). Paths are
 * compared canonically, so a symbolic link to pi-dent's code is excluded too.
 */
function isPiDentOwnCode(path: string): boolean {
  const canonical = realPath(path);
  if (canonical === PI_DENT_PACKAGE_ROOT) return true;
  if (!canonical.startsWith(`${PI_DENT_PACKAGE_ROOT}${sep}`)) return false;
  return (
    canonical !== PI_DENT_DEPENDENCY_ROOT &&
    !canonical.startsWith(`${PI_DENT_DEPENDENCY_ROOT}${sep}`)
  );
}

/**
 * The extension source a tool's path names, or undefined when it names none: a
 * pi built-in tool (`builtin:read`), an inline extension, or a path in pi-dent's
 * own package. A path outside the package is kept even when it does not exist,
 * so the loader reports it rather than the snapshot dropping it silently.
 */
function extensionSourceOf(path: string): string | undefined {
  if (path.startsWith(BUILTIN_PATH_PREFIX)) {
    const name = path.slice(BUILTIN_PATH_PREFIX.length);
    return PI_BUILTIN_TOOL_NAMES.has(name) ? undefined : path;
  }
  if (!isAbsolute(path) || isPiDentOwnCode(path)) return undefined;
  return path;
}

/**
 * Snapshot the parent inventory (specs/agent-tool.md#tools). Files precede built-ins
 * so file extensions can replace replaceable built-ins, as in the SDK loader.
 */
export function inheritedExtensions(host: HostSession): InheritedExtensions {
  const files: string[] = [];
  const builtins: string[] = [];
  const tools: InheritedTool[] = [];
  const seen = new Set<string>();
  for (const tool of host.allTools?.() ?? []) {
    const path = tool.sourceInfo?.path;
    if (typeof path !== "string") continue;
    const source = extensionSourceOf(path);
    if (source === undefined) continue;
    if (!seen.has(source)) {
      seen.add(source);
      if (source.startsWith(BUILTIN_PATH_PREFIX)) builtins.push(source);
      else files.push(source);
    }
    tools.push({ name: tool.name, source });
  }
  return { sources: [...files, ...builtins], tools };
}

/** What the loader made of the sources a dispatch requested (specs/agent-tool.md#tools). */
interface InheritedLoadOutcome {
  /** Requested sources the loader neither loaded nor reported an error for. */
  readonly omitted: readonly string[];
  /** Canonical keys of the requested sources whose tools are unavailable. */
  readonly unavailable: ReadonlySet<string>;
  /** Requested sources that reported an error and did not load. */
  readonly failures: readonly { readonly path: string; readonly error: string }[];
  /** Errors of sources that did load: a conflict between extensions (specs/agent-tool.md#tools). */
  readonly conflicts: readonly { readonly path: string; readonly error: string }[];
  /** Errors no requested source accounts for: pi-dent's own inline extension factories. */
  readonly others: readonly { readonly path: string; readonly error: string }[];
}

/** The SDK can omit sources without errors, including replaced built-ins. Report those too. */
export function inheritedLoadOutcome(
  requested: readonly string[],
  loaded: {
    readonly extensions: readonly { readonly path: string; readonly resolvedPath: string }[];
    readonly errors: readonly { readonly path: string; readonly error: string }[];
  },
): InheritedLoadOutcome {
  const loadedKeys = new Set<string>();
  for (const extension of loaded.extensions) {
    loadedKeys.add(realPath(extension.path));
    loadedKeys.add(realPath(extension.resolvedPath));
  }
  const requestedKeys = new Set(requested.map((source) => realPath(source)));
  const failures: { path: string; error: string }[] = [];
  const conflicts: { path: string; error: string }[] = [];
  const others: { path: string; error: string }[] = [];
  const errorKeys = new Set<string>();
  for (const failure of loaded.errors) {
    const key = realPath(failure.path);
    // A source that did load reports a conflict, not a load failure, and does not
    // hide the warning of a source the loader dropped without an error.
    if (loadedKeys.has(key)) conflicts.push(failure);
    else if (requestedKeys.has(key)) {
      failures.push(failure);
      errorKeys.add(key);
    } else others.push(failure);
  }
  const omitted: string[] = [];
  const unavailable = new Set<string>();
  for (const source of requested) {
    const key = realPath(source);
    if (loadedKeys.has(key)) continue;
    unavailable.add(key);
    if (!errorKeys.has(key)) omitted.push(source);
  }
  return { omitted, unavailable, failures, conflicts, others };
}

/**
 * The tool names the inherited sources make available (specs/agent-tool.md#tools): an unavailable source contributes none, so its tools are absent from the
 * effective tool cap while the rest still load.
 */
export function availableInheritedTools(
  extensions: InheritedExtensions,
  unavailable: ReadonlySet<string>,
): string[] {
  if (unavailable.size === 0) return extensions.tools.map((tool) => tool.name);
  return extensions.tools
    .filter((tool) => !unavailable.has(realPath(tool.source)))
    .map((tool) => tool.name);
}

/**
 * The tool names the child's own instances of the inherited sources registered while loading
 * (specs/agent-tool.md#child-tools-event): a loaded extension carries its tool map by then, so a
 * name an instance registers only at session start, or never, is absent here.
 */
export function childLoadedToolNames(loaded: {
  readonly extensions: readonly { readonly tools: ReadonlyMap<string, unknown> }[];
}): ReadonlySet<string> {
  const names = new Set<string>();
  for (const extension of loaded.extensions) {
    for (const name of extension.tools.keys()) names.add(name);
  }
  return names;
}

/**
 * The built-in extensions whose tools a child can inherit (specs/agent-tool.md#tools). llama.cpp is absent: it registers commands only, so it sources no tool a
 * snapshot could carry.
 */
export function defaultBuiltinExtensions(): InlineExtension[] {
  return [
    { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
    { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
    { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
  ];
}

/**
 * The resource-loader options that drop everything the SDK would read from disk — skills,
 * prompt templates, themes and context files. A child's skill catalog is its plan's
 * (specs/agent-tool.md#skills); the plugin UI proxy session is in-memory
 * (specs/plugin-ui.md#tool-proxy).
 */
export function droppedResourceOverrides() {
  return {
    noSkills: true,
    skillsOverride: () => ({ skills: [], diagnostics: [] }),
    promptsOverride: () => ({ prompts: [], diagnostics: [] }),
    themesOverride: () => ({ themes: [], diagnostics: [] }),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  };
}

/** The longest the child's extension shutdown may take (specs/agent-tool.md#tools). */
export const EXTENSION_SHUTDOWN_TIMEOUT_MS = 1000;

/** How the child's session-shutdown lifecycle ended (specs/agent-tool.md#tools). */
type ExtensionShutdownOutcome = "done" | "timeout" | { readonly error: unknown };

/**
 * Run the child's session-shutdown lifecycle, waiting at most `deadlineMs`
 * (specs/agent-tool.md#tools). A failure after the deadline is reported to
 * stderr, never left unhandled.
 */
export function extensionShutdown(
  session: AgentSession,
  deadlineMs: number,
): Promise<ExtensionShutdownOutcome> {
  return new Promise((complete) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      complete("timeout");
    }, deadlineMs);
    const finish = (outcome: ExtensionShutdownOutcome): void => {
      if (settled) {
        // The deadline already reported; a late failure still reaches stderr.
        if (outcome !== "done" && outcome !== "timeout") {
          process.stderr.write(
            `pi-dent: extension shutdown failed after the deadline: ${errorMessage(outcome.error)}\n`,
          );
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      complete(outcome);
    };
    try {
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).then(
        () => finish("done"),
        (error: unknown) => finish({ error }),
      );
    } catch (error) {
      finish({ error });
    }
  });
}
