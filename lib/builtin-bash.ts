import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** specs/bash-tool.md#builtin-suppression: the block reason for a built-in `bash` call. */
const BASH_BLOCKED_REASON = "The `bash` tool is disabled: use `Bash`.";

/** specs/bash-tool.md#builtin-suppression: the warning of a selection with no shell tool. */
const NO_SHELL_NOTICE =
  "pi-dent: the tool selection names `bash`, which is disabled, and omits `Bash`: the session has no shell tool";

/**
 * specs/bash-tool.md#builtin-suppression: every session_start deactivates the built-in `bash`,
 * and a selection that still names it while omitting `Bash` leaves the session
 * without a shell tool.
 */
export function deactivateBuiltinBash(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const active = pi.getActiveTools();
  pi.setActiveTools(active.filter((name) => name !== "bash"));
  if (!active.includes("bash")) return;
  if (pi.getAllTools().some((tool) => tool.name === "Bash")) return;
  ctx.ui.notify(NO_SHELL_NOTICE, "warning");
}

// specs/bash-tool.md#builtin-suppression
export function blockBuiltinBash(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return;
    return { block: true, reason: BASH_BLOCKED_REASON };
  });
}
