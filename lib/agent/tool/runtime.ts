import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HostExtensionProvider } from "../../host.ts";
import { errorMessage } from "../../util.ts";

let modelRuntimePromise: Promise<ModelRuntime> | undefined;

/** specs/agent-tool.md#child-session. */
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

const copiedProviders = new Map<string, { source: unknown; installed: unknown }>();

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
    // Why: a nested dispatch reads the shared runtime itself, so its providers are already installed.
    if (installed === source) continue;
    const copied = copiedProviders.get(id);
    if (copied?.source === source && copied.installed === installed) continue;
    try {
      if (provider.kind === "native") runtime.registerNativeProvider(provider.provider);
      else {
        // Why: a provider registration merges over the previous one, so replacing one needs an unregister first.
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
    // specs/agent-tool.md#child-session
    if (installedProvider(runtime, id) === copied.installed) runtime.unregisterProvider(id);
  }
}
