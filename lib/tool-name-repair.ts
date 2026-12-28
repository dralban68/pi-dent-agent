import { getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface RepairTools {
  requested: readonly string[];
  targets: readonly string[];
}

function repairedName(name: string, { requested, targets }: RepairTools): string {
  if (requested.includes(name)) return name;
  const lower = name.toLowerCase();
  const matches = targets.filter((target) => target.toLowerCase() === lower);
  return matches.length === 1 ? (matches[0] ?? name) : name;
}

/** The message with its calls' names repaired; `undefined` when none changes (specs/tool-name-repair.md#repair). */
function repairToolNames(
  message: AssistantMessage,
  tools: RepairTools,
): AssistantMessage | undefined {
  let changed = false;
  const content = message.content.map((part) => {
    if (part.type !== "toolCall") return part;
    const name = repairedName(part.name, tools);
    if (name === part.name) return part;
    changed = true;
    return { ...part, name };
  });
  return changed ? { ...message, content } : undefined;
}

/** `cap` gives a child's effective tools (specs/tool-name-repair.md#targets); the main session has none. */
export function registerToolNameRepair(
  pi: Pick<ExtensionAPI, "on">,
  cap?: () => readonly string[] | undefined,
): void {
  let requested: readonly string[] = [];
  // Why: the active tools can already differ here; the transcript declares the request's own.
  pi.on("context_with_system", (event) => {
    requested = getCurrentTools(event.messages).map((tool) => tool.name);
  });
  pi.on("message_end", (event) => {
    if (event.message?.role !== "assistant") return;
    if (!event.message.content.some((part) => part.type === "toolCall")) return;
    const allowed = cap === undefined ? requested : (cap() ?? []);
    const targets = requested.filter((name) => name !== "bash" && allowed.includes(name));
    const message = repairToolNames(event.message, { requested, targets });
    if (message !== undefined) return { message };
  });
}
