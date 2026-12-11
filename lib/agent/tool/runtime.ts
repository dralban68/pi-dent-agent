import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HostExtensionProvider } from "../../host.ts";
import { errorMessage } from "../../util.ts";

let modelRuntimePromise: Promise<ModelRuntime> | undefined;

/** Live model runtime shared with the main session's settings and credentials. */
export function sharedModelRuntime(): Promise<ModelRuntime> {
  if (!modelRuntimePromise) {
    modelRuntimePromise = ModelRuntime.create({ refreshOnCreate: false }).catch(
      (error: unknown) => {
        modelRuntimePromise = undefined;
        throw error;
      },
    );
  }
  return modelRuntimePromise;
}

/**
 * The extension providers dispatches copied into the shared runtime, by provider ID:
 * the dispatching session's value and what the runtime stored for it.
 */
const copiedProviders = new Map<string, { source: unknown; installed: unknown }>();

/** What `runtime` holds for provider `id` as an extension provider. */
function installedProvider(runtime: ModelRuntime, id: string): unknown {
  return runtime.getRegisteredNativeProvider(id) ?? runtime.getRegisteredProviderConfig(id);
}

/**
 * Make the child's runtime hold the dispatching session's extension providers as
 * it holds them now, and drop the copies it no longer holds (specs/agent-tool.md#child-session).
 */
export function syncExtensionProviders(
  runtime: ModelRuntime,
  providers: readonly HostExtensionProvider[],
  warn: (message: string) => void,
): void {
  const current = new Set<string>();
  for (const provider of providers) {
    const { id } = provider;
    current.add(id);
    const source = provider.kind === "native" ? provider.provider : provider.config;
    const installed = installedProvider(runtime, id);
    // A nested dispatch reads the shared runtime itself.
    if (installed === source) continue;
    const copied = copiedProviders.get(id);
    if (copied?.source === source && copied.installed === installed) continue;
    try {
      if (provider.kind === "native") runtime.registerNativeProvider(provider.provider);
      else {
        // A registration merges over the previous one; the copy replaces it whole.
        if (runtime.getRegisteredProviderConfig(id) !== undefined) runtime.unregisterProvider(id);
        runtime.registerProvider(id, provider.config);
      }
      copiedProviders.set(id, { source, installed: installedProvider(runtime, id) });
    } catch (error) {
      copiedProviders.delete(id);
      warn(`provider ${id} could not be registered for the child: ${errorMessage(error)}`);
    }
  }
  for (const [id, copied] of copiedProviders) {
    if (current.has(id)) continue;
    copiedProviders.delete(id);
    // An inherited extension that registered the provider since keeps it.
    if (installedProvider(runtime, id) === copied.installed) runtime.unregisterProvider(id);
  }
}
