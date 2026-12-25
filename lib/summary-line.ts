import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SUMMARY_LINE =
  "Earlier messages and tool results are hidden, not lost. Before you say a detail is unknown, guess it, or redo work, look it up with `SessionSearch` `find`, then `get`.";

// specs/search-tool.md#summary-line. Why: the host clones the messages for each request, and a
// returned list would make it merge every system message into one, breaking the cached prefix.
export function registerSummaryLine(pi: ExtensionAPI): void {
  pi.on("context", (event) => {
    if (!pi.getActiveTools().includes("SessionSearch")) return;
    for (const message of event.messages) {
      if (message.role !== "compactionSummary" || message.summary.endsWith(SUMMARY_LINE)) continue;
      message.summary += `\n\n${SUMMARY_LINE}`;
    }
  });
}
