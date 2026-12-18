/** The tool's `promptGuidelines` (specs/fleet-tool.md#prompt-guidelines). */
const FLEET_PROMPT_GUIDELINES: readonly string[] = [
  "Change files, run commands, and dispatch agents only in your working folder (your cwd and its worktrees); reading a file outside it, such as a screenshot or a log the user names, is allowed. Never change files or Git state in another session's folder or another repository, even when a task names the path.",
  "To share a file with another session, send its absolute path; when the file may change or disappear (temp, clipboard), copy it under your `$TMPDIR` first and send the copy's path. Read files another session names with `read`.",
  "For work outside your working folder, `Fleet` `list` the sessions and `send` the work to the session whose cwd owns that folder, or `query` it to ask; when no session owns it, ask the user.",
  "Before changing files or Git state that other sessions may share, `Fleet` `list` the sessions of this repository and coordinate with those whose work overlaps.",
];

/** The tool's `promptSnippet` and `promptGuidelines` (specs/fleet-tool.md#prompt-guidelines). */
export function fleetPromptTexts(): { promptSnippet: string; promptGuidelines: string[] } {
  return {
    promptSnippet:
      "List, message, query, or check delivery status across local sessions and your agents",
    promptGuidelines: [...FLEET_PROMPT_GUIDELINES],
  };
}
