# Extension task API specification

This document specifies the extension task API: the requests through which another extension
loaded in the same host registers its long-running background work as a task of pi-dent, the
extension job that work runs as, and how its rows progress, settle, cancel, and end with their
session. The task kind `extension` is listed in [task.md, task kinds](task.md#task-kinds); the task
row, its operations, adoption, and completion notification are owned by
[task-registry.md](task-registry.md); the inspection surface by [task-tool.md](task-tool.md); the
history row by [task-ledger.md](task-ledger.md). What the work does, and the state it keeps on
disk, are the registering extension's.

## 1. Channel {#channel}

pi-dent answers the extension task API on the channel `pi-dent:extension-task:v1` of an event bus
([event buses](#buses); [host terms](#host-terms)). A request is a mutable object emitted on that
channel; its string field `action` names the action: `probe` ([`probe`](#probe)), `register`
([`register`](#register)), or `find` ([`find`](#find)).

- pi-dent MUST handle a request synchronously during the emission and MUST set the request's
  `result` field before the emission returns, replacing any value it held. A result is an object
  `{ ok: true, … }` with the fields of the action's section, or `{ ok: false, error }`, `error`
  being a text this document gives. A request that fails a check changes nothing: no row is
  registered and no job is created.
- A request that is not an extensible object gets no `result` and changes nothing.
- A request whose `action` is not one of the three names gets
  `{ ok: false, error: "action must be \"probe\", \"register\" or \"find\"" }`.
- A request field, or a field of a `progress` update ([progress](#progress)), whose value is
  `undefined` is absent.
- A request field this document does not name is ignored, with no diagnostic; the unknown-key
  rule ([config-file.md, format](config-file.md#format)) does not apply to a request.
- An emission that returns with no `result` set means that the request is not an extensible object
  or that no pi-dent instance answers this API on that bus: pi-dent is not loaded, is a version
  without this API, or has not subscribed yet ([event buses](#buses)). The API version is the
  channel suffix, `v1`.
- `probe` is the request for detecting pi-dent: it is answered on every bus pi-dent subscribes to,
  whether or not a task registry is live there, and it changes nothing. An emission on the channel
  that no listener handles leaves the request as it was and has no other effect
  ([host terms](#host-terms)). pi-dent subscribes in its factory call, so an emission made from a
  tool call or an event handler finds it subscribed when it is loaded; only an emission made while
  extension factories still run can come before the subscription. A `register` made before the
  main session has started is refused ([`register`](#register)).

### 1.1 Event buses {#buses}

The registering session of a request is the session whose event bus carried it; its task registry
receives the rows the request registers.

- pi-dent's extension instance MUST subscribe to the channel on its own event bus in its factory
  call; its registering session is the main session.
- For each child session whose dispatch loads extension sources
  ([agent-tool.md, tools](agent-tool.md#tools)), pi-dent MUST give the child's extensions an event
  bus of the child's own, created as the host creates one, and MUST subscribe to the channel on it
  before the first extension factory of the child runs. Its registering session is that child
  session, whose task registry is the one of the attempt running at the request
  ([task-registry.md, nesting](task-registry.md#nesting)); while no attempt runs, the child session
  has no live task registry. A `Fleet` query dispatch loads no
  extension source ([agent-tool.md, tools](agent-tool.md#tools)) and has no such bus.
- The job table holds the live jobs ([extension job](#job)) of one extension instance of pi-dent:
  those registered through its main session's bus and through the bus of every child session
  created under that main session, at any depth. Requests answered by different extension
  instances, or by different processes, never share a job.

## 2. `probe` {#probe}

pi-dent reads no other field of a `probe` request. Its result is `{ ok: true, api: 1 }`. It registers nothing
and needs no live task registry.

## 3. `register` {#register}

A `register` request asks for one task row of kind `extension`
([task.md, task kinds](task.md#task-kinds)) in the registering session's task registry:

| Field        | Type     | Contract                                                                                                                                                                  |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`     | string   | `"register"`.                                                                                                                                                             |
| `extension`  | string   | The registering extension's name: it matches `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` and is at most 64 characters long.                                                           |
| `label`      | string   | The row's `label` ([task-registry.md, task row](task-registry.md#task-row)); it holds a character that is not white space.                                                |
| `key`        | string?  | The job key: requests of one `extension` with equal keys join one job ([joining](#joining)); compared as strings, without normalization. Absent: the request never joins. |
| `toolCallId` | string?  | The tool-call ID of the tool call that makes the request.                                                                                                                 |
| `run`        | function | Called at most once per job with its controller ([extension job](#job)); its awaited value settles the job ([settlement](#settlement)).                                   |

pi-dent MUST check the request in this order and answer the first failure with
`{ ok: false, error }`, `error` being the text in the second column:

| Failure                                                             | `error`                                                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `extension` is not a string of that pattern and length              | `invalid extension name`                                            |
| `label` is not a string holding a character that is not white space | `label must be a string with a character that is not white space`   |
| `key` is present and is not a non-empty string                      | `key must be a non-empty string`                                    |
| `toolCallId` is present and is not a string                         | `toolCallId must be a string`                                       |
| `run` is not a function                                             | `run must be a function`                                            |
| The registering session's task registry is not live                 | `task registry is not live: <cause>`, `<cause>` per the table below |

When a task registry is created and live is [task-registry.md, ownership](task-registry.md#ownership)'s.
The first row that applies gives `<cause>`:

| Case                                                                                                                                                                              | `<cause>`                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| The main session of the job table ([event buses](#buses)) has ended, and no later `session_start` has created a task registry, whichever bus of the job table carried the request | `the session has ended`          |
| The registering session is the main session and its task registry has not been created                                                                                            | `the session has not started`    |
| The registering session is a child session in which no attempt runs                                                                                                               | `no attempt of the session runs` |

A request that passes the checks either joins a live job ([joining](#joining)) or creates a job
([extension job](#job)) and registers its first row. Its result is
`{ ok: true, taskId, joined, warning? }`: `taskId` the task ID of the row that represents the job
in the registering session's registry, `joined` `true` when the request joined a job, else
`false`, and `warning` present, with the text `toolCallId names no tool execution of the session`,
exactly when the request carries a `toolCallId` that names no tool execution the registering
session has started, whether or not it registers a row.

Every row this API registers has `background` `true`, so its completion is unconsumed until
delivered ([task-registry.md, cohorts and completion notification](task-registry.md#cohorts)); its
`extension` and `key` fields are the request's ([task-registry.md, task row](task-registry.md#task-row)).
The registering tool call of the row is the tool call `toolCallId` names, when the registering
session has started a tool execution with that ID; the row's cohort, tags
([task-registry.md, tags](task-registry.md#tags)), and parent row
([task-ledger.md, parent row](task-ledger.md#parent-row)) follow from it as for a row that call
registers. A row without a registering tool call has no originating assistant message, and so a
fresh cohort ID.

### 3.1 Joining {#joining}

A job is live from its creation until it leaves the job table ([settlement](#settlement),
[cancellation and stop grace](#cancellation)). It is stopping once its signal has aborted. A
request with a `key` whose `extension` and `key` equal those of a live job that is not stopping
joins that job; at most one such job exists per `extension` and `key`. A request that joins a job
does not call `run`, and:

- When the registering session's task registry holds a running row of that job, the request
  registers nothing; its `taskId` is the first such row in registration order.
- Otherwise it registers a new row of the job in that registry, with the request's `label`, the
  job's counts ([progress](#progress)) as `counts`, absent when the job has none, and, when the job
  has a latest entry ([progress](#progress)), one progress entry holding that entry's `line`; its
  `taskId` is the new row's.

A request with a `key` whose only live job of that `extension` and `key` is stopping creates a
queued job ([extension job](#job)).

## 4. Extension job {#job}

An extension job is the work one `register` request that does not join starts: one call of its
`run`, followed by every row registered for it, in any task registry that the job table serves.

- A job whose `key` equals that of a stopping live job of the same `extension` is queued: its
  `run` is called only when that job leaves the job table. Every other job starts at once.
- pi-dent MUST call `run` at most once per job, and exactly once unless the job is cancelled before
  that call, with the job's controller: in a microtask queued
  during the emission that created the job, or, for a queued job, in a microtask queued when the
  job it waits for leaves the job table. A job cancelled before that call, queued or not, is never
  run ([cancellation and stop grace](#cancellation)).
- pi-dent sets no limit on the number of jobs that run at once; any limit on the work inside a job
  is the extension's.
- An extension row has a ledger row ([task-ledger.md, ledger row](task-ledger.md#ledger-row)) and no
  task record ([task-record.md, lifecycle](task-record.md#lifecycle)): no rebuild restores it, and a
  job does not survive its extension instance of pi-dent, a reload, or its process. Resuming the
  work after that is the extension's, from the state it keeps, and from a later tool call, not from
  its `session_start` handler, where a `register` can come before pi-dent's handler and is refused
  ([`register`](#register)).

### 4.1 Controller {#controller}

The controller is the one argument of `run`:

| Field           | Type        | Contract                                                                                                                                                                  |
| --------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taskId`        | string      | The task ID of the row the job's creating request registered.                                                                                                             |
| `signal`        | AbortSignal | Aborted when the job is cancelled ([cancellation and stop grace](#cancellation)); never aborted otherwise.                                                                |
| `progress`      | function    | Reports progress ([progress](#progress)).                                                                                                                                 |
| `modelRegistry` | object      | The host model registry of the main session of the job table ([event buses](#buses)): the `modelRegistry` of that session's extension context, read when `run` is called. |

A running extension row is not by itself a holding row of a child session's attempt
([agent-tool.md, child session](agent-tool.md#child-session)), so the attempt can end while a job
registered in it runs. When the attempt ends, its rows are adopted
([task-registry.md, registry end and adoption](task-registry.md#registry-end)) and the job goes on,
while the child's extension context becomes stale ([host terms](#host-terms)); with no live task
registry to adopt them, that end cancels the rows, and the job with them
([cancellation and stop grace](#cancellation)). The completion notification of an adopted row goes
to the adopting session, not to the child session: a child session whose model needs the job's
result waits for the row with `Task` `wait` ([task-tool.md, `wait`](task-tool.md#wait)) before its
attempt ends, which the result of the registering tool can tell it. The main
session's extension context, and so `modelRegistry`, stays usable until every job has left the job
table at that session's end ([session end](#session-end)), since the host makes it stale only
after pi-dent's `session_shutdown` handler has returned.

What a job can rely on after its registering call returns is the controller and the plain values
it copied at the call (strings, numbers, a model's provider and ID). A model object or model
registry taken from a child session's extension context belongs to that child's model runtime,
which pi-dent can change or drop once the child's attempt ends; a job that outlives the child looks
its model up again in `modelRegistry` by provider and ID. The child's model runtime shares the main
session's credentials ([agent-tool.md, child session](agent-tool.md#child-session)), and
`modelRegistry` resolves them at each request ([host terms](#host-terms)), so a job that keeps no
credential string needs no refresh of its own; a failed resolution is the failure of the request
that needed it.

### 4.2 Progress {#progress}

`progress(update)` takes an object with at least one of these fields:

| Field    | Type   | Contract                                                                                                                                                                                                                                                                                                                                     |
| -------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `line`   | string | Progress text, split into lines at LF, CRLF, and CR; each line is one progress entry. A line break at the end of `line` ends its last line and starts no new one; an empty `line` is one empty line.                                                                                                                                         |
| `counts` | object | The job's counts: a plain object, whose prototype is `Object.prototype` or `null`, with at most 32 own enumerable string keys, each 1 to 64 characters long, each mapped to a finite number. It replaces the previous counts whole; their order is the object's key order. An empty object clears them: the job and its rows then have none. |
| `label`  | string | A new row label, holding a character that is not white space.                                                                                                                                                                                                                                                                                |

- A call after the job has left the job table changes nothing and does not throw, whatever its
  argument.
- Any other call that fails a check MUST throw a `TypeError`, with the first failure in this
  order, and change nothing: an `update` that is not an object or carries none of the three fields,
  `progress update must carry line, counts or label`; a `line` that is not a string,
  `line must be a string`; a `counts` that breaks its contract,
  `counts must map at most 32 names to finite numbers`; a `label` that breaks its contract,
  `label must be a string with a character that is not white space`.
- A call that passes MUST, on every running row of the job, first replace `label` and `counts`,
  those given, by one `amend`, then append each line of `line` in order by `progress`
  ([task-registry.md, operations](task-registry.md#operations)); the progress cap applies, so a row
  keeps only its latest entries up to that cap, the oldest dropped without a report. The job
  keeps its counts and its latest entry, the last progress entry a call appended, for joining rows
  ([joining](#joining)).
- pi-dent applies no rate limit: every call that passes reaches the rows.

### 4.3 Settlement {#settlement}

pi-dent awaits the value `run` returns, as `await` does, and settles every running row of the job
with the outcome, in the order the job's requests registered the rows, whatever registry holds
each row by then:

| Value                                                                                                  | `status`      | `result`                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An object whose `status` is `"completed"`, `"failed"`, or `"cancelled"` and whose `result` is a string | That `status` | That `result`.                                                                                                                                                                                                                                         |
| Any other value                                                                                        | `failed`      | `Extension task settled with an invalid value: expected { status, result }.`                                                                                                                                                                           |
| `run` throws, or the awaited value rejects                                                             | `failed`      | `Extension task failed: <error>`, `<error>` being the `message` of the error, or the error converted to a string when it carries no readable string `message`, or `an error that cannot be read or converted to a string` when that conversion throws. |

- The job leaves the job table when it settles. A value that arrives after the job left the table
  by its stop grace ([cancellation and stop grace](#cancellation)) is ignored: the rows already
  carry the stop-grace result.
- The task status is the extension's choice: a job that did part of its work and stopped can
  settle `completed`, `failed`, or `cancelled`, its `result` saying which part.
- Every settled row, whatever its `status`, `completed` included, is delivered as a background
  row is ([task-registry.md, cohorts and completion notification](task-registry.md#cohorts)).
- pi-dent cuts no `result`: a row's `result` is the full text. A `result` longer than the length
  above which a background `Agent` result is spilled
  ([agent-tool.md, result contract](agent-tool.md#result-contract)) is spilled as that one is:
  before it settles the row, pi-dent MUST write the full text verbatim, once, to the result spill
  file `<safeTaskId>.result.md`, named from the row's task ID as that section names it, in the
  agent directory ([agent-tool.md, child session](agent-tool.md#child-session)) of the row's
  registering session ([event buses](#buses)), whatever registry holds the row by then, and MUST
  settle the row with that file's path as its `resultPath`. Each spilled row of a job has its own
  file. A row whose `result` is not longer has no `resultPath`.
- When that write fails, pi-dent MUST settle the row without a `resultPath`, its `result` still
  the full text, and MUST report one diagnostic
  ([config-file.md, diagnostics](config-file.md#diagnostics)) with the message
  `extension task <taskId>: cannot write the result file <path>: <error>`, `<taskId>` the row's
  task ID, `<path>` the file's path, and `<error>` the `message` of the error the write threw, or
  that error converted to a string when it carries no string `message`.
- What `Task` `read` and `wait` return of a settled row, its `result` whole without a
  `resultPath` and a preview with one, is [task-tool.md, `read`](task-tool.md#read)'s, and the
  task ledger stores no result text ([task-ledger.md, ledger row](task-ledger.md#ledger-row)). A
  surface shows the row's display label ([task-registry.md, task row](task-registry.md#task-row)).

### 4.4 Cancellation and stop grace {#cancellation}

While running, every row of a job has a cancellation handler
([task-registry.md, task row](task-registry.md#task-row)). A cancel of any running row of a job
cancels the job, for every one of its rows:

- When the job has started, pi-dent MUST abort its `signal` with an `Error` whose `name` is
  `AbortError` and whose `message` names the cause of the first cancel: `killed with Task kill` for
  a `Task` `kill` ([task-tool.md, `kill`](task-tool.md#kill)), `killed by the user from the task browser`
  for a browser kill ([task-browser.md, kill key](task-browser.md#kill-key)), and
  `its task registry ended` for a `cancelAll`
  ([task-registry.md, operations](task-registry.md#operations)). A later cancel of a row of the same
  job changes nothing more. The job is then stopping, and its rows settle when it settles
  ([settlement](#settlement)).
- The stop grace is 1000 ms. When the job has not settled one stop grace after its signal aborted,
  pi-dent MUST settle every running row of the job `cancelled` with the result
  `Extension task did not stop within <grace> ms of cancellation: <reason>`, `<grace>` the stop
  grace in milliseconds and `<reason>` the abort reason's `message`, and the job leaves the job table.
- A job cancelled before its `run` is called, queued or not, leaves the job table at once, and
  pi-dent MUST settle every running row of it `cancelled`, in a microtask queued at the cancel,
  with the result `Extension task cancelled before it started: <reason>`, `<reason>` the text the
  first bullet gives for the cause.

### 4.5 Session end {#session-end}

When the main session's task registry ends — session replacement, close, host shutdown, or reload
([task-registry.md, registry end and adoption](task-registry.md#registry-end)) — pi-dent MUST cancel
every job of the job table, as a `cancelAll` cancels it ([cancellation and stop grace](#cancellation)),
whether or not its rows are in that registry. pi-dent's handler of the main session's
`session_shutdown` MUST NOT return before every job so cancelled has left the job table, so it
waits at most one stop grace after that end. A child session's attempt that ends hands its rows on
by adoption and cancels no job.

## 5. `find` {#find}

A `find` request carries `extension` and `key`, checked in that order as in [`register`](#register),
`key` being required: a request without one gets `{ ok: false, error: "key must be a non-empty string" }`.
Its result is `{ ok: true, live, taskId? }`: `live` is `true` when the job table holds a live job of
that `extension` and `key`, stopping and queued jobs included; `taskId`, present only when the
registering session's task registry holds a running row of such a job, is the first such row in
registration order. A `find` registers nothing and needs no live task registry; before the main
session has started, the job table holds no job, so `live` is `false`.

## 6. Host terms {#host-terms}

- The event bus of an extension instance is the host's inter-extension bus, `pi.events`. Its
  `emit(channel, data)` calls each listener of the channel with `data`, in subscription order,
  during the call; the code of a listener up to its first `await` runs before `emit` returns, and
  the host catches what a listener throws, so the emitter never sees it. An `emit` on a channel
  with no listener calls nothing and leaves `data` as it was. Each extension instance
  has its own bus ([billing.md, extension instance and held billing](billing.md#held-billing)); a
  host extension loader given no bus creates one of its own.
- An extension context is the `ctx` the host passes to a tool's `execute` and to event handlers.
  After the session it belongs to has ended, the host can make it stale: reading its fields then
  throws. The host makes a session's extension context stale only after every handler of that
  session's `session_shutdown` has returned.
- A model registry's stream and completion calls resolve the provider's credentials at each
  request, renewing an expiring OAuth token through the credential store, which the host locks
  while it writes so that sessions and processes sharing it renew a token once.

## 7. Specification gaps {#gaps}

- A `run` that never settles after its stop grace goes on unobserved, and a queued job of the same
  `extension` and `key` starts beside it.
- An extension tool run through the plugin UI tool proxy finds no pi-dent on its bus: the proxy
  session's extensions get a bus of their own
  ([plugin-ui.md, tool proxy](plugin-ui.md#tool-proxy)).
- The registering extension's own `session_shutdown` handler can run before pi-dent's, while its
  job still runs; the host's handler order decides whether the extension's teardown comes before
  the job settles.
- A job is shared within one job table only: two pi-dent extension instances alive at once in one
  process, and two processes, can run jobs of the same `extension` and `key` side by side.
- Whether the main session's model registry offers a model that only a child session's model
  runtime has is unspecified.
- An extension has no way to consume a row whose outcome its own tool result already delivered, so
  the completion notification lists it.
- When a child session's row of a job is adopted into a task registry that already holds a row of
  the same job, both rows stay, settle together, and are listed by their cohorts' notifications.
- The task ledger keeps an extension row's `label` and kind but not its `extension`, `key`, or
  counts.
- The task feed ([task.md, task feed](task.md#task-feed)) carries no counts.
- The task browser's details page shows no `result` text of an extension row
  ([task-browser.md, `script`, `bash`, and `extension`](task-browser.md#script-bash)).
