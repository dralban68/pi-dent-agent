import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { attributeKey, readRootField, type BootConfig } from "./config.ts";
import type { ScriptRunTools } from "./script-runner.ts";
import { toolCallFailure } from "./script-tool-calls.ts";
import { keyText } from "./script-tool-types.ts";

// specs/config-file.md#disabled-tools
export function parseDisabledTools(config: BootConfig): {
  names: ReadonlySet<string>;
  diagnostics: string[];
} {
  const { declared, value, diagnostics } = readRootField(config, "tools", "disabled");
  if (!declared) return { names: new Set(), diagnostics };
  if (Array.isArray(value) && value.every((name) => typeof name === "string")) {
    return { names: new Set(value.filter((name) => typeof name === "string")), diagnostics };
  }
  const file = attributeKey(config, ["tools", "disabled"]);
  diagnostics.push(`config: ${file}: tools.disabled must be an array of strings; ignored`);
  return { names: new Set(), diagnostics };
}

// specs/config-file.md#disabled-tools
export function withoutDisabled(names: readonly string[], config: BootConfig): string[] {
  const disabled = parseDisabledTools(config).names;
  return names.filter((name) => !disabled.has(name));
}

// specs/config-file.md#disabled-tools: the host calls the hook whenever it applies a loadout.
export function hidingDisabled<TParams extends TSchema, TDetails>(
  tool: ToolDefinition<TParams, TDetails>,
  disabled: ReadonlySet<string>,
): ToolDefinition<TParams, TDetails> {
  if (disabled.size === 0) return tool;
  const own = tool.prepareLoadout;
  return {
    ...tool,
    prepareLoadout: (loadout: ToolLoadout) => {
      const changes = own?.(loadout);
      const hidden = loadout.declared.map(({ name }) => name).filter((name) => disabled.has(name));
      if (hidden.length === 0) return changes;
      return {
        ...changes,
        hiddenDeclarations: [...(changes?.hiddenDeclarations ?? []), ...hidden],
      };
    },
  };
}

// specs/plugin-ui.md#tool-functions
export function restrictRunTools(
  tools: ScriptRunTools,
  disabled: ReadonlySet<string> | undefined,
): ScriptRunTools {
  if (!disabled?.size) return tools;
  return {
    ...tools,
    names: tools.names.filter((name) => !disabled.has(name)),
    unavailableNames: [...new Set([...(tools.unavailableNames ?? []), ...disabled])],
    declarations: withoutDeclarations(tools.declarations, disabled),
    call: async (name, args, signal) =>
      disabled.has(name)
        ? toolCallFailure("tool-unavailable", `tool ${name} is unavailable in a plugin UI call`)
        : tools.call(name, args, signal),
  };
}

// specs/plugin-ui.md#tool-functions: only members of `declare const tools` and their doc lines.
function withoutDeclarations(declarations: string, disabled: ReadonlySet<string>): string {
  const members = [...disabled].map((name) => `  readonly ${keyText(name)}: `);
  const isMember = (line: string | undefined): boolean =>
    line !== undefined && members.some((member) => line.startsWith(member));
  const lines = declarations.split("\n");
  const start = lines.indexOf("declare const tools: {");
  const end = start < 0 ? -1 : lines.indexOf("};", start);
  if (end < 0) return declarations;
  const kept = lines.filter((line, index) => {
    if (index <= start || index >= end) return true;
    if (isMember(line)) return false;
    return !(line.startsWith("  /** ") && isMember(lines[index + 1]));
  });
  return kept.join("\n");
}

// specs/config-file.md#disabled-tools: the host's exclusion reads `*` as a wildcard.
export function exactExclusions(disabled: ReadonlySet<string> | undefined): string[] {
  return [...(disabled ?? [])].filter((name) => !name.includes("*"));
}

// specs/config-file.md#disabled-tools
export function childDisabledTools(config: BootConfig): {
  names: ReadonlySet<string>;
  enforce: (pi: ExtensionAPI) => void;
  exclusions: string[];
} {
  const disabled = parseDisabledTools(config).names;
  return {
    names: disabled,
    enforce: (pi) => enforceDisabledTools(pi, disabled),
    exclusions: exactExclusions(disabled),
  };
}

// specs/config-file.md#disabled-tools
function disabledToolBlock(name: string, disabled: ReadonlySet<string>) {
  if (!disabled.has(name)) return;
  return { block: true, reason: `Tool ${JSON.stringify(name)} is disabled by tools.disabled.` };
}

// specs/config-file.md#disabled-tools
function deactivateDisabledTools(
  pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
  disabled: ReadonlySet<string>,
  prompt?: { selectedTools?: string[] },
): void {
  if (disabled.size === 0) return;
  const active = pi.getActiveTools();
  const allowed = active.filter((name) => !disabled.has(name));
  if (allowed.length !== active.length) pi.setActiveTools(allowed);
  if (prompt?.selectedTools) {
    prompt.selectedTools = prompt.selectedTools.filter((name) => !disabled.has(name));
  }
}

// specs/config-file.md#disabled-tools
export function enforceDisabledTools(pi: ExtensionAPI, disabled: ReadonlySet<string>): void {
  if (disabled.size === 0) return;
  pi.on("tool_call", (event) => disabledToolBlock(event.toolName, disabled));
  pi.on("before_agent_start", (event) => {
    deactivateDisabledTools(pi, disabled, event.systemPromptOptions);
  });
}

// specs/config-file.md#disabled-tools. Why: the caller registers it after its own session_start
// handler, whose tool selection it must follow.
export function enforceMainDisabledTools(
  pi: ExtensionAPI,
  config: BootConfig,
  disabled: ReadonlySet<string>,
): void {
  enforceDisabledTools(pi, disabled);
  pi.on("session_start", (_event, ctx) => {
    deactivateDisabledTools(pi, disabled);
    warnUnknownDisabledTools(pi, ctx, config, disabled);
  });
}

// Why: reload may import the extension anew in the same process.
const UNKNOWN_TOOLS_WARNED = Symbol.for("pi-dent.tools.disabled.unknown-warned");

// specs/config-file.md#disabled-tools
function warnUnknownDisabledTools(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  config: BootConfig,
  disabled: ReadonlySet<string>,
): void {
  if (disabled.size === 0 || Object.hasOwn(process, UNKNOWN_TOOLS_WARNED)) return;
  const registered = new Set(pi.getAllTools().map(({ name }) => name));
  const unknown = [...disabled].filter((name) => !registered.has(name));
  if (unknown.length === 0) return;
  Object.defineProperty(process, UNKNOWN_TOOLS_WARNED, { value: true });
  const file = attributeKey(config, ["tools", "disabled"]);
  const names = unknown.map((name) => JSON.stringify(name)).join(", ");
  ctx.ui.notify(`pi-dent: ${file}: tools.disabled: no registered tool named ${names}`, "warning");
}
