/**
 * The child session's provider-response observation (specs/agent-tool.md#observation): each
 * provider response's headers go to the main session's bus as a `purse:observe:v1` event.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * An inline extension factory for a child loader that emits every provider response's headers on
 * `bus`, naming the response's provider, else `provider`, the plan's.
 */
export function providerResponseObserver(
  bus: Pick<ExtensionAPI["events"], "emit"> | undefined,
  provider: string,
): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("after_provider_response", (event, ctx) => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(event.headers)) {
        headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
      }
      try {
        bus?.emit("purse:observe:v1", {
          protocol: 1,
          provider: ctx.model?.provider ?? provider,
          headers,
        });
        // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#observation
      } catch {
        // Observation cannot fail a dispatch.
      }
    });
  };
}
