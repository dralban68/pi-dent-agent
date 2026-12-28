# Tool name repair specification

This document specifies how a session runs a tool call whose tool name differs from an active
tool's name only in letter case.

## 1. Repair {#repair}

The host compares tool names exactly and answers a call of any other name with an error, without
running a tool. Models mix the host's lowercase names (`read`) with capitalised ones (`Skill`).

- The main session and every child session, a `Fleet` query's included, MUST apply this section to
  each assistant message at its end, before the host looks up the tools of its calls.
- For each tool call of the message whose name equals no active tool's name, when exactly one
  active tool's name equals it after both are converted by ECMAScript `toLowerCase`, pi-dent MUST
  replace the call's name with that tool's name. The call then runs as a call of that tool: the
  argument validation, blocks and rendering of that tool apply.
- A call whose name equals an active tool's name, matches no active tool, or matches more than one
  MUST keep its name; the host answers it as it does any call.
- Repair MUST change nothing else: the call's ID and arguments, the order of the message's content
  and its other fields stay as they were.
- The session file and later model requests carry the replaced name. No diagnostic is shown.
- An inactive tool is never a match, so repair gives a session no tool it lacks.

> Note (non-normative): with the host's `bash` removed from the active tools
> ([bash-tool.md, suppression of the built-in tool](bash-tool.md#builtin-suppression)), a call of
> `bash` runs as `Bash`.

## 2. Specification gaps {#gaps}

- While the message streams, before its end, the host shows and reports the name the model wrote.
- A tool name inside a `Script` or `codemode` program is not repaired.
- A name that differs in more than letter case (`load_skill`, `Skill `) is not repaired.
