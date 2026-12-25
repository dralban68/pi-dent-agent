import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type ExtensionAPI,
  type InlineExtension,
  type ToolDefinition,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
} from "@earendil-works/pi-coding-agent";
import { realPath } from "../fs-probe.ts";
import type { HostSession } from "../host.ts";
import { errorMessage, isPlainObject } from "../util.ts";

/** specs/agent-tool.md#tools, specs/agent-tool.md#child-tools-event */

interface InheritedTool {
  readonly name: string;
  readonly source: string;
}

/** specs/agent-tool.md#tools */
export interface InheritedExtensions {
  /** specs/agent-tool.md#tools */
  readonly sources: readonly string[];
  /** specs/agent-tool.md#tools */
  readonly tools: readonly InheritedTool[];
}

// Why: pi's built-in tool names: the SDK does not export its built-in name set ("allToolNames" in "dist/core/tools/index.js" of @earendil-works/pi-coding-agent 1.7.0 is not re-exported from the package root), so the set is mirrored here from that source.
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

/** specs/agent-tool.md#tools */
const UNBINDABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "Schedule",
  "AskUserQuestion",
  "PluginUI",
]);

// Why: pi treats these MCP resource tool names as MCP tools (`isMcpToolName` in dist/core/mcp-servers.js), so they stay callable without the allowlist naming them.
export const MCP_RESOURCE_TOOL_NAMES: readonly string[] = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

// Why: parent inventory names preserve tools registered only at session_start (MCP proxies). specs/agent-tool.md#tools, specs/agent-tool.md#child-tools-event
export function effectiveToolCap(
  toolCap: readonly string[],
  childTools: readonly { name: string }[],
  inheritedTools: readonly string[],
  suppliedToolNames: readonly string[] = [],
): string[] {
  const bound = new Set(childTools.map((tool) => tool.name));
  // specs/agent-tool.md#tools
  const external = new Set(inheritedTools.filter((name) => !bound.has(name)));
  const pluginUiSupplied = suppliedToolNames.includes("PluginUI");
  return toolCap.filter(
    (name) =>
      (!UNBINDABLE_TOOL_NAMES.has(name) || (pluginUiSupplied && name === "PluginUI")) &&
      (PI_BUILTIN_TOOL_NAMES.has(name) || bound.has(name) || external.has(name)),
  );
}

/** specs/agent-tool.md#child-tools-event */
export const CHILD_TOOLS_EVENT = "pi-dent:child-tools:v1" as const;

/** specs/agent-tool.md#child-tools-event */
export interface ChildToolsEventPayload {
  version: 1;
  taskId: string;
  cwd: string;
  tools: ToolDefinition[];
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** specs/agent-tool.md#child-tools-event */
function isUsableToolDefinition(value: unknown): value is ToolDefinition {
  if (!isPlainObject(value)) return false;
  return typeof value.name === "string" && typeof value.execute === "function";
}

/** specs/agent-tool.md#child-tools-event */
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

/** specs/agent-tool.md#tools */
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

/** specs/agent-tool.md#tools */
export function capFirstRunTools(pi: ExtensionAPI, cap: () => readonly string[] | undefined): void {
  let firstRun = true;
  pi.on("before_agent_start", (event) => {
    if (!firstRun) return;
    firstRun = false;
    const resolved = cap();
    if (resolved === undefined) throw new Error("effective tool cap not resolved");
    const tools = capActiveTools(resolved, pi.getAllTools());
    pi.setActiveTools(tools);
    event.systemPromptOptions.selectedTools = tools;
  });
}

/** specs/agent-tool.md#tools */
const BUILTIN_PATH_PREFIX = "builtin:";

/** specs/agent-tool.md#tools; this file sits under `lib/agent/`, so three `dirname`s reach it. */
const PI_DENT_PACKAGE_ROOT = realPath(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

/** specs/agent-tool.md#tools */
const PI_DENT_DEPENDENCY_ROOT = join(PI_DENT_PACKAGE_ROOT, "node_modules");

/** specs/agent-tool.md#tools */
function isPiDentOwnCode(path: string): boolean {
  const canonical = realPath(path);
  if (canonical === PI_DENT_PACKAGE_ROOT) return true;
  if (!canonical.startsWith(`${PI_DENT_PACKAGE_ROOT}${sep}`)) return false;
  return (
    canonical !== PI_DENT_DEPENDENCY_ROOT &&
    !canonical.startsWith(`${PI_DENT_DEPENDENCY_ROOT}${sep}`)
  );
}

// Why: a path outside the package is kept even when it does not exist, so the loader reports it rather than the snapshot dropping it silently. specs/agent-tool.md#tools
function extensionSourceOf(path: string): string | undefined {
  if (path.startsWith(BUILTIN_PATH_PREFIX)) {
    const name = path.slice(BUILTIN_PATH_PREFIX.length);
    return PI_BUILTIN_TOOL_NAMES.has(name) ? undefined : path;
  }
  if (!isAbsolute(path) || isPiDentOwnCode(path)) return undefined;
  return path;
}

// Why: files precede built-ins so file extensions can replace replaceable built-ins, as in the SDK loader. specs/agent-tool.md#tools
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

/** specs/agent-tool.md#tools */
interface InheritedLoadOutcome {
  readonly omitted: readonly string[];
  readonly unavailable: ReadonlySet<string>;
  readonly failures: readonly { readonly path: string; readonly error: string }[];
  /** specs/agent-tool.md#tools */
  readonly conflicts: readonly { readonly path: string; readonly error: string }[];
  /** specs/agent-tool.md#tools */
  readonly others: readonly { readonly path: string; readonly error: string }[];
}

// Why: the SDK can omit sources without errors, including replaced built-ins, so report those too.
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
    // specs/agent-tool.md#tools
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

/** specs/agent-tool.md#tools */
export function availableInheritedTools(
  extensions: InheritedExtensions,
  unavailable: ReadonlySet<string>,
): string[] {
  if (unavailable.size === 0) return extensions.tools.map((tool) => tool.name);
  return extensions.tools
    .filter((tool) => !unavailable.has(realPath(tool.source)))
    .map((tool) => tool.name);
}

/** specs/agent-tool.md#child-tools-event */
export function childLoadedToolNames(loaded: {
  readonly extensions: readonly { readonly tools: ReadonlyMap<string, unknown> }[];
}): ReadonlySet<string> {
  const names = new Set<string>();
  for (const extension of loaded.extensions) {
    for (const name of extension.tools.keys()) names.add(name);
  }
  return names;
}

// Why: llama.cpp is absent: it registers commands only, so it sources no tool a snapshot could carry. specs/agent-tool.md#tools
export function defaultBuiltinExtensions(): InlineExtension[] {
  return [
    { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
    { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
    { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
  ];
}

/** specs/agent-tool.md#skills, specs/plugin-ui.md#tool-proxy */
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

/** specs/agent-tool.md#tools */
export const EXTENSION_SHUTDOWN_TIMEOUT_MS = 1000;

/** specs/agent-tool.md#tools */
type ExtensionShutdownOutcome = "done" | "timeout" | { readonly error: unknown };

/** specs/agent-tool.md#tools; a failure after the deadline is reported to stderr, never left unhandled. */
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
        // Why: the deadline already reported; a late failure still reaches stderr.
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
