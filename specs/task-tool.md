# Task tool specification

This document specifies the `Task` tool: the uniform surface for listing, reading output from,
and cancelling tasks owned by the invoking session. The task is owned by [task.md](task.md); the
task row, task registry, and completion notification by [task-registry.md](task-registry.md);
how a task runs, produces output, and cancels is
owned by the tool or API that registered it ([agent-tool.md](agent-tool.md),
[script-tool.md](script-tool.md), [bash-tool.md](bash-tool.md),
[extension-task-api.md](extension-task-api.md)); the usage and time figures
of `list` by [task-ledger.md](task-ledger.md).

## 1. Tool registration surface {#registration}

The extension MUST register the `Task` tool through the host `registerTool` API:

| Field         | Value                                                         |
| ------------- | ------------------------------------------------------------- |
| `name`        | `"Task"`                                                      |
| `label`       | `"Task"`                                                      |
| `renderShell` | `"self"`                                                      |
| `parameters`  | The parameter schema of [parameter schema](#parameter-schema) |

### 1.1 Parameter schema {#parameter-schema}

The parameter schema is a JSON object schema with `type: "object"` and
`additionalProperties: false`:

| Field     | Type                                              | Contract                                                                                                                                                             |
| --------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`  | `"read" \| "kill" \| "list" \| "wait"` (required) | Operation to perform on the session's task registry.                                                                                                                 |
| `taskId`  | string?                                           | Target task ID. Required when `action` is `"read"`, `"kill"`, or `"wait"`; MUST be omitted when `action` is `"list"`.                                                |
| `timeout` | integer?                                          | How long `wait` blocks, in milliseconds, `1` or more; omitted gives `600000`; above `2147483647` imposes no deadline. MUST be omitted when `action` is not `"wait"`. |

The schema gives `taskId` the `pattern` `\S`: at least one character that is not white space.

The host validates the call's arguments against the schema of this section before the tool runs,
and rejects a call whose arguments do not satisfy it ([task.md, task kinds](task.md#task-kinds)). `Task`
registers no task row ([task.md, task kinds](task.md#task-kinds)), so a schema rejection is a tool error
whose text is the host's.

The checks the schema cannot express MUST reject the call as a tool error (`isError: true`)
whose `details` carries the `code` of its row, checked in this order, the first failure
reported:

| Check                                                             | `details.code`      |
| ----------------------------------------------------------------- | ------------------- |
| `taskId` provided when `action` is `"list"`.                      | `invalid-arguments` |
| `taskId` absent when `action` is `"read"`, `"kill"`, or `"wait"`. | `invalid-arguments` |
| `timeout` provided when `action` is not `"wait"`.                 | `invalid-arguments` |
| `taskId` naming no task in the call's task scope.                 | `task-not-found`    |

## 2. Operations {#operations}

Every operation is scoped strictly to the task registry of the invoking session
([task-registry.md, ownership](task-registry.md#ownership)) and, within it, to the call's task scope
([task-registry.md, tags](task-registry.md#tags)). Every operation except the blocking `wait` of
[`wait`](#wait) is non-blocking, except that `list` waits for its task ledger read for at most the
read deadline ([task-ledger.md, concurrent access](task-ledger.md#concurrent-access)).

### 2.1 `read` {#read}

Returns a point-in-time snapshot of `taskId`:

- While `status` is `"running"`: returns the `line` of each progress projection entry, one line each, or
  `(running, no output yet)` when it is empty.
- While `status` is `"interrupted"`: returns the single line
  `(interrupted, resume with Agent resume=<taskId>)` and MUST `consume` the row, so it leaves the
  [task tree widget](task.md#task-tree-widget); consuming does not stop a
  [`resume`](agent-tool.md#resume) from resolving it.
- When `status` is `"completed" | "failed" | "cancelled"`: returns the row's settled result
  text — verbatim while the row carries no `resultPath`; with one, the preview: the first
  10 and last 10 lines of the text (all lines, with no omission line, when it has at
  most 20), each line cut to its first 120 characters (no marker), except on a `bash` row a line
  that is exactly one of the header forms of [bash-tool.md, output capture](bash-tool.md#output-capture), with this
  row's `<resultPath>` and with or without the full-output hint for its task, which is returned
  uncut, and with the hint exactly when the `Full output:` line below would carry it for this row,
  and on a `script` row a line that is exactly a
  `--- tool calls` line of [script-tool.md, result contract](script-tool.md#result-contract), with this row's task ID,
  which is returned whole; one `[... <n> lines omitted ...]` line between
  the groups; and a final `Full output: <resultPath>` line, present exactly when no line of the
  preview is such a header line, and followed, on a `bash` or `script` row whose `orphan` is
  `false`, by ` (or <hint>)` with the full-output hint `<hint>` for the task
  ([search-tool.md, full output](search-tool.md#full-output)).
  A read of a rebuilt row previews its `resultPath` file text
  by this same rule.
  For a rebuilt row ([task-record.md, rebuild](task-record.md#rebuild)): its text is
  the content of the `resultPath` file when it carries one, and otherwise the single line
  `(result not retained; resume with Agent resume=<taskId>)`.
- When a settled row carries no `result` and its preview needs the text of the file at its
  `resultPath` — the row's result spill or output file ([task-registry.md, task row](task-registry.md#task-row)) —
  and that file cannot be read, the call MUST return a tool error whose text is
  `cannot read the result file <resultPath>: <error>`, `<error>` being the `message` of the
  error the read threw, or that error converted to a string when it carries no string
  `message`. The error's `details` carries `code` `result-unreadable` and `detail` the `<error>`
  text. Such a read MUST NOT `consume` the row.
- Every read that is not an error MUST carry `details` `{ action: "read", taskId, status, resultPath?, counts? }`,
  `counts` being the row's `counts` ([task-registry.md, task row](task-registry.md#task-row)), present
  only for an `extension` row that has them.
  A read of a settled row that returns the row's text MUST also `consume` the row.

### 2.2 `kill` {#kill}

Invokes the task row's cancellation handler and MUST `consume` the row, whatever its status:

- If the task is `"running"`, the call requests cancellation and returns immediately with
  `status: "running"`; settlement is asynchronous ([task-registry.md, operations](task-registry.md#operations)).
- If the task has already settled, `kill` is a no-op on its outcome.
- A running row without a cancellation handler is left running.
- The text is `Task <taskId> kill requested (<status>).`, `<status>` being the row's status when
  the call returns.
- `details` MUST carry `{ action: "kill", taskId, status }`.

### 2.3 `list` {#list}

Returns all task rows of the call's task scope in registration order.

- One list line per task: `<taskId> · <status> · <elapsed> · <figures> · <label>`, with
  `<figures> · ` left out when `<figures>` is empty, where:
  - `<elapsed>` is the duration from the row's `startedAt` to its `settledAt`, or to the time of
    the call while it has none, rendered as `<elapsed>` of [task.md, task tree widget](task.md#task-tree-widget).
  - `<label>` is the row's display label ([task-registry.md, task row](task-registry.md#task-row)).
  - `<figures>` is taken from the row's ledger row ([task-ledger.md, ledger row](task-ledger.md#ledger-row)), read once per call after the checks of [tool registration surface](#registration) have passed: for an `agent`
    row, `<turns> <unit> · $<cost>` of its own usage, `<unit>` as in
    [agent-tool.md, usage](agent-tool.md#usage); then, when the ledger row has at least one descendant, `total $<total>` of its
    cumulative usage ([task-ledger.md, derived figures](task-ledger.md#derived-figures)), separated from what precedes
    it by a space, `·`, and a space. `<cost>` and `<total>` are rendered as `<cost>` of
    [agent-tool.md, usage](agent-tool.md#usage). A `script` or `bash` row without a descendant, and
    an `extension` row, have empty `<figures>`.
  - `<figures>` is `no ledger row` for a row that has no ledger row; `ledger unavailable` for
    every row while the task ledger is unusable ([task-ledger.md, failures](task-ledger.md#failures));
    and `ledger busy` for every row when the read was abandoned at the read deadline
    ([task-ledger.md, concurrent access](task-ledger.md#concurrent-access)).
- When the call's task scope is empty, the result is the single line `(no tasks)`, and no ledger read
  is made.
- `details` MUST carry
  `{ action: "list", ledger, tasks: Array<{ taskId, status, label, resultPath?, durationMs, usage?, total?, descendantMs?, toolCalls? }> }`:
  - `label` is the row's display label ([task-registry.md, task row](task-registry.md#task-row)).
  - `ledger` is `"ok"`, `"unavailable"`, or `"busy"`, as above; absent when no ledger read is
    made.
  - `durationMs` is the duration of `<elapsed>` in milliseconds.
  - `usage` is the ledger row's own usage, `total` its cumulative usage, and `descendantMs` its
    descendant time in milliseconds ([task-ledger.md, derived figures](task-ledger.md#derived-figures)), each a
    present field only when `ledger` is `"ok"` and the row has a ledger row; a usage sum is the
    object `{ input, output, cacheRead, cacheWrite, cost, turns }`.
  - `toolCalls` is the ledger row's own tool-call count ([task-ledger.md, derived figures](task-ledger.md#derived-figures)), present only when `ledger` is `"ok"`, the row has a ledger row, and that ledger
    row has one; absent, never `0`, for a `bash` or `extension` row.

Example: `a1b2c3d4 · completed · 2m05s · 12 turns · $0.042 · total $0.118 · reviewer — Review the diff`.

### 2.4 `wait` {#wait}

Blocks until `taskId` is no longer `running` and returns what a `read` of the row returns at
that moment ([`read`](#read)), including that section's consuming rule and result-file error; every
wait that is not an error MUST carry `details` `{ action: "wait", taskId, status, resultPath?, counts? }`,
`counts` as in [`read`](#read).

- The wait begins when the checks of [tool registration surface](#registration) have passed, and its deadline is the `timeout`
  of [parameter schema](#parameter-schema), that section's default when it is omitted, counted from the moment the wait
  begins. A row that is not `running` when the wait begins returns without waiting. When the
  deadline expires first, the call returns a tool error (`isError: true`) whose text is verbatim
  `Task <taskId> still running after <timeout>ms`, `<timeout>` being the wait's effective timeout
  in milliseconds, and whose `details` carries `code` `timed-out`; the row is left as it was,
  unconsumed, its completion notification unaffected.
- A tool-call signal that aborts the call ends the wait; the call returns the host's abort
  result, and the row is left as a deadline expiry leaves it.

### 2.5 Rendering {#rendering}

- The collapsed view of the result shows the first 10 lines of the result text, split at line feeds,
  after the agent-directory substitution of [agent-tool.md, child session](agent-tool.md#child-session).
  Each shown line is one terminal line: it is truncated to the terminal width at render time, with
  `truncateToWidth` of `@earendil-works/pi-tui`, and so fills the width without wrapping. When the
  text has more lines, the line `... (<n> more lines, ctrl+o to expand)` follows them in the same
  colours, `<n>` being the count of lines not shown, also truncated to the width.
- The expanded view shows every line, wrapped to the terminal width.
- The width truncation of the collapsed view changes only what is drawn; the text returned to the
  model is not truncated by width.

## 3. Specification gaps {#gaps}

- A `wait` whose result cannot be built once the task settles answers an uncoded tool error with
  the thrown message ([wait](#wait)); no input that reaches it is known.
- Whether the host, when it validates against the schema of [parameter schema](#parameter-schema), first coerces an
  argument to the type the schema names, and so whether a convertible value of the wrong type is
  admitted rather than rejected as a schema rejection, is the host's.
- The error text returned for the tool errors of [tool registration surface](#registration) is
  unspecified, as are the `details` of the result the abort of [`wait`](#wait) returns.
- The `renderResult` output other than the agent-directory substitution of
  [agent-tool.md, child session](agent-tool.md#child-session) and the rendering of
  [rendering](#rendering), is unspecified.
- The wait deadline of [`wait`](#wait) uses a host timer; delays in servicing it, and in waking the
  call after the row stops running, have no specified upper bound.
