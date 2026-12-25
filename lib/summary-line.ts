import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SUMMARY_LINE =
  "Earlier messages and tool results are hidden, not lost. Before you say a detail is unknown, guess it, or redo work, look it up with `SessionSearch` `find`, then `get`.";

// specs/search-tool.md#summary-line
export function registerSummaryLine(pi: ExtensionAPI): void {
  pi.on("context", (event) => {
    if (!event.messages.some((message) => message.role === "compactionSummary")) return;
    if (!pi.getActiveTools().includes("SessionSearch")) return;
    return {
      messages: event.messages.map((message) =>
        message.role === "compactionSummary"
          ? { ...message, summary: `${message.summary}\n\n${SUMMARY_LINE}` }
          : message,
      ),
    };
  });
}
