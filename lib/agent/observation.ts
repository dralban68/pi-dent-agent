// specs/agent-tool.md#observation

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
      } catch {}
    });
  };
}
