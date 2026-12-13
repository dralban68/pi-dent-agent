import {
  type AgentDefinition,
  applyAgentsOverride,
  type SkillEntry,
  composePluginCatalogs,
  discoverAgents,
  discoverSkills,
} from "../catalogs.ts";
import { type BootConfig, parseScript, parseTaskBrowser, readConfig } from "../config.ts";
import { modelClassDiagnostics } from "../model-string.ts";
import { parsedModelGuidance } from "../model-guidance.ts";
import { type PluginEntry, discoverPlugins } from "../plugins.ts";
import { type Diagnostic, isNonNegativeInteger } from "../util.ts";

/**
 * The boot snapshot the engine dispatches from: configuration, the agent, skill, and plugin
 * catalogs read once per boot, and the depth and TTL counts read from the environment.
 */

export interface BootSnapshot {
  cwd: string;
  config: BootConfig;
  agents: AgentDefinition[];
  agentIndex: Map<string, AgentDefinition>;
  skills: SkillEntry[];
  skillIndex: Map<string, SkillEntry>;
  plugins: PluginEntry[];
  /** Namespace -> first admitted plugin (specs/plugin.md#plugin-catalog). */
  pluginIndex: Map<string, PluginEntry>;
  diagnostics: Diagnostic[];
  maxRecoveryRetries: number;
  sessionTtlDays: number;
}

/** Decimal-digit environment count no smaller than `min`; any other value reports one diagnostic and falls back. */
function parseEnvCount(name: string, fallback: number, diagnostics: Diagnostic[], min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !isNonNegativeInteger(value) || value < min) {
    diagnostics.push({
      level: "warning",
      message: `pi-dent: ${name} must be ${min > 0 ? "a positive" : "a non-negative"} integer; using ${fallback}`,
    });
    return fallback;
  }
  return value;
}

/** Read the boot snapshot: configuration, agent, skill, and plugin catalogs. */
export function readBootSnapshot(cwd = process.cwd()): BootSnapshot {
  const config = readConfig(cwd);
  const diagnostics = [...config.diagnostics];
  for (const message of [
    ...modelClassDiagnostics(config),
    ...parseTaskBrowser(config).diagnostics,
    ...parseScript(config).diagnostics,
    ...parsedModelGuidance(config).diagnostics,
  ]) {
    diagnostics.push({ level: "warning", message });
  }
  const agents = discoverAgents(cwd, diagnostics);
  const skills = discoverSkills(cwd, diagnostics);
  const pluginCatalog = discoverPlugins(config, diagnostics);
  // Plugin entries join after pi-dent's own (specs/plugin.md#catalog-composition); the `agents`
  // override applies over the composed catalog, so `namespace:name` keys are
  // overridable (specs/agent.md#agents-override).
  composePluginCatalogs(agents, skills, pluginCatalog.plugins, diagnostics);
  applyAgentsOverride(config, agents, diagnostics);
  return {
    cwd,
    config,
    agents,
    agentIndex: new Map(agents.map((agent) => [agent.name, agent])),
    skills,
    skillIndex: new Map(skills.map((skill) => [skill.name, skill])),
    plugins: pluginCatalog.plugins,
    pluginIndex: pluginCatalog.byNamespace,
    diagnostics,
    maxRecoveryRetries: parseEnvCount("PI_DENT_AGENT_RECOVERY_MAX_RETRIES", 2, diagnostics),
    sessionTtlDays: parseEnvCount("PI_DENT_SESSION_TTL_DAYS", 30, diagnostics, 1),
  };
}
