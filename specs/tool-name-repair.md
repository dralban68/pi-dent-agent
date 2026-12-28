# Tool name repair specification

This document specifies how a session runs a tool call whose tool name differs from an active
tool's name only in letter case.

## 1. Repair {#repair}

The host compares tool names exactly and answers a call of any other name with an error, without
running a tool. Models mix the host's lowercase names (`read`) with capitalised ones (`Skill`).

- The main session and every child session, a `Fleet` query's included, MUST apply this section to
  each assistant message at its end, before the host looks up the tools of its calls.
- The request tools of a message are the tools declared by the system messages of the model request
  it answers. A later change of the active tools, while the host routes the request to a model or
  while the message streams, MUST NOT affect its repair.
- For each tool call whose name equals no request tool's name, when exactly one
  [repair target](#targets)'s name equals it after both are converted by ECMAScript `toLowerCase`,
  pi-dent MUST replace the call's name with that target's name. The call then runs as a call of
  that tool, with its argument validation and blocks.
- Any other call MUST keep its name; the host answers it as it does any call.
- Repair MUST change nothing else: the call's ID, arguments and provider fields, the order of the
  message's content and its other fields stay as they were.
- The session file and later model requests carry the replaced name. No diagnostic is shown.

## 2. Repair targets {#targets}

The repair targets of a message are its request tools, except that:

- the host's `bash` MUST NOT be one, whether or not it is active
  ([bash-tool.md, suppression of the built-in tool](bash-tool.md#builtin-suppression));
- in a child session, a tool whose exact name is not among the child's effective tools
  ([agent-tool.md, tools](agent-tool.md#tools)) MUST NOT be one, even when the host has activated it.

> Note (non-normative): with `bash` removed from the active tools, a call of `bash` runs as
> `Bash`.

## 3. Specification gaps {#gaps}

- The host draws a call's live card, and reports the call while the message streams, under the name
  the model wrote. The card keeps that name and its renderer after the repair; a session opened
  again from its file shows the replaced name.
- An extension that changes the tool declarations in a `context_with_system` handler changes the
  request tools, when it runs before pi-dent's, though not the tools the host runs.
- A tool name inside a `Script` or `codemode` program is not repaired.
- A name that differs in more than letter case (`load_skill`, `Skill `) is not repaired.
