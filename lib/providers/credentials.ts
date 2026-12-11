import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { errorMessage } from "../util.ts";

/** API id of pi's virtual models (pi's virtual-models module, not exported). */
export const VIRTUAL_MODEL_API = "pi-virtual";

// specs/agent-tool.md#model-thinking: only a live, unambiguous negative can reject a plan.
export async function checkProviderCredentials(
  getRegistry: () => ModelRegistry | undefined | Promise<ModelRegistry>,
  model: Model<Api>,
  signal?: AbortSignal,
): Promise<{ missing: boolean; warning?: string }> {
  try {
    signal?.throwIfAborted();
    if (model.api === VIRTUAL_MODEL_API) return { missing: false };
    const registry = await getRegistry();
    signal?.throwIfAborted();
    if (
      !registry?.getProvider ||
      !registry.getAvailableOfType ||
      !registry.hasConfiguredAuth ||
      registry.hasConfiguredAuth(model) ||
      registry.getRegisteredProviderIds?.().includes(model.provider)
    ) {
      return { missing: false };
    }
    const provider = registry.getProvider(model.provider);
    if (
      !provider ||
      (!provider.auth.apiKey && !provider.auth.oauth) ||
      provider.auth.apiKey?.check ||
      provider.filterAllModels ||
      provider.filterModels ||
      !(provider.getAllModels?.() ?? provider.getModels()).some(
        (entry) => (entry.type ?? "chat") === "chat",
      )
    ) {
      return { missing: false };
    }
    // With a nonempty chat catalog and no filter, Pi returns an empty list only
    // when its live auth check (also used before prompts) cannot find credentials.
    const available = await registry.getAvailableOfType(
      "chat",
      model.provider,
      signal ? { signal } : undefined,
    );
    signal?.throwIfAborted();
    return {
      missing:
        available.length === 0 &&
        registry.getProvider(model.provider) === provider &&
        !registry.hasConfiguredAuth(model),
    };
  } catch (error) {
    if (signal?.aborted) return { missing: false };
    return {
      missing: false,
      warning: `Could not check credentials for ${model.provider}: ${errorMessage(error)}`,
    };
  }
}
