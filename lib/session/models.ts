import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelRef } from "../billing-text.ts";
import {
  type ModelGuidance,
  guidanceActive,
  guidedModels,
  modelCatalog,
} from "../model-guidance.ts";
import { serializeDescriptor } from "../model-string.ts";
import { VIRTUAL_MODEL_API, checkProviderCredentials } from "../providers/credentials.ts";

// specs/session-tool.md#result: check each candidate provider once, in the result's order.
async function providerReport(
  registry: ModelRegistry | undefined,
  guidance: ModelGuidance,
  signal: AbortSignal | undefined,
) {
  const inventory = registry?.getAll?.() ?? [];
  const guided = guidedModels(guidance, inventory);
  const keys = new Set(guided.map((model) => `${model.provider}/${model.id}`));
  const candidates = new Map(
    inventory
      .filter(
        (model) =>
          model.api !== VIRTUAL_MODEL_API &&
          (keys.size === 0 || keys.has(`${model.provider}/${model.id}`)),
      )
      .map((model) => [model.provider, model]),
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

export async function reportSessionModels(
  registry: ModelRegistry | undefined,
  guidance: ModelGuidance,
  signal: AbortSignal | undefined,
) {
  // The inventory is always a list; a missing one matches nothing (specs/model-string.md#resolution).
  const available = registry?.getAvailable() ?? [];
  const credentialsRead = providerReport(registry, guidance, signal);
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
  return { models, catalog, report, refs, credentials: await credentialsRead };
}
