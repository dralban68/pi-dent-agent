# `Schedule` tool specification

This document specifies the `Schedule` tool: the surface through which a main session schedules
a message to be inserted into its own conversation at a later due time, once or repeatedly, and
lists and cancels its pending schedules. The extension MUST register the tool in the main session
through the host `registerTool` API with `name` and `label` `"Schedule"`. A schedule is not a
task: `Schedule` registers no task row ([task.md, task kinds](task.md#task-kinds)), and `Task` neither lists
nor cancels schedules. A schedule is not a `Fleet` message: it is never written to the local
session store ([session-store.md](session-store.md)) and has no `messageId`; it is saved in the
session file ([saved schedules](#saved-schedules)).

## 1. Tool surface {#tool-surface}

The tool `description` MUST be exactly:

```text
Insert a message into this same session when it is due: queued as a follow-up when an agent run is in progress, else starting one. A schedule fires once unless `everySeconds` makes it repeat; a repeating schedule ends at its `count` or on `cancel`. Pending schedules are saved with the session; when it is reopened they are held, and do not fire until the user or the host application resumes them. `create` one with `message` and one of `delaySeconds`, `at`, or `everySeconds` (with optional `count`), `list` this session's pending schedules, or `cancel` one by `scheduleId`.
```

### 1.1 Parameter schema {#parameter-schema}

The parameter schema is a JSON object schema with `type: "object"` and
`additionalProperties: false`, with one required field, `action`; every other field is optional in
the schema and admits `null` beside the type in the table, and each action accepts only its fields
below.

| Field          | Type                             | Actions  | Contract                                                                                                                |
| -------------- | -------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `action`       | `"create" \| "list" \| "cancel"` | all      | The operation to perform.                                                                                               |
| `message`      | string? \| null                  | `create` | Required for `create`. The text to insert, kept verbatim.                                                               |
| `delaySeconds` | number? \| null                  | `create` | First due time as a delay from the call, in seconds.                                                                    |
| `at`           | string? \| null                  | `create` | First due time as an absolute instant ([time values](#time-values)).                                                    |
| `everySeconds` | number? \| null                  | `create` | Makes the schedule repeating: the interval between due times, in seconds ([repeating schedules](#repeating-schedules)). |
| `count`        | number? \| null                  | `create` | With `everySeconds` only: the number of occurrences after which the schedule ends.                                      |
| `scheduleId`   | string? \| null                  | `cancel` | Required for `cancel`. The schedule ID returned by `create`.                                                            |

The host validates arguments against the parameter schema before execution and rejects a
violation with its own error text; the checks of [validation](#validation) run at execution time. A field
whose value is `null` counts as absent. A positive integer is a number for which ECMAScript
`Number.isInteger` holds and which is at least 1.

### 1.2 Validation {#validation}

Execution-time validation MUST reject the call as a tool error (`isError: true`) whose text is
the error text of the first failing check, in this order, and MUST leave the pending schedules
unchanged:

| #   | Check                                                                                                                                             | Error text                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1   | A field other than `action` that the action does not accept is present (first such field in table order of [parameter schema](#parameter-schema)) | `<field> is not valid for action <action>`                 |
| 2   | `create`: `message` is absent or empty after trimming                                                                                             | `message must be a non-empty string`                       |
| 3   | `create`: both `delaySeconds` and `at` are present                                                                                                | `create accepts at most one of delaySeconds or at`         |
| 4   | `create`: none of `delaySeconds`, `at`, and `everySeconds` is present                                                                             | `create requires delaySeconds, at, or everySeconds`        |
| 5   | `create`: `delaySeconds` is present and not a positive integer                                                                                    | `delaySeconds must be a positive integer`                  |
| 6   | `create`: `at` is present and not a date-time of [time values](#time-values)                                                                      | `at must be an RFC 3339 date-time with a time-zone offset` |
| 7   | `create`: `everySeconds` is present and not a positive integer                                                                                    | `everySeconds must be a positive integer`                  |
| 8   | `create`: `count` is present and `everySeconds` is absent                                                                                         | `count requires everySeconds`                              |
| 9   | `create`: `count` is present and not a positive integer                                                                                           | `count must be a positive integer`                         |
| 10  | `create`: the first `dueAt` ([schedule](#schedule)) is greater than 8640000000000000                                                              | `due time is not representable`                            |
| 11  | `cancel`: `scheduleId` is absent or empty after trimming                                                                                          | `scheduleId must be a non-empty string`                    |
| 12  | `cancel`: the trimmed `scheduleId` names no pending schedule of the session                                                                       | `no pending schedule "<scheduleId>"`                       |

`<field>` and `<action>` are the field name and the action value; `<scheduleId>` is the trimmed
value. A `scheduleId` that names a schedule that has ended or belongs to another session fails
check 12.

> Note (non-normative): 8640000000000000 ms after the Unix epoch is the latest instant an
> ECMAScript `Date` represents.

### 1.3 Activation {#activation}

At every `session_start`, before the session's first model request, the extension MUST:

- in an agent session ([session-tool.md, session kind](session-tool.md#session-kind)), remove `Schedule` from the
  session's active tool set through the host's active-tool API, leaving every other tool's activity
  unchanged, so that the tool is not declared to the model;
- in a user session, leave the tool's activity as the host set it.

A call that reaches an agent session all the same — the tool made active again by the user or
another extension — MUST fail as a tool error (`isError: true`) with the text
`Schedule is unavailable: this is an agent session with no user input.`, before validation and
leaving pending schedules unchanged.

Between a session's `session_shutdown` and its next `session_start`, a call for that session MUST
fail as a tool error with the text `Schedule is unavailable: the session is closing.`, before
validation, and MUST change nothing.

## 2. Schedules {#schedules}

### 2.1 Schedule {#schedule}

A schedule is held by the session whose `Schedule` call created it and carries:

| Field          | Contract                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduleId`   | 8 lowercase hexadecimal digits, unique among the schedules created in the process.                                                     |
| `message`      | The `message` argument verbatim.                                                                                                       |
| `createdAt`    | The time the `create` call executed, milliseconds since the Unix epoch.                                                                |
| `dueAt`        | The next due time, milliseconds since the Unix epoch; first value below, later values per [repeating schedules](#repeating-schedules). |
| `everySeconds` | The `everySeconds` argument; absent for a one-off schedule.                                                                            |
| `count`        | The `count` argument; absent when not given.                                                                                           |
| `occurrences`  | The number of times the schedule has fired; `0` at `create`.                                                                           |
| `queued`       | Whether an occurrence of the schedule is queued ([insertion](#insertion)); `false` at `create`.                                        |
| `held`         | Whether the schedule is held ([held schedules](#held-schedules)); `false` at `create`. A schedule that is not held is armed.           |

The first `dueAt` is `createdAt + delaySeconds × 1000` with `delaySeconds`; the later of the `at`
instant and `createdAt` with `at`; otherwise `createdAt + everySeconds × 1000`. An `at` earlier
than the call therefore makes the schedule due at once.

A schedule is pending from `create` until it ends: a one-off schedule ends when it fires, a
repeating schedule per [repeating schedules](#repeating-schedules), and any schedule on `cancel` ([`cancel`](#cancel)). Pending schedules are ordered by ascending `dueAt`, ties by creation
order.

### 2.2 Time values {#time-values}

A date-time of this section is a string that matches the `date-time` production of [RFC 3339],
Section 5.6, names a valid calendar date ([RFC 3339], Section 5.7), and has a second value below
`60`. `T` and `Z` are accepted in either case; the offset `-00:00` denotes UTC. Fractional seconds
are truncated to whole milliseconds.

A local time stamp renders an instant, in whole seconds rounded down, as
`YYYY-MM-DDTHH:MM:SS±HH:MM`: the date and 24-hour time in the local zone, the year in at least
four digits, followed by its local offset, both per [billing.md, billing text](billing.md#billing-text). Every time
in the tool's text, the scheduled message, and the schedule status line is a local time stamp.

### 2.3 Repeating schedules {#repeating-schedules}

A schedule created with `everySeconds` is a repeating schedule; `e` below is
`everySeconds × 1000`. Each firing of a repeating schedule, and each skip ([checks](#checks)), at check
time `t` with due time `d` MUST, in this order:

1. On a firing, add 1 to `occurrences`.
2. End the schedule after a firing when `occurrences` equals `count`.
3. Otherwise set `dueAt` to `d + e × (⌊(t − d) ÷ e⌋ + 1)`, the first due time on the schedule's
   grid later than `t`; when that value is greater than 8640000000000000, end the schedule.

Due times thus stay on the grid of the first due time, and every grid due time that passed while
the schedule could not fire collapses into the one firing or skip. A repeating schedule without
`count` fires until it is cancelled.

## 3. Actions {#actions}

### 3.1 `create` {#create}

The call adds one pending schedule and returns at once. The text, on one line, is

```text
Schedule <scheduleId> created at <createdAt>, due <dueAt><repeat>; its message will be inserted into this session when due, queued as a follow-up if an agent run is in progress.
```

where `<repeat>` is empty for a one-off schedule, `, repeating every <everySeconds> s` for a
repeating schedule without `count`, and `, repeating every <everySeconds> s for <count> occurrences`
with it. `<createdAt>` and `<dueAt>` are local time stamps. `details` is
`{ action: "create", scheduleId, createdAt, dueAt, everySeconds?, count? }`, times in milliseconds
since the Unix epoch.

### 3.2 `list` {#list}

The call returns the session's pending schedules in the order of [schedule](#schedule), one line each:

```text
<scheduleId> · due <dueAt><repeat> · <preview>
```

`<dueAt>` is a local time stamp; `<repeat>` is empty for a one-off schedule and, for a repeating
schedule, ` · every <everySeconds> s · <occurrences> fired`, followed by ` of <count>` when it has
a `count`, followed by ` · queued` when `queued` is `true`; for any schedule, `<repeat>` ends with
` · held` when `held` is `true`; `<preview>` is the first line of
`message`, cut to its first 120 characters with no marker. With no pending schedule the text is
`(no pending schedules)`. `details` is
`{ action: "list", schedules: [{ scheduleId, createdAt, dueAt, message, everySeconds?, count?, occurrences, queued, held }…] }`
in the same order, times in milliseconds since the Unix epoch. `list` MUST NOT change any
schedule.

### 3.3 `cancel` {#cancel}

The call ends the pending schedule named by the trimmed `scheduleId`; it fires no more. The text is
`Schedule <scheduleId> cancelled.` and `details` is `{ action: "cancel", scheduleId }`. Cancelling
does not withdraw an occurrence already queued ([insertion](#insertion)); the host still inserts it.

## 4. Firing {#firing}

An agent run is in progress while the host's extension context exposes an abort signal for the
current run. The session is idle per [session-store.md, session records](session-store.md#session-records). A schedule
is due once the system clock reads at or after its `dueAt`.

### 4.1 Checks {#checks}

While the session has an armed schedule, the extension MUST check for due schedules at most
1000 ms apart. A held schedule neither fires nor is skipped. At a check, in the order of
[schedule](#schedule), for the armed schedules:

- A due repeating schedule whose `queued` is `true` is skipped: it does not fire and its `dueAt`
  advances per [repeating schedules](#repeating-schedules).
- When an agent run is in progress or the session is idle, every other due schedule fires
  ([insertion](#insertion)). Otherwise — a compaction outside an agent run, or the moment an agent run starts
  or settles — they wait for a later check.

A due schedule MUST fire within 1000 ms after the first instant at which it is due, is armed, is not
skipped, is not waiting after a failed hand-off ([insertion](#insertion)), and an agent run is in
progress or the session is idle. A schedule fires at most once
per check and MUST NOT fire before it is due.

### 4.2 Insertion {#insertion}

The schedules firing at one check fire together: the extension hands one scheduled message to the
host `sendMessage` API with `customType` `"pi-dent-schedule"`, `display: true`, `triggerTurn: true`,
`deliverAs: "followUp"`, and the `content` and `details` below. The host routes it:

- During an agent run it queues the message as a follow-up: the message is inserted when the run
  would otherwise stop, and the run continues with it.
- While the session is idle the message is inserted at once and starts an agent run.

Before the hand-off the extension MUST save the schedules as they are after it
([saved schedules](#saved-schedules)), so that a process that dies at any later point cannot fire
the same occurrence again after a reopen; an occurrence not yet inserted by then is lost. When that
save throws, the hand-off MUST NOT be made and counts as failed with the thrown value.

Firing is the hand-off; a one-off schedule ends with it and is never fired again. Each firing
occurrence is queued from the hand-off until either the host emits `message_start` for the
scheduled message carrying it, which inserts it, or a later check finds the session idle without
that event, which the extension takes to mean that the host discarded it — for example when the user
aborts the run and the host clears its queues ([specification gaps](#gaps)). While a repeating schedule has a queued occurrence its `queued` is `true`.
A discarded occurrence MUST NOT be handed to the host again; a one-off schedule whose occurrence is
discarded has ended, and a repeating schedule keeps its `dueAt` and `occurrences`.

When the host `sendMessage` API throws, the hand-off has not happened: the extension MUST leave
the schedules that were to fire unchanged — a one-off schedule keeps its `dueAt` and fires again,
and a repeating schedule keeps its `dueAt`, `occurrences`, and `queued` — and MUST show, for each
of them, the notification

```text
pi-dent: schedule <scheduleId> was not delivered: <error>; it stays pending
```

at level `error` through the host `notify` API ([config-file.md, diagnostics](config-file.md#diagnostics)).
`<error>` is the `message` of the thrown value when it is an `Error`, else its text. When the save
before the hand-off succeeded, the extension MUST save the unchanged schedules again. Those
schedules fire again per [checks](#checks) at the first check at least 60000 ms after the failure. A schedule whose hand-off fails with the
`<error>` of its last notification MUST NOT show that notification again; a hand-off of that
schedule that succeeds clears the record. The wait and the record end when the session closes.

> Note (non-normative): each attempt adds up to two entries to the session file, so without the wait
> a host that keeps refusing the hand-off would grow the file at every check.

The `content` is one text string: one block per firing schedule in the order of [schedule](#schedule),
blocks joined by one empty line. Each block is the schedule header

```text
[Scheduled message <scheduleId> — set by you at <createdAt>, due <dueAt><overdue><repeat>; not from the user]
```

with `<createdAt>` and `<dueAt>` (the due time that fired) as local time stamps, a line break, and
the schedule's `message` verbatim. `<overdue>` is `, overdue: the session was closed or the schedule was held`
when the due time that fired is earlier than the time the schedule was last resumed
([held schedules](#held-schedules)), else empty. `<repeat>` is empty for a one-off schedule and, for a repeating
schedule, `; occurrence <occurrences>, every <everySeconds> s` with `occurrences` after this firing,
followed by one final marker when this firing ends the schedule under [repeating schedules](#repeating-schedules), the first that
applies:

| Condition                     | Final marker                               |
| ----------------------------- | ------------------------------------------ |
| `occurrences` equals `count`  | `, final: count reached`                   |
| the next due time is too late | `, final: next due time not representable` |

A `message` starting with `/` is inserted like any other and never executed as a slash command.
The scheduled message is inserted in the user role; its schedule header text is the only thing
marking it as the session's own scheduled message rather than the user speaking.
`details` is `{ schedules: [{ scheduleId, createdAt, dueAt, occurrence?, overdue? }…] }` in the same order,
`occurrence` being `occurrences` after this firing for a repeating schedule, `overdue` being `true`
when `<overdue>` is not empty and absent otherwise, times in milliseconds
since the Unix epoch.

## 5. Lifecycle {#lifecycle}

- While its session is open, a pending schedule is kept in the memory of the process, keyed by
  session ID, and saved in the session file ([saved schedules](#saved-schedules)). The extension MUST
  NOT write a schedule to any other file.
- A reload MUST NOT fire, cancel, or change a pending schedule, except that an occurrence still
  queued at the reload counts as discarded ([insertion](#insertion)). The ending boot window MUST stop
  checking at its `session_shutdown`; the next boot window MUST resume checking the same session's
  schedules at its `session_start`, firing or skipping those already due per [firing](#firing). The
  schedule status line follows [schedule status line](#schedule-status-line): it is cleared at that `session_shutdown` and, when a
  schedule is still pending, set again at that `session_start`.
- Compaction and navigation within the session's tree MUST NOT change a pending schedule.
- When the session closes — `session_shutdown` with reason `quit`, `new`, `resume`, or `fork` — the
  process MUST stop checking its schedules and drop them from memory without firing them. They stay
  saved, and a later start of the same session loads them ([saved schedules](#saved-schedules)).
- A child session never binds `Schedule` ([agent-tool.md, tools](agent-tool.md#tools)).

> Note (non-normative): a child session ends with its attempt, so a schedule in it would fire into
> a session no attempt is waiting on.

### 5.1 Saved schedules {#saved-schedules}

To save the schedules of a session, the extension MUST append one host custom entry through
`appendEntry("pi-dent-schedules", data)`, which the host writes to the session file and keeps out of
the model context. `data` is
`{ version: 1, sessionId, schedules: [{ scheduleId, message, createdAt, dueAt, everySeconds?, count?, occurrences }…] }`:
the session's ID and every pending schedule in creation order, fields as in [schedule](#schedule), an
absent field left out; `schedules` is empty when none is pending.

- The extension MUST save on each `create` and `cancel`, before each hand-off
  ([insertion](#insertion)), and when a skip ends a schedule. When the session closes
  ([lifecycle](#lifecycle)), it MUST save once more if the last save that succeeded does not hold the
  pending schedules as they are, after any other skip or a save that threw. It MUST NOT save on
  a change of `queued` or `held` alone.
- When a save throws outside a hand-off, the change to the schedules stands and the extension MUST
  show the notification `pi-dent: schedules could not be saved: <error>` at level `error`, `<error>`
  as in [insertion](#insertion).
- At a `session_start` of a user session, except a reload that finds the session's schedules in the
  memory of the process, the extension MUST load the schedules: among all entries of the session
  file, on any branch, it takes the last `pi-dent-schedules` entry whose `data.sessionId` is the
  session's ID. Without one the session has no pending schedule, so a fork, which has another
  session ID, starts with none.
- A loaded schedule keeps its saved fields, its creation order included, with `queued` `false` and
  `held` `true`. Its `scheduleId` counts as created in the process.
- A reload that finds in the memory of the process schedules put there by a version of the extension
  that did not save them MUST keep them armed and save once at that `session_start`.
- When that entry's `data` does not have the shape above, with `everySeconds`, `count` and
  `occurrences` integers, the first two at least 1 and the last at least 0, `count` only beside
  `everySeconds`, `occurrences` less than `count` and `0` without `everySeconds`, and distinct
  `scheduleId` values, the extension MUST load no schedule, MUST NOT use an older entry, and MUST show the
  notification `pi-dent: saved schedules could not be read; none was loaded` at level `error`.
- When the host throws while the entries of the session file are read, the extension MUST load no
  schedule and MUST show the same notification.

> Note (non-normative): an older entry can hold an occurrence that has fired since.

### 5.2 Held schedules {#held-schedules}

A held schedule stays pending and can be listed and cancelled. It becomes armed only when it is
resumed, through the `schedules` command ([slash-commands.md, `schedules`](slash-commands.md#schedules)):

- Resuming one schedule by its ID arms it, whatever its `dueAt`.
- Resuming all held schedules arms each one except those whose `dueAt` is more than 86400000 ms
  before the time of the command, which stay held.

A resumed schedule that is already due fires at the next check that can fire it, once, whatever the
number of due times that passed ([repeating schedules](#repeating-schedules)).

When a load leaves at least one schedule held and the schedule feed is not announced
([schedule feed](#schedule-feed)), the extension MUST show the notification
`pi-dent: <n> held schedules from this session; /schedules lists them, /schedules resume arms those overdue by at most 24 h`
at level `info`, `<n>` being their number, with `schedule` for the first `schedules` when `<n>` is 1.

> Note (non-normative): opening an old session does not by itself start a paid agent run, and of two
> processes that open one session file only the one told to resume fires.

## 6. Schedule status line {#schedule-status-line}

While the main session has an interactive terminal UI and at least one pending schedule, the
extension MUST show the schedule status line through the host `setStatus` API under the key
`pi-dent-schedule`:

```text
schedule: <n> pending<repeating><held><next>
```

`<n>` is the number of pending schedules; `<repeating>` is empty when none of them repeats, else
` (<r> repeating)` with `<r>` the number of pending repeating schedules; `<held>` is empty when none
is held, else ` · <h> held` with `<h>` their number; `<next>` is empty when every one is held, else
` · next <dueAt>` with the local time stamp of the first armed schedule in the order of
[schedule](#schedule). The line MUST reflect each
`create`, `cancel`, resume, firing, skip, and end of a schedule, and the session start after a reload,
within 1000 ms. With no pending schedule, and at every `session_shutdown` — a reload included —
the extension MUST clear the key; the next boot window then reflects the line at its
`session_start` per the rule above.

When the host `setStatus` API throws while a `create` or `cancel` call refreshes the line, the call
MUST still return its result of [`create`](#create) or [`cancel`](#cancel), the schedule it created or cancelled stays
created or cancelled, and the extension MUST show the notification

```text
pi-dent: schedule status line could not be updated: <error>
```

at level `error` through the host `notify` API ([config-file.md, diagnostics](config-file.md#diagnostics)),
`<error>` as in [insertion](#insertion). At a check, no failure is reported when the host `setStatus` API
throws.

When a check's host `isRunning` or `isIdle` API call throws, the schedules are left unchanged and
the extension MUST show the notification

```text
pi-dent: schedule check failed: <error>
```

at level `error` through the host `notify` API, `<error>` as in [insertion](#insertion). The same `<error>` MUST
NOT be shown again at a later check until a check completes without it.

When the host `notify` API itself throws while showing a notification of this section or of
[insertion](#insertion), the call or check MUST carry on as if the notification had been shown; no failure is
reported.

## 7. Schedule feed {#schedule-feed}

The schedule feed carries the pending schedules to an RPC client that draws them itself. It is
announced under the conditions of the task feed ([task.md, task feed](task.md#task-feed)). While it is
announced, the extension MUST set the widget `pi-dent-schedules` through the host widget surface as
an array of one string: the JSON text of `{ "piDent": "schedules/1", "schedules": [<schedule>…] }`,
one `<schedule>` per pending schedule of the main session in the order of [schedule](#schedule):

| Field          | Type    | Value                                                      |
| -------------- | ------- | ---------------------------------------------------------- |
| `scheduleId`   | string  | The schedule ID.                                           |
| `message`      | string  | The `message` verbatim.                                    |
| `createdAt`    | number  | Milliseconds since the Unix epoch.                         |
| `dueAt`        | number  | The next due time, milliseconds since the Unix epoch.      |
| `everySeconds` | number? | The interval; absent for a one-off schedule.               |
| `count`        | number? | The number of occurrences; absent when not given.          |
| `occurrences`  | number  | The number of times the schedule has fired.                |
| `queued`       | boolean | The schedule's `queued`.                                   |
| `state`        | string  | `held` when the schedule's `held` is `true`, else `armed`. |

- The feed MUST be set within 1000 ms after a change to the schedules that changes its text, a load
  included, and MUST NOT be set again with an unchanged text.
- With no pending schedule the widget MUST NOT be set, and when the last one ends the widget MUST be
  cleared; every `session_shutdown` MUST clear it, and the next boot window sets it again.
- While the feed is not announced, the extension MUST NOT set `pi-dent-schedules`.
- A feed that fails to set or clear the widget leaves it as it is, and no failure is reported.
  Firing MUST NOT depend on the feed.

## 8. Normative references {#references}

- [RFC 3339] Date and Time on the Internet: Timestamps, G. Klyne and C. Newman, 2002: Section 5.6
  (the `date-time` and `time-offset` productions) and Section 5.7 (date validity).

## 9. Specification gaps {#gaps}

- When the host writes an appended entry to the disk is the host's. A schedule whose entry is not
  written when the process dies is lost or, for a firing, can fire again after a reopen. The host
  writes no session file before the session's first user or assistant message, and none for an
  in-memory session, and reports neither: a schedule is lost when its session closes before that
  message, or is in-memory.
- When the host's write of an entry fails after part of its line reached the disk, an entry
  appended before the file is next opened joins that line, and a later start skips both. An older
  entry can then be loaded: a schedule
  that has fired or was cancelled since can come back, held.
- When the host replaces a session with the same session file, it reads the file before it closes the
  outgoing session. What is saved after that read, at the close included, is missing from what the
  replacement loads: a schedule cancelled or fired then can come back, held, and a skipped due time
  can fire after a resume.
- A host abort that leaves the host's queues uncleared, such as the RPC command `abort` without
  `clear_queue`, leaves a queued occurrence in the host's queue. A check that finds the session idle
  counts it as discarded, and the host can still insert it in a later run, even after a newer
  occurrence.
- Nothing detects two processes that have the same session file open. When both resume its schedules
  both fire them, and the last entry written decides what a later start loads.
- Which of a scheduled message and a user prompt submitted at the same instant the session becomes
  idle starts the agent run is the host's.
- When the host defers a hand-off made while its agent run is settling, a check can find the
  session idle before the deferred message starts, so an occurrence counted as discarded is
  inserted after all.
- Whether the host `sendMessage` API reports a failure after it returns is the host's; the
  extension relies on a throw, and a failure it reports no other way is not seen.
