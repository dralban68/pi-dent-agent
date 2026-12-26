import {
  type ModelRegistry,
  type ModelRuntime,
  resolveModelScopeWithDiagnostics,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRef } from "../../billing-text.ts";
import type { BootSnapshot } from "../../engine.ts";
import {
  type ModelGuidance,
  guidanceActive,
  guidedModels,
  modelCatalog,
} from "../../model-guidance.ts";
import {
  ModelStringError,
  resolveContextFromConfig,
  resolveModelString,
  serializeDescriptor,
} from "../../model-string.ts";
import { VIRTUAL_MODEL_API, checkProviderCredentials } from "../../credentials.ts";
import { readSettings } from "../../settings.ts";
import { errorMessage } from "../../util.ts";

interface ReachableModels {
  boot: BootSnapshot;
  active: ModelRef | undefined;
  modelClasses: Record<string, string>;
  cwd: string;
  projectTrusted: boolean;
}

// specs/session-tool.md#result
function reachableModels(
  inventory: readonly Model<Api>[],
  guidance: ModelGuidance,
  reach: ReachableModels,
) {
  const selectors = [
    ...Object.values(reach.modelClasses),
    ...reach.boot.agents.map((agent) => agent.model),
  ];
  const ctx = resolveContextFromConfig(reach.boot.config, inventory);
  const keys = new Set(
    guidedModels(guidance, inventory).map((model) => `${model.provider}/${model.id}`),
  );
  if (reach.active) keys.add(`${reach.active.provider}/${reach.active.id}`);
  for (const selector of selectors) {
    if (selector === undefined) continue;
    try {
      const { model } = resolveModelString(selector, ctx);
      keys.add(`${model.provider}/${model.id}`);
    } catch (error) {
      if (!(error instanceof ModelStringError)) throw error;
    }
  }
  return inventory.filter(
    (model) => model.api !== VIRTUAL_MODEL_API && keys.has(`${model.provider}/${model.id}`),
  );
}

// specs/session-tool.md#result: check each candidate provider once, in the result's order.
async function providerReport(
  registry: ModelRegistry | undefined,
  guidance: ModelGuidance,
  reach: ReachableModels,
  signal: AbortSignal | undefined,
) {
  const inventory = registry?.getAll?.() ?? [];
  const candidates = new Map(
    reachableModels(inventory, guidance, reach).map((model) => [model.provider, model]),
  );
  const checks = await Promise.all(
    [...candidates]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(async ([provider, model]) => ({
        provider,
        ...(await checkProviderCredentials(() => registry, model, signal)),
      })),
  );
  const missing = checks.filter((check) => check.missing).map((check) => check.provider);
  const lines = missing.length
    ? [
        "unconfiguredProviders:",
        ...missing.map((provider) => `${provider} (provider-not-configured)`),
      ]
    : [];
  for (const { warning } of checks) if (warning) lines.push(warning);
  return { missing, lines };
}

// Why: the host exports its pattern resolution for a ModelRuntime only, and reads nothing of it but
// `getAvailable`; the session has a ModelRegistry.
function isScopeSource(value: object): value is ModelRuntime {
  return "getAvailable" in value;
}

// specs/session-tool.md#enabled-models
async function enabledModelsReport(
  available: readonly Model<Api>[],
  { cwd, projectTrusted }: ReachableModels,
) {
  const warnings: string[] = [];
  const warn = (text: string) =>
    warnings.push(`enabledModels: ${text}`.replaceAll(/\s+/g, " ").trimEnd());
  const settings = readSettings(
    cwd,
    projectTrusted,
    (message) => warn(`settings not read: ${message}`),
    new Set(),
  );
  const patterns: unknown = settings.getEnabledModels();
  const isList =
    Array.isArray(patterns) && patterns.every((pattern) => typeof pattern === "string");
  if (patterns !== undefined && !isList) {
    warn("ignored: not a list of strings");
  }
  const source = { getAvailable: () => Promise.resolve(available) };
  if (!isList || patterns.length === 0 || !isScopeSource(source)) {
    return { enabledModels: null, lines: [], warnings };
  }
  try {
    const { scopedModels } = await resolveModelScopeWithDiagnostics(patterns, source);
    const enabledModels = scopedModels.map(({ model }) => `${model.provider}/${model.id}`);
    return { enabledModels, lines: ["enabledModels:", ...enabledModels], warnings };
  } catch (error) {
    warn(`not resolved: ${errorMessage(error)}`);
    return { enabledModels: null, lines: [], warnings };
  }
}

export async function reportSessionModels(
  registry: ModelRegistry | undefined,
  guidance: ModelGuidance,
  reach: ReachableModels,
  signal: AbortSignal | undefined,
) {
  // The inventory is always a list; a missing one matches nothing (specs/model-string.md#resolution).
  const available = registry?.getAvailable() ?? [];
  const credentialsRead = providerReport(registry, guidance, reach, signal);
  const isActive = guidanceActive(guidance, available);
  const guided = isActive ? guidedModels(guidance, available) : [];
  const catalog = modelCatalog(guidance, available);
  // Guided models keep the order of specs/model-guidance.md#guided-models: re-sorting
  // provider/id would reorder them (`-` sorts before `:`).
  const models = isActive
    ? [...new Set(guided.map((g) => `${g.provider}/${g.id}`))]
    : [
        ...new Set(
          available.map((entry) => serializeDescriptor({ provider: entry.provider, id: entry.id })),
        ),
      ].toSorted();
  // specs/session-tool.md#result: `details.modelGuidance` carries `model` and `when` only.
  const report = isActive ? guided.map((item) => ({ model: item.model, when: item.when })) : null;
  // Provider and id of each listed model, for the billing report (specs/billing.md#billing-report).
  const refs: ModelRef[] = isActive
    ? guided.map((g) => ({ provider: g.provider, id: g.id }))
    : available.map((entry) => ({ provider: entry.provider, id: entry.id }));
  const enabled = await enabledModelsReport(available, reach);
  const { missing, lines } = await credentialsRead;
  return {
    models,
    enabledModels: enabled.enabledModels,
    catalog,
    report,
    refs,
    missing,
    lines: [...models, ...enabled.lines, ...lines, ...enabled.warnings],
  };
}
