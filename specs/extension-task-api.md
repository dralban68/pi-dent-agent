# Extension task API specification

This document specifies the extension task API: the requests through which another extension
loaded in the same host registers its long-running background work as a task of pi-dent, the
extension job that work runs as, in a worker thread that pi-dent owns, and how its rows progress,
settle, cancel, and end with their session. The task kind `extension` is listed in [task.md, task kinds](task.md#task-kinds); the task
row, its operations, adoption, and completion notification are owned by
[task-registry.md](task-registry.md); the inspection surface by [task-tool.md](task-tool.md); the
history row by [task-ledger.md](task-ledger.md). What the work does, and the state it keeps on
disk, are the registering extension's.

## 1. Channel {#channel}

pi-dent answers the extension task API on the channel `pi-dent:extension-task:v2` of an event bus
([event buses](#buses); [host terms](#host-terms)). A request is a mutable object emitted on that
channel; its string field `action` names the action: `probe` ([`probe`](#probe)), `register`
([`register`](#register)), `find` ([`find`](#find)), or `cancel` ([`cancel`](#cancel)).

- pi-dent MUST handle a request synchronously during the emission and MUST set the request's
  `result` field before the emission returns, replacing any value it held. A result is an object
  `{ ok: true, … }` with the fields of the action's section, or `{ ok: false, error }`, `error`
  being a text this document gives. A request that fails a check changes nothing: no row is
  registered and no job is created.
- A request that is not an extensible object gets no `result` and changes nothing.
- A request whose `action` is not one of the four names gets
  `{ ok: false, error: "action must be \"probe\", \"register\", \"find\" or \"cancel\"" }`.
- A request field, or a field of a `progress` update ([progress](#progress)), whose value is
  `undefined` is absent.
- A request field this document does not name is ignored, with no diagnostic; the unknown-key
  rule ([config-file.md, format](config-file.md#format)) does not apply to a request.
- An emission that returns with no `result` set means that the request is not an extensible object
  or that no pi-dent instance answers this API on that bus: pi-dent is not loaded, is a version
  without this API, or has not subscribed yet ([event buses](#buses)). The API version is the
  channel suffix, `v2`. pi-dent does not subscribe to `pi-dent:extension-task:v1`, the channel of
  the version this one replaces, so a request emitted there gets no `result`.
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

pi-dent reads no other field of a `probe` request. Its result is `{ ok: true, api: 2, workers }`:
`workers` is `true` once the worker check has succeeded ([job worker](#worker)), and `false`
before that check has finished and after it has failed. A `probe` registers nothing and needs no
live task registry. While `workers` is `false`, every `register` is refused
([`register`](#register)); the extension can then run its job module itself
([job module](#module)).

## 3. `register` {#register}

A `register` request asks for one task row of kind `extension`
([task.md, task kinds](task.md#task-kinds)) in the registering session's task registry:

| Field        | Type    | Contract                                                                                                                                                                  |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`     | string  | `"register"`.                                                                                                                                                             |
| `extension`  | string  | The registering extension's name: it matches `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` and is at most 64 characters long.                                                           |
| `label`      | string  | The row's `label` ([task-registry.md, task row](task-registry.md#task-row)); it holds a character that is not white space.                                                |
| `key`        | string? | The job key: requests of one `extension` with equal keys join one job ([joining](#joining)); compared as strings, without normalization. Absent: the request never joins. |
| `toolCallId` | string? | The tool-call ID of the tool call that makes the request.                                                                                                                 |
| `module`     | string  | The job module ([job module](#module)): a `file:` URL of the module whose `run` the job's worker calls ([job worker](#worker)).                                           |
| `input`      | any?    | The job's input, a value the structured clone algorithm accepts ([host terms](#host-terms)), plain JSON in practice. Absent: `undefined`.                                 |

pi-dent MUST check the request in this order and answer the first failure with
`{ ok: false, error }`, `error` being the text in the second column:

| Failure                                                               | `error`                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `extension` is not a string of that pattern and length                | `invalid extension name`                                            |
| `label` is not a string holding a character that is not white space   | `label must be a string with a character that is not white space`   |
| `key` is present and is not a non-empty string                        | `key must be a non-empty string`                                    |
| `toolCallId` is present and is not a string                           | `toolCallId must be a string`                                       |
| `module` is not a string that parses as a URL whose scheme is `file:` | `module must be a file: URL`                                        |
| The structured clone algorithm refuses `input`                        | `input must be a value that structured clone accepts`               |
| The registering session's task registry is not live                   | `task registry is not live: <cause>`, `<cause>` per the table below |
| The worker check has not succeeded ([job worker](#worker))            | `job workers are not available`                                     |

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

pi-dent clones `input` during the emission, transferring nothing: the job receives that clone, and
a change the extension makes to `input` after the emission returns does not reach it. pi-dent
does not read `module` before the job's worker loads it, so a `module` that names no loadable
job module passes the checks and fails the job at its start ([settlement](#settlement)). A request
that joins a job has its `module` and `input` checked and then left unused: the job runs the
`module` and `input` of its creating request.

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
[cancellation and stop grace](#cancellation)). It is stopping from the first of these moments
until it leaves the job table: the abort of its signal, and the arrival of its outcome
([settlement](#settlement)). A request with a `key` whose `extension` and `key` equal those of a
live job that is not stopping joins that job; at most one such job exists per `extension` and
`key`. A request that joins a job starts no worker, and:

- When the registering session's task registry holds a running row of that job, the request
  registers nothing; its `taskId` is the first such row in registration order.
- Otherwise it registers a new row of the job in that registry, with the request's `label`, the
  job's counts ([progress](#progress)) as `counts`, absent when the job has none, and, when the job
  has a latest entry ([progress](#progress)), one progress entry holding that entry's `line`; its
  `taskId` is the new row's.

A request with a `key` whose only live job of that `extension` and `key` is stopping creates a
queued job ([extension job](#job)).

## 4. Extension job {#job}

An extension job is the work one `register` request that does not join starts: one job worker
([job worker](#worker)) that calls the `run` of the request's job module once
([job module](#module)), followed by every row registered for it, in any task registry that the
job table serves.

- A job whose `key` equals that of a stopping live job of the same `extension` is queued: its
  worker is started only when that job leaves the job table, which is when that job's own worker
  has exited. Every other job starts at once. So at most one job worker of an `extension` and
  `key` runs at a time in one job table.
- pi-dent MUST start a job's worker at most once, and exactly once unless the job is cancelled
  before that start: in a microtask queued
  during the emission that created the job, or, for a queued job, in a microtask queued when the
  job it waits for leaves the job table. A job cancelled before that start, queued or not, is
  never started ([cancellation and stop grace](#cancellation)).
- pi-dent sets no limit on the number of jobs that run at once, each in a worker of its own. It
  limits the model completions of an extension ([model completion](#complete)); any other limit on
  the work inside a job is the extension's.
- An extension row has a ledger row ([task-ledger.md, ledger row](task-ledger.md#ledger-row)) and no
  task record ([task-record.md, lifecycle](task-record.md#lifecycle)): no rebuild restores it, and a
  job does not survive its extension instance of pi-dent, a reload, or its process. Resuming the
  work after that is the extension's, from the state it keeps, and from a later tool call, not from
  its `session_start` handler, where a `register` can come before pi-dent's handler and is refused
  ([`register`](#register)).

### 4.1 Job worker {#worker}

A job worker is the worker thread ([host terms](#host-terms)) that pi-dent starts for one job and
ends when the job ends.

- pi-dent MUST start every job worker from one bootstrap module of its own package,
  `lib/extension/job-worker.mjs`. The bootstrap is plain JavaScript in one file: it imports
  packages and Node built-in modules only, and no other file of pi-dent, so that it loads with no
  type stripping and a bundler can emit it as a separate entry.
- pi-dent MUST start the worker with no `execArgv` and no other Node option of its own: the
  bootstrap requires none.
- The bootstrap MUST load the job's `module` through jiti, the loader the host loads extensions
  with ([package.md, package manifest](package.md#package-manifest)), so that a TypeScript module,
  and the TypeScript modules it imports, load from a `node_modules` directory and from an asar
  archive, where Node strips no types. It then calls the module's `run` once, with the job's
  input and controller ([job module](#module)).
- The host can itself run in a worker thread; a job worker is then a nested worker. A job worker
  ends when the thread that started it ends, whatever the job is doing, and nothing settles its
  rows then: a host that ends that thread without the `session_shutdown` of
  [session end](#session-end) ends its jobs with it.
- The worker's standard output and standard error MUST NOT reach those of the process. pi-dent
  MUST append each line the worker writes to either one to every running row of the job, as a
  `progress` call with that `line` does ([progress](#progress)), a last line without a line break
  when the worker exits.
- The worker check tells whether this host can run job workers. In its factory call, once per
  extension instance, pi-dent MUST start one worker from the bootstrap with no job; the bootstrap
  then answers with one message and the worker ends. The check succeeds when that message
  arrives. It fails when the worker cannot be created, when the worker emits an error or exits
  before the message, and when no message has arrived 10000 ms after the start, in which case
  pi-dent terminates that worker. A failed check MUST be reported as one diagnostic
  ([config-file.md, diagnostics](config-file.md#diagnostics)) with the message
  `extension task API: job workers are not available: <error>`, `<error>` being the `message` of
  the error that the creation threw or the worker emitted, `the worker exited with code <code>`,
  or `no answer within 10000 ms`. The check is made once; its result does not change afterwards.

### 4.2 Job module {#module}

A job module is the module a `register` request names in `module`. pi-dent requires of it:

- It MUST export a function named `run`. The bootstrap calls `run(input, controller)` once, `input`
  being the job's input ([`register`](#register)) and `controller` its controller
  ([controller](#controller)); the value `run` returns settles the job
  ([settlement](#settlement)). A module that cannot be loaded, or exports no such function, fails
  the job at its start.
- `run` can rely on `input` and on the controller, and on nothing else of pi-dent or of its own
  extension. The worker shares no memory with the main thread: it has no `pi` API, tool, UI, or
  extension context, and none of the objects its extension holds there. It has the file system,
  the network, and the Node built-in modules.
- The module, and every module it imports, MUST NOT import `electron`: where the host runs inside
  an Electron application, a worker thread cannot load it, and the job fails at its start.
- Termination ([settlement](#settlement), [cancellation and stop grace](#cancellation)) runs none
  of the module's code: no `finally` block, no exit handler. Whatever the job shares with the
  main-thread code of its extension or with another job — a file, a lock file — is the
  extension's to coordinate, and MUST tolerate a holder that was terminated.
- Because `run` depends on `input` and the controller alone, an extension can call the same `run`
  in the main thread with a controller of its own that has the fields of
  [controller](#controller): when pi-dent is not loaded, when `workers` is `false`
  ([`probe`](#probe)), and in its tests. pi-dent provides no such controller, and a `run` called
  that way has no task row.

### 4.3 Controller {#controller}

The controller is the second argument of `run`: a plain object with exactly these fields, which
are the whole interface between a job and pi-dent:

| Field      | Type        | Contract                                                                                                   |
| ---------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `signal`   | AbortSignal | Aborted when the job is cancelled ([cancellation and stop grace](#cancellation)); never aborted otherwise. |
| `progress` | function    | Reports progress ([progress](#progress)).                                                                  |
| `complete` | function    | Runs one model completion ([model completion](#complete)).                                                 |

It carries no task ID: the `register` result gives that to the extension's main-thread code.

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
session's extension context, and so the model registry that completions use
([model completion](#complete)), stays usable until every job has left the job
table at that session's end ([session end](#session-end)), since the host makes it stale only
after pi-dent's `session_shutdown` handler has returned.

A job registered from a child session takes nothing of that child's model runtime, which pi-dent
can change or drop once the child's attempt ends: its completions name their model by provider
and ID and run through the main session's model registry. The child's model runtime shares the main
session's credentials ([agent-tool.md, child session](agent-tool.md#child-session)), and that
registry resolves them at each request ([host terms](#host-terms)), so a job needs no credential
of its own; a failed resolution is the failure of the completion that needed it.

### 4.4 Progress {#progress}

`progress(update)` takes an object with at least one of these fields:

| Field    | Type   | Contract                                                                                                                                                                                                                                                                                                                                     |
| -------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `line`   | string | Progress text, split into lines at LF, CRLF, and CR; each line is one progress entry. A line break at the end of `line` ends its last line and starts no new one; an empty `line` is one empty line.                                                                                                                                         |
| `counts` | object | The job's counts: a plain object, whose prototype is `Object.prototype` or `null`, with at most 32 own enumerable string keys, each 1 to 64 characters long, each mapped to a finite number. It replaces the previous counts whole; their order is the object's key order. An empty object clears them: the job and its rows then have none. |
| `label`  | string | A new row label, holding a character that is not white space.                                                                                                                                                                                                                                                                                |

- The call MUST check `update` in the worker and, on the first failure in this order, throw a
  `TypeError` and send nothing: an `update` that is not an object or carries none of the three
  fields, `progress update must carry line, counts or label`; a `line` that is not a string,
  `line must be a string`; a `counts` that breaks its contract,
  `counts must map at most 32 names to finite numbers`; a `label` that breaks its contract,
  `label must be a string with a character that is not white space`.
- A call that passes sends the update to the main thread and returns without waiting for it.
  pi-dent MUST apply the updates of a job in the order of their calls, and MUST apply every update
  sent before the job's outcome ([settlement](#settlement)) before it settles the rows with that
  outcome. An update that arrives after the job's rows have settled changes nothing.
- To apply an update, pi-dent MUST, on every running row of the job, first replace `label` and
  `counts`, those given, by one `amend`, then append each line of `line` in order by `progress`
  ([task-registry.md, operations](task-registry.md#operations)); the progress cap applies, so a row
  keeps only its latest entries up to that cap, the oldest dropped without a report. The job
  keeps its counts and its latest entry, the last progress entry an update appended, for joining
  rows ([joining](#joining)).
- pi-dent applies no rate limit: every call that passes reaches the rows.

### 4.5 Model completion {#complete}

`complete(request, options?)` runs one model completion on the main thread, through the model
registry of the main session of the job table ([event buses](#buses); [host terms](#host-terms)),
read from that session's extension context at each call, and returns a promise:

| Field              | Type         | Contract                                                                                                                                                                   |
| ------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request.provider` | string       | The model's provider ID.                                                                                                                                                   |
| `request.id`       | string       | The model's ID.                                                                                                                                                            |
| `request.context`  | object       | The host's completion context (system prompt, messages, tools), passed to the stream call unchanged.                                                                       |
| `request.options`  | object?      | The host's provider-neutral stream options, `maxTokens` and `reasoning` among them, passed to the stream call unchanged except `signal`, which pi-dent sets. Absent: none. |
| `options.signal`   | AbortSignal? | A signal of the worker that aborts this completion alone.                                                                                                                  |

The promise resolves with `{ text, stopReason, message }`: `message` is the final assistant
message of the stream call, `stopReason` its `stopReason`, and `text` the `text` of its content parts
of type `text`, concatenated in order. It rejects with an `Error`, made in the worker, whose
`message` is the text of the failure that comes first in time, an abort winning over a failure
of the same moment:

| Failure                                                                                                                                                                                                                             | `message`                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request` is not an object with a string `provider`, a string `id`, an object `context`, and an `options` that is absent or an object, or the structured clone algorithm refuses it; checked in the worker, before anything is sent | `invalid request: complete takes { provider, id, context, options? }, all cloneable`                                                                              |
| The completion is aborted: `options.signal` or the job's `signal` has aborted, before the call or during it, or the final assistant message's `stopReason` is `aborted`                                                             | `aborted`                                                                                                                                                         |
| The model registry holds no model of that provider and ID                                                                                                                                                                           | `model not found: <provider>/<id>`                                                                                                                                |
| The model's request credentials do not resolve                                                                                                                                                                                      | `credentials failed: <error>`, `<error>` the registry's error text                                                                                                |
| The stream call throws, or its final assistant message's `stopReason` is `error`                                                                                                                                                    | `provider error: <error>`, `<error>` the `message` of what was thrown, or the assistant message's `errorMessage`, or `unknown error` when that is absent or empty |

- For each completion, in this order, pi-dent MUST look the model up by provider and ID, resolve
  its request credentials, and start the provider-neutral stream call (`streamSimple`) with the
  model, `request.context`, and `request.options`; it awaits the call's final assistant message
  and streams nothing to the job. The lookup and the credentials are those of each call, never
  kept from an earlier one, so an expiring token is renewed as for any request of the session.
- Aborting `options.signal` MUST abort that completion's stream call on the main thread. A cancel
  of the job, and the arrival of its outcome ([settlement](#settlement)), abort every completion
  of the job, in flight or waiting. pi-dent sets no time limit on a completion.
- The completion limit is 4. At most that many completions of one `extension`, counted across
  all its jobs of the job table, are past their wait at a time: a further one waits before its
  model is looked up, and waiting completions proceed in the order their calls reached the main
  thread. A completion stops counting when its stream call has ended or it has failed before one;
  a waiting completion that is aborted leaves the queue.
- For every completion whose stream call ends with a final assistant message, whatever its
  `stopReason`, pi-dent MUST add that message to the `usage` of the job's first row, the row its
  creating request registered ([task-registry.md, task row](task-registry.md#task-row)), while
  that row is running: through `amend`, as an assistant message is added to a usage sum
  ([agent-tool.md, usage](agent-tool.md#usage)), the row's `usage` being a zero usage sum while
  absent. Each addition is written to the task ledger
  ([task-ledger.md, write rules](task-ledger.md#write-rules)), whose sums then count it in the
  session usage of the row's session and in the cumulative usage of the row's ancestors
  ([task-ledger.md, derived figures](task-ledger.md#derived-figures)). The other rows of the job
  get no `usage`, so each completion is counted once. The usage tally
  ([agent-tool.md, usage](agent-tool.md#usage)) does not count it.

### 4.6 Settlement {#settlement}

The bootstrap awaits the value `run` returns, as `await` does, and reports the job's outcome to
the main thread. pi-dent settles every running row of the job with the first outcome that
arrives, in the order the job's requests registered the rows, whatever registry holds each row by
then:

| Outcome                                                                                                             | `status`      | `result`                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------- |
| The value is an object whose `status` is `"completed"`, `"failed"`, or `"cancelled"` and whose `result` is a string | That `status` | That `result`.                                                                                                    |
| Any other value                                                                                                     | `failed`      | `Extension task settled with an invalid value: expected { status, result }.`                                      |
| `run` throws, or the awaited value rejects                                                                          | `failed`      | `Extension task failed: <error>`                                                                                  |
| The worker cannot be created, the bootstrap cannot load `module`, or `module` exports no function `run`             | `failed`      | `Extension task could not start: <error>`, `<error>` being `the module exports no run function` in the last case. |
| The worker emits an error before an outcome arrives                                                                 | `failed`      | `Extension task worker failed: <error>`                                                                           |
| The worker exits before an outcome arrives                                                                          | `failed`      | `Extension task worker exited before it settled (code <code>)`, `<code>` the worker's exit code.                  |

`<error>` is the `message` of the error, or the error converted to a string when it carries no
readable string `message`, or `an error that cannot be read or converted to a string` when that
conversion throws. It is read in the thread where the error arises; the error reaches the main
thread as that text alone. The bootstrap reads `status` and `result` in the worker, and nothing
else of the value crosses. A `process.exit` call in the worker ends the worker, not the process.

- When the outcome arrives, pi-dent MUST settle the rows, abort the job's completions
  ([model completion](#complete)), and terminate the worker. The job is stopping from then
  ([joining](#joining)) and leaves the job table when the worker has exited. Whatever the module
  left running once `run`'s value settled is ended by that termination. An outcome that arrives
  after the rows were settled, by an earlier outcome or by the stop grace
  ([cancellation and stop grace](#cancellation)), is ignored: the rows already carry a result.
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

### 4.7 Cancellation and stop grace {#cancellation}

While running, every row of a job has a cancellation handler
([task-registry.md, task row](task-registry.md#task-row)). A cancel of any running row of a job
cancels the job, for every one of its rows:

- When the job's worker has been started, pi-dent MUST have the controller's `signal` abort in the
  worker, with an `Error` whose `name` is
  `AbortError` and whose `message` names the cause of the first cancel: `killed with Task kill` for
  a `Task` `kill` ([task-tool.md, `kill`](task-tool.md#kill)), `killed by the user from the task browser`
  for a browser kill ([task-browser.md, kill key](task-browser.md#kill-key)),
  `its task registry ended` for a `cancelAll`
  ([task-registry.md, operations](task-registry.md#operations)), and `cancelled by its extension`
  for a `cancel` request ([`cancel`](#cancel)); and MUST abort every completion of the job
  ([model completion](#complete)). A later cancel of the same
  job changes nothing more. The job is then stopping, and its rows settle when its outcome arrives
  ([settlement](#settlement)). A worker that does not return to its event loop, one in a
  synchronous loop for example, never sees the abort.
- The stop grace is 1000 ms. When no outcome of the job has arrived one stop grace after its first
  cancel, pi-dent MUST settle every running row of the job `cancelled` with the result
  `Extension task did not stop within <grace> ms of cancellation: <reason>`, `<grace>` the stop
  grace in milliseconds and `<reason>` the abort reason's `message`, and MUST terminate the worker.
  Termination ends the worker whatever it runs, a synchronous loop included, and with it the
  timers and sockets it holds. The job leaves the job table when the worker has exited.
- A job cancelled before its worker is started, queued or not, leaves the job table at once, and
  pi-dent MUST settle every running row of it `cancelled`, in a microtask queued at the cancel,
  with the result `Extension task cancelled before it started: <reason>`, `<reason>` the text the
  first bullet gives for the cause.

### 4.8 Session end {#session-end}

When the main session's task registry ends — session replacement, close, host shutdown, or reload
([task-registry.md, registry end and adoption](task-registry.md#registry-end)) — pi-dent MUST cancel
every job of the job table, as a `cancelAll` cancels it ([cancellation and stop grace](#cancellation)),
whether or not its rows are in that registry. pi-dent's handler of the main session's
`session_shutdown` MUST NOT return before every job so cancelled has left the job table: it waits
at most one stop grace after that end, and then for the exit of the workers it has terminated. A
child session's attempt that ends hands its rows on by adoption and cancels no job.

## 5. `find` {#find}

A `find` request carries `extension` and `key`, checked in that order as in [`register`](#register),
`key` being required: a request without one gets `{ ok: false, error: "key must be a non-empty string" }`.
Its result is `{ ok: true, live, taskId? }`: `live` is `true` when the job table holds a live job of
that `extension` and `key`, stopping and queued jobs included; `taskId`, present only when the
registering session's task registry holds a running row of such a job, is the first such row in
registration order. A `find` registers nothing and needs no live task registry; before the main
session has started, the job table holds no job, so `live` is `false`.

## 6. `cancel` {#cancel}

A `cancel` request carries `extension` and `key`, checked as in [`find`](#find). pi-dent MUST
cancel every live job of that `extension` and `key` that is not cancelled yet, as a cancel of one of
its running rows cancels it ([cancellation and stop grace](#cancellation)), the cause text being
`cancelled by its extension`. It consumes no row: the rows settle and are delivered as those of
any cancelled job. Its result is `{ ok: true, cancelled }`: `cancelled` is `true` when the job
table holds a live job of that `extension` and `key`, stopping and queued jobs included, and
`false` when it holds none; the request then changes nothing. A `cancel` needs no live task
registry, and it reaches a job whichever task registries hold its rows. A `register` with that
`key` made after it does not join a job the request cancelled: it creates a job, queued while a
cancelled one is still stopping ([joining](#joining)).

## 7. Host terms {#host-terms}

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
- The model registry of an extension context, its `modelRegistry`, looks a model up by provider
  and model ID, resolves a model's request credentials, reporting a failure as an error text, and
  starts a provider-neutral stream call, `streamSimple`, with a model, a completion context, and
  options. The call's result is its final assistant message, whose `stopReason` is `error`, with an
  `errorMessage`, when the request failed, and `aborted` when the `signal` of its options aborted.
  A stream call resolves the provider's credentials at each
  request, renewing an expiring OAuth token through the credential store, which the host locks
  while it writes so that sessions and processes sharing it renew a token once.
- A worker thread is a Node `Worker`: a thread with its own module instances and event loop,
  sharing no object with the thread that started it. Its `terminate()` ends it without running
  further code of it, and its exit is reported with an exit code. A value sent between threads,
  and a `register` request's `input`, is copied by the structured clone algorithm, which refuses
  functions, symbols, and other values it cannot copy.

## 8. Specification gaps {#gaps}

- A job terminated while it writes a file can leave that file partial: pi-dent gives a job no
  way to finish a write, so a job has to write its files atomically, to a temporary file that it
  then renames.
- A job sees only its input, the file system, the network, and its controller: no `pi` API,
  tool, UI, or in-memory state of its extension reaches the worker.
- pi-dent offers no lock between a job and its extension's main-thread code or between jobs; a
  lock of the extension's own has to tolerate a holder that was terminated without cleanup.
- An error that crosses threads loses its class and its properties other than the text this
  document names: the job's failure texts, a completion's rejection, the abort reason.
- Whether a job worker starts, nested in the host's own worker thread, from a bootstrap inside an
  asar archive, and whether jiti then loads an extension's module from inside that archive, is to
  be verified in a packaged Electron build; the worker check covers the bootstrap's start only,
  not the load of a job module.
- How a bundler emits the bootstrap as an entry, and which `file:` URL a bundled extension gives
  as `module`, are the bundler's.
- How jiti transforms a module, the TypeScript it accepts, and where it caches its output are
  jiti's.
- The schemas of the host's completion context, stream options, and assistant message are the
  host's; pi-dent passes them through.
- The time between `terminate()` and a worker's exit has no specified bound, and so neither has
  the wait of a queued job or of the `session_shutdown` handler beyond the stop grace.
- The usage of a completion whose stream call ends after its job's rows have settled is in no
  ledger row.
- `Task` `list` shows no figures for an extension row
  ([task-tool.md, `list`](task-tool.md#list)), though its ledger row can hold usage.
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
