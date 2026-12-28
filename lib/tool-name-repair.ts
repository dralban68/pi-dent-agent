import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function activeNameFor(name: string, active: readonly string[]): string {
  if (active.includes(name)) return name;
  const lower = name.toLowerCase();
  const matches = active.filter((candidate) => candidate.toLowerCase() === lower);
  return matches.length === 1 ? (matches[0] ?? name) : name;
}

/** The message with its calls' names repaired; `undefined` when none changes (specs/tool-name-repair.md#repair). */
function repairToolNames(
  message: AssistantMessage,
  active: readonly string[],
): AssistantMessage | undefined {
  let changed = false;
  const content = message.content.map((part) => {
    if (part.type !== "toolCall") return part;
    const name = activeNameFor(part.name, active);
    if (name === part.name) return part;
    changed = true;
    return { ...part, name };
  });
  return changed ? { ...message, content } : undefined;
}

// specs/tool-name-repair.md#repair
export function registerToolNameRepair(pi: Pick<ExtensionAPI, "on" | "getActiveTools">): void {
  pi.on("message_end", (event) => {
    if (event.message?.role !== "assistant") return;
    if (!event.message.content.some((part) => part.type === "toolCall")) return;
    const message = repairToolNames(event.message, pi.getActiveTools());
    if (message !== undefined) return { message };
  });
}
