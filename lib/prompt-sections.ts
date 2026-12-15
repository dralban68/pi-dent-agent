import type { SkillEntry } from "./catalogs.ts";
import type { PluginEntry } from "./plugins.ts";
import { type SessionKind, sessionModeLine } from "./session-kind.ts";

/** The `<key> — <description>` catalog lines joined by `\n` (specs/skill-tool.md#binding). */
export function skillCatalogLines(skills: readonly SkillEntry[]): string {
  return skills
    .map((skill) => `${skill.name} — ${skill.description.replace(/(?:\r\n|[\r\n])+/g, " ")}`)
    .join("\n");
}

/** The plugin context blocks in admission order, joined by `\n\n` (specs/plugin.md#plugin-context). */
export function pluginContextBlocks(plugins: readonly PluginEntry[]): string {
  return plugins
    .filter((plugin) => plugin.context !== undefined)
    .map(
      (plugin) => `<plugin_context plugin="${plugin.name}">\n${plugin.context}\n</plugin_context>`,
    )
    .join("\n\n");
}

/** Append the `<available_skills>` injection after a blank line; unchanged for no skills (specs/skill-tool.md#binding). */
export function appendSkillCatalog(prompt: string, skills: readonly SkillEntry[]): string {
  if (skills.length === 0) return prompt;
  return `${prompt}\n\n<available_skills>\n${skillCatalogLines(skills)}\n</available_skills>`;
}

/** Append the plugin context blocks after a blank line (specs/plugin.md#plugin-context). */
export function appendPluginContext(prompt: string, plugins: readonly PluginEntry[]): string {
  const blocks = pluginContextBlocks(plugins);
  return blocks === "" ? prompt : `${prompt}\n\n${blocks}`;
}

/** Write the main session's prompt sections in place (specs/session-tool.md#prompt-sections). */
export function writeMainPromptSections(
  sections: Record<string, string>,
  input: {
    skills: readonly SkillEntry[] | undefined;
    plugins: readonly PluginEntry[];
    kind: SessionKind | undefined;
  },
): void {
  const contents: [string, string][] = [
    ["available_skills", input.skills === undefined ? "" : skillCatalogLines(input.skills)],
    ["plugins", pluginContextBlocks(input.plugins)],
    ["session_mode", input.kind === undefined ? "" : sessionModeLine(input.kind)],
  ];
  for (const [name] of contents) delete sections[name];
  for (const [name, content] of contents) if (content !== "") sections[name] = content;
}
