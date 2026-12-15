// The session notes a dynamic dispatch's child gets (specs/agent-tool.md#child-session).

const SESSION_NOTE_LINES: readonly (readonly [tools: readonly string[], line: string])[] = [
  [["read"], "Read a file with `read` before editing it, not through `Bash`."],
  [["edit"], "Change files with `edit`; use `write` only for new files and full rewrites."],
  [["Script"], "Run JavaScript or TypeScript with `Script`, never through `Bash`."],
  [
    ["Bash"],
    "Run a long-running command with `Bash` and `background: true`, never with `&` or `nohup`.",
  ],
  [
    ["Bash"],
    "Keep the full log of every `Bash` run, test runs above all: don't cut it with `| tail`, `| head`, `| grep` or `> file`. `Bash` saves all of it to a file the result names; `read` or `rg` that file instead of rerunning the command.",
  ],
  [["Skill"], "Load a `Skill` when the task matches one in `<available_skills>`."],
  [
    // A child that can dispatch an agent needs the transcript it can look back into.
    ["Search", "Agent"],
    "Everything an agent you dispatched ran, printed, or said is in its transcript, not only its final message: `Search` `find` with `session` set to its task ID, or to its session file path for a resumed agent, then `get` the hit by its address. A bare `find` searches this session; use it before redoing work and after a summary replaced earlier turns. Never read session files through `Bash`.",
  ],
  [
    ["Task"],
    "A background task that a tool other than `Agent`, `Script` or `Bash` started can still be running when your session ends; its completion then goes to your caller. When you need its result, call `Task` `wait` with its task ID before your final message.",
  ],
  [
    [],
    "Your final message (after every background task your session waits for has settled) is the result returned to the caller: make it complete, and claim only what you verified.",
  ],
];

/** The session notes of a dynamic dispatch (specs/agent-tool.md#child-session). */
export function sessionNotes(dir: string, tools: readonly string[]): string {
  const lines = [
    `\`PI_DENT_SESSION_DIR\` (${dir}) is this session's own directory, set in your tools' environment. Write temporary files there, never in the project tree.`,
    ...SESSION_NOTE_LINES.filter(([required]) =>
      required.every((tool) => tools.includes(tool)),
    ).map(([, line]) => line),
  ];
  return `Session notes:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}
