# Task registry specification

This document specifies the task registry: the per-session and per-`Fleet`-query store of task
rows, its operations, ordering, settlement, completion notification, interrupted notification,
nesting, and registry changes. Task kinds, status meaning, and the task tree are owned by
[task.md](task.md); the inspection surface by [task-tool.md](task-tool.md).

## 1. Ownership {#ownership}

- A main session MUST own exactly one live task registry at a time, created by pi-dent's
  `session_start` handler for the session; until that handler has created it, the session has no
  task registry. A
  child session MUST own exactly one while an attempt runs in it, created for that attempt
  ([nesting](#nesting)). A task registry is kept in extension memory and never persisted; the task ledger
  ([task-ledger.md](task-ledger.md)) keeps a history of its rows.
- `Agent`, `Script`, and `Bash` MUST register into the task registry of the invoking session; `Task`
  MUST operate only on it. A `register` request of the extension task API registers into the task
  registry of its registering session ([extension-task-api.md, event buses](extension-task-api.md#buses)).
- A main session's task registry is live from its creation until its session ends or a reload;
  the session continuing after a reload gets a new task registry. A child session's is live from
  its creation until its attempt ends ([nesting](#nesting)). Registering into a task registry that is not
  live MUST fail the invocation as a tool error whose text is
  `<Tool> error: task registry is not live: the owning session has ended`, `<Tool>` being `Agent`,
  `Script`, or `Bash`. The tool error carries `code` `registry-not-live`: `Agent` carries it as a
  `failureCode` ([agent-tool.md, result contract](agent-tool.md#result-contract)); `Bash` and
  `Script` carry it as `details.code` ([bash-tool.md, timeout and delivery](bash-tool.md#timeout-delivery),
  [script-tool.md, timeout and delivery](script-tool.md#timeout-delivery)).
- A `Fleet` query dispatch ([fleet-tool.md, action `query`](fleet-tool.md#query)) MUST register its row
  (`kind` `agent`, `background` `false`) in a task registry of its own, attached to no row; its
  task-tree membership follows [task.md, task tree](task.md#task-tree).
  That task registry MUST end when the dispatch settles, when the target session ends, or on
  reload ([registry end and adoption](#registry-end)); a running row is then cancelled.

## 2. Task row {#task-row}

| Field         | Type                                                                   | Contract                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taskId`      | string                                                                 | Task ID: 8 lowercase hexadecimal characters, unique among the rows of every task registry of one process, a `Fleet` query dispatch's registry included, adopted rows included.                                                                                                                                                                                   |
| `kind`        | `"agent" \| "script" \| "bash" \| "extension"`                         | Task kind ([task.md, task kinds](task.md#task-kinds)).                                                                                                                                                                                                                                                                                                           |
| `background`  | boolean                                                                | `true` for background delivery, `false` for foreground delivery and for a `Fleet` query row.                                                                                                                                                                                                                                                                     |
| `cohort`      | string                                                                 | Cohort ID ([cohorts and completion notification](#cohorts)).                                                                                                                                                                                                                                                                                                     |
| `label`       | string                                                                 | Initial value set at `register`; replaced by `amend`.                                                                                                                                                                                                                                                                                                            |
| `tags`        | object                                                                 | Tags of the row ([tags](#tags)), an object mapping each key to its value; `{}` when it has none.                                                                                                                                                                                                                                                                 |
| `status`      | `"running" \| "completed" \| "failed" \| "cancelled" \| "interrupted"` | `running` at registration; the terminal values are per [task.md, lifecycle](task.md#lifecycle).                                                                                                                                                                                                                                                                  |
| `startedAt`   | number                                                                 | Registration time, milliseconds since the Unix epoch.                                                                                                                                                                                                                                                                                                            |
| `settledAt`   | number?                                                                | Settlement time, milliseconds since the Unix epoch; present once settled.                                                                                                                                                                                                                                                                                        |
| `resultPath`  | string?                                                                | The task's result spill or output file ([agent-tool.md, result contract](agent-tool.md#result-contract); [script-tool.md, timeout and delivery](script-tool.md#timeout-delivery); [bash-tool.md, output capture](bash-tool.md#output-capture); [extension-task-api.md, settlement](extension-task-api.md#settlement)), set by the owning contract at settlement. |
| `progress`    | `Array<{ at: number; line: string }>`                                  | Progress projection entries, in append order; at most the latest 1000, the progress cap. `at` is the append time, milliseconds since the Unix epoch.                                                                                                                                                                                                             |
| `result`      | string?                                                                | The full settled result text; present once settled and not `interrupted`, except that a rebuilt row carries none ([task-record.md, rebuild](task-record.md#rebuild)).                                                                                                                                                                                            |
| `consumed`    | boolean                                                                | Whether the completion is consumed ([cohorts and completion notification](#cohorts)).                                                                                                                                                                                                                                                                            |
| `orphan`      | boolean                                                                | `false` at registration; `true` once adopted ([registry end and adoption](#registry-end)).                                                                                                                                                                                                                                                                       |
| `cancel`      | cancellation handler?                                                  | Set by the owning contract; present while running.                                                                                                                                                                                                                                                                                                               |
| `browserKill` | boolean                                                                | `false` at registration; `true` once a cancel is a browser kill ([task-browser.md, kill key](task-browser.md#kill-key)).                                                                                                                                                                                                                                         |

A row carries the common fields above plus exactly the kind-specific fields of its task kind:

| Task kind   | Field           | Type           | Contract                                                                                                                                                                                                                   |
| ----------- | --------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`     | `model`         | string?        | Canonical serialization ([model-string.md, canonical serialization](model-string.md#serialization)) of the dispatch plan's model; set by the owning contract.                                                              |
| `agent`     | `agent`         | string?        | Agent identity of the dispatch; set by the owning contract.                                                                                                                                                                |
| `agent`     | `task`          | string?        | Task text of the dispatch; set by the owning contract.                                                                                                                                                                     |
| `agent`     | `sessionPath`   | string?        | Session file of the current attempt's child session; set by the owning contract.                                                                                                                                           |
| `agent`     | `usage`         | usage sum?     | The usage sum of the dispatch ([agent-tool.md, usage](agent-tool.md#usage)); absent until its first assistant message ends, and on a rebuilt row.                                                                          |
| `agent`     | `toolCalls`     | number?        | The number of tool calls of the assistant messages added to `usage` ([agent-tool.md, usage](agent-tool.md#usage)); `0` at `register`; absent on a rebuilt row.                                                             |
| `agent`     | `context`       | object?        | The context occupancy of the dispatch, `{ used, capacity }`, both numbers ([agent-tool.md, usage](agent-tool.md#usage)); absent before the first measurement.                                                              |
| `agent`     | `streamedChars` | number         | The characters streamed so far of the assistant message in progress ([agent-tool.md, usage](agent-tool.md#usage)); `0` at `register` and while none streams. Not replaced by `amend`; its change is not a registry change. |
| `agent`     | `children`      | task registry? | Attached task registry ([nesting](#nesting)).                                                                                                                                                                              |
| `script`    | `code`          | string         | The script source of the call: the inline `code`, or the plugin script file's content; set by the owning contract ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery)).                               |
| `script`    | `toolCalls`     | number         | The number of nested calls the run has started ([script-tool.md, tool log](script-tool.md#tool-log)); `0` at `register`.                                                                                                   |
| `bash`      | `command`       | string         | The command text of the call, unchanged; set by the owning contract.                                                                                                                                                       |
| `extension` | `extension`     | string         | The name of the extension that registered the row ([extension-task-api.md, `register`](extension-task-api.md#register)).                                                                                                   |
| `extension` | `key`           | string?        | The row's job key, when its request gave one ([extension-task-api.md, `register`](extension-task-api.md#register)).                                                                                                        |
| `extension` | `usage`         | usage sum?     | The usage sum of the model completions of the row's extension job, on the job's first row only ([extension-task-api.md, model completion](extension-task-api.md#complete)); absent until the first of them ends.           |
| `extension` | `counts`        | object?        | The counts of the row's extension job ([extension-task-api.md, progress](extension-task-api.md#progress)); absent while the job has none.                                                                                  |

The display label of a task row is the first line of `label` with ANSI escape sequences and
control characters removed. Every surface that shows a task row's label MUST render the display
label, never the raw `label`.

Rows MUST be kept in registration order and MUST NOT be removed while the task registry
exists; `end` moves running and unconsumed rows out by adoption ([registry end and adoption](#registry-end)).

### 2.1 Tags {#tags}

A tag is a key and a value, both strings. A task row holds at most one tag per key.

- A key MUST match `^[a-z][a-z0-9]*([.-][a-z0-9]+)*$` and MUST be at most 64 characters. A value
  is kept verbatim. Comparisons use the strings without normalization or case folding.
- A key that starts with `dent.` is a host tag. Only pi-dent sets host tags: a tool parameter,
  script binding, manifest key, configuration key or extension event MUST NOT set, change or
  remove one.
- `register` sets the row's `tags`; no operation changes them afterwards: `amend`, `settle` and
  adoption keep them ([operations](#operations)). Apart from the task scope below, a tag has no
  effect on execution, cancellation, ownership, delivery or cost.
- The task scope of a tool call that carries host tags is the task rows of its task registry whose
  `dent.plugin` and `dent.root` both equal the call's; that of any other tool call is every task row
  of its task registry. `Task` ([task-tool.md, operations](task-tool.md#operations)) and the `resume`
  of `Agent` ([agent-tool.md, continuation](agent-tool.md#resume)) reach only rows of their call's
  task scope. `dent.script` and `dent.ui` do not take part, so a plugin reaches the tasks of its
  earlier plugin UI calls.

> Note (non-normative): a task scope keeps plugins from acting on each other's tasks by mistake. It
> is no protection from hostile code, which runs with the session's own privileges.

- A task row whose task has a parent row takes every tag of that parent row's task row
  ([task-ledger.md, parent row](task-ledger.md#parent-row), rules 1 and 2), whether or not the
  task ledger is usable, so a task nested at any depth under a tagged task carries that task's
  tags. A task row without one takes the host tags of the plugin UI call whose tool call
  registers it ([plugin-ui.md, tool functions](plugin-ui.md#tool-functions)), or none.
- A `resume` dispatch is a new row and takes its tags by these rules, not from the row it
  continues. A rebuilt row takes the tags of its task record
  ([task-record.md, rebuild](task-record.md#rebuild)).
- Tags appear in the task feed and the task detail feed ([task.md, task feed](task.md#task-feed),
  [task.md, task detail feed](task.md#task-detail-feed)), in the task record
  ([task-record.md, format](task-record.md#format)) and in the task ledger
  ([task-ledger.md, ledger tag row](task-ledger.md#tag-row)), and in no other surface.

## 3. Operations {#operations}

| Operation   | Contract                                                                                                                                                                                                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register`  | Appends a `running` row with a fresh `taskId`, the `label` given by the owning contract, `startedAt`, empty `progress`, `tags` per [tags](#tags), and `consumed` per [cohorts and completion notification](#cohorts); returns it. MUST precede execution of the invocation.                                      |
| `insert`    | Appends unchanged a row built by a rebuild ([task-record.md, rebuild](task-record.md#rebuild)); the row counts as registered at insertion.                                                                                                                                                                       |
| `settle`    | Sets `status` (terminal), `result`, `resultPath?`, and `settledAt`; clears `cancel` and `children`; sets an `agent` row's `streamedChars` to `0`. A no-op on a settled row.                                                                                                                                      |
| `progress`  | Appends one entry, `at` set to now, to `progress`, dropping the oldest entry beyond the progress cap of [task row](#task-row). A no-op on a settled row.                                                                                                                                                         |
| `consume`   | Sets `consumed` to `true`.                                                                                                                                                                                                                                                                                       |
| `cancel`    | Sets `browserKill` when the cancel is a browser kill ([task-browser.md, kill key](task-browser.md#kill-key)), then invokes the row's cancellation handler when `running`; a no-op on a settled row. Settlement remains the owning contract's and asynchronous: `cancelled` unless another outcome commits first. |
| `cancelAll` | Invokes `cancel` on every running row, not as a browser kill.                                                                                                                                                                                                                                                    |
| `attach`    | Sets or replaces `children` of a running `agent` row ([nesting](#nesting)); the row's task registry becomes the attaching task registry of the attached one.                                                                                                                                                     |
| `amend`     | Replaces `label` and kind-specific fields other than `children` and `streamedChars` of a running row; a no-op on a settled row. `tags` are never replaced ([tags](#tags)).                                                                                                                                       |
| `end`       | Stops the task registry from being live; adopts every running and every unconsumed row into the nearest live attaching task registry ([registry end and adoption](#registry-end)); `cancelAll`, reporting the results no one takes over, when none exists.                                                       |
| `get`       | Returns the row with a given `taskId`, or none.                                                                                                                                                                                                                                                                  |
| `list`      | Returns every row in registration order.                                                                                                                                                                                                                                                                         |
| `subscribe` | Registers a listener for registry changes ([registry changes](#registry-changes)); returns an unsubscribe handle.                                                                                                                                                                                                |

`settle` is the only operation that changes `status`, and it MUST change it at most once: the
first committed outcome is preserved.

## 4. Registry end and adoption {#registry-end}

- `end` stops the task registry from being live; on a task registry that is not live it is a
  no-op. Every running row and every unconsumed row is adopted: it moves, in registration order,
  into the nearest live task registry among its own attaching task registry,
  that registry's attaching task registry, and so on, keeping `taskId`, `cohort`, and
  `consumed`, marked `orphan`, appended after the adopting registry's existing rows. An adopted row
  counts as registered at adoption. With no live task registry among them, `end` MUST `cancelAll`
  instead. A row of a main session's task registry that has a task record
  ([task-record.md, lifecycle](task-record.md#lifecycle)) and was not adopted into it is left out of
  what follows: the next start of the session rebuilds it from that record, a running one as
  `interrupted` and resumable ([task-record.md, rebuild](task-record.md#rebuild)), so no result of
  it is lost. The record of a row of a child session's task registry, or of a row adopted from one,
  lies in a child session's agent directory, which the rebuild never reads, so such a row is not
  left out. Every other row running or settled and unconsumed at that moment has its
  result delivered to no one: when at least one such row exists, `end` MUST report one `warning`
  through the reporter [cohorts and completion notification](#cohorts) gives the task registry,
  with the text `pi-dent: task results were not delivered: no live session to take over ` followed
  by those rows' task IDs in registration order, separated by `, `. A task registry with no
  reporter reports nothing. A `Fleet` query dispatch's task registry and the task registry of that
  dispatch's attempt ([nesting](#nesting)) have none, so an `end` of either reports nothing.
  Consumed settled rows stay in the ended task registry.
- An adopted `agent` row keeps its `children`; the adopting registry becomes their attaching
  task registry.
- When the owning session ends — replacement, close, or host shutdown — or on reload, its task
  registry MUST `end`.
- Adoption is a registry change of the adopting registry. `settle` and `progress` on an adopted
  row are registry changes of the adopting registry; the completion notification of its cohort is
  governed by the adopting registry ([cohorts and completion notification](#cohorts)).

## 5. Cohorts and completion notification {#cohorts}

A summary line of a task row is `<taskId> · <status> · <label>`, `<label>` being the display
label ([task row](#task-row)); the completion and interrupted notifications use it.

- Every row registered from one assistant message MUST carry that message's first tool-call ID
  as its cohort ID; a registration with no originating assistant message MUST get a fresh
  unique cohort ID.
- `register` MUST set `consumed` to `true` for a foreground row and to `false` for a background
  row. A pre-start rejection MUST be consumed before it settles.
- The first time `settle` or adoption leaves no running row in a cohort, every unconsumed background
  row of the cohort whose status is `completed`, `failed`, or `cancelled` MUST be listed, one
  summary line per row, in registration order, after the line `Background tasks settled:`,
  as one completion notification;
  a row whose `orphan` is `true` MUST have its line followed by ` · adopted from a child session`,
  and a row whose `browserKill` is `true` and whose `status` is `cancelled` MUST have its line
  followed, after that text when both apply, by ` · killed by the user from the task browser`; no
  message is sent when no row is unconsumed. A row already `consumed` is never consumed or listed
  by a notification again. A cohort produces no further completion notification until `register` of a
  background row into it re-opens it.
- The rows a completion notification lists MUST be consumed only once the host has accepted
  the message, and the cohort counts as notified only then. When the session's task registry has
  no host, or the host's send throws, the rows MUST stay unconsumed and the cohort MUST stay
  unnotified, so the next `settle` or adoption that leaves no running row in it lists them
  again.
- A completion or interrupted notification the host refuses, or that has no host, MUST be
  reported as one `warning` with the text
  `pi-dent: task notification was not delivered: <error>`, at most once per cohort for a
  completion notification and once for the interrupted notification, and the rows it lists stay
  unconsumed. A main session's task registry reports it through the host UI of its boot window;
  a child session's task registry reports it through the warning channel of the dispatching
  session ([agent-tool.md, tools](agent-tool.md#tools)).
- A session's task registry sends a completion notification into that session's conversation
  through the host `sendMessage` API with `customType` `"pi-dent-tasks"`, `display: true`,
  `deliverAs: "followUp"`, and `triggerTurn: true`. A `Fleet` query dispatch's task registry, the
  task registry of that dispatch's attempt ([nesting](#nesting)), and a task registry that is not
  live MUST send none and report no notification failure.
- After a rebuild ([task-record.md, rebuild](task-record.md#rebuild)), the session's task registry MUST
  send one interrupted notification when the rebuild inserted one or more `interrupted` rows: a
  message listing those rows in registration order, one summary line per row, after the line
  `Interrupted tasks (resume with Agent resume=<taskId>):` (`<taskId>` literally), through the same
  `sendMessage` call shape as the completion notification. It MUST list only the rows the current
  rebuild inserted, never a row an earlier rebuild inserted into the same task registry. The
  interrupted notification MUST NOT consume the rows.
- The host message of an interrupted notification MUST carry `details` `{ token }`, `token` an integer
  drawn at random from 0 to 2^48 - 2 inclusive for each notification, so that one sent before a reload
  does not match a later one; the message is recognised by its
  `customType` and that token, never by its text.
- An interrupted notification is answered when, after its message entered the main session's
  conversation, an agent run of that session settles, the host's own retries and compaction
  included, that was not aborted and whose last assistant message has a `stopReason` other than
  `error`, `aborted` and `length`. A run that settles otherwise, or without an assistant message,
  leaves it unanswered, and a later run can answer it. All notifications one settlement answers are
  one registry change. A notification the host did not accept is
  never answered. Answering MUST change no field of the rows it lists and no task record: they stay
  listed by `Task` `list` and resumable, and a rebuild in a later boot window inserts and notifies
  them again.
- A `Task` `read` or `kill` follows [task-tool.md, operations](task-tool.md#operations). A browser kill follows
  [task-browser.md, kill key](task-browser.md#kill-key).

## 6. Nesting {#nesting}

- While an `agent` row's attempt runs, its `children` MUST be the task registry of that
  attempt's child session, which attaches to the row's task registry; each attempt attaches its
  own. Recovery attempts replace it.
- When an attempt ends, the attempt's task registry ends and adopts per [registry end and adoption](#registry-end) before the next
  attempt attaches. Which running rows an attempt that ends normally can still hold is
  [agent-tool.md, child session](agent-tool.md#child-session)'s; they and its unconsumed rows are
  adopted.
- `script`, `bash`, and `extension` rows MUST NOT have `children`.

## 7. Registry changes {#registry-changes}

A registry change is any `register`, `insert`, `settle`, `progress`, `amend`, `attach`, a `consume` that
changes `consumed`, the consumption of the rows a completion notification lists
([cohorts and completion notification](#cohorts)), the answering of interrupted notifications by one settlement
([cohorts and completion notification](#cohorts)), or adoption, and any registry change in an
attached `children` task registry, recursively. Each listener MUST
be called synchronously once per registry change, after the change is applied. A throwing
listener MUST NOT affect the operation or other listeners. Its exception MUST be reported as one
`warning` through the reporter [cohorts and completion notification](#cohorts) gives the task
registry that holds the listener, with the text `task registry listener failed: <error>`, `<error>`
the exception's message, or its string form when it is not an `Error`; a task registry with no
reporter reports it nowhere. When that reporter throws, the registry MUST write `pi-dent: <text>` to
the process standard error instead, `<text>` the warning's text, and the remaining listeners MUST
still run.

A surface that renders task rows MUST request a redraw from the current rows within 1000 ms of
every registry change, and at least every 1000 ms while a row of its content is running, so that
the shown duration and `streamedChars` advance. One redraw may cover several changes. It MUST NOT
run a refresh timer while no row of its content is running.

## 8. Specification gaps {#gaps}

- No rule removes from the task registry an interrupted row that no `Task` `read`, `wait` or `kill`
  and no `resume` of its session file acts on: `Task` `list` shows it for the session's whole life.
- A host send into a child session can fail after it was accepted: the host's message call returns
  before the message is enqueued, so [cohorts and completion notification](#cohorts)'s acceptance rule cannot make the asynchronous
  refusal of that call leave the rows unconsumed.
- Whether task IDs are unique across reloads of one process and the task records retained in the
  agent directory is unspecified.
