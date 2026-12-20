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
  `{ ok: true, … }` with the fields of the action's section, or `{ ok: false, code, error }`,
  `error` being a text and `code` the code this document gives for the failure. When that `error`
  ends in `<cause>`, the result also has `detail`, that `<cause>` text; on any other failure it has
  no `detail` property. A request that fails a check changes nothing: no row is registered and no
  job is created.
- A request that is not an extensible object gets no `result` and changes nothing.
- A request whose `action` is not one of the four names gets
  `{ ok: false, code: "unknown-action", error: "action must be \"probe\", \"register\", \"find\" or \"cancel\"" }`.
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

pi-dent reads no other field of a `probe` request. Its result is
`{ ok: true, api: 2, workers, ready }`:

- `workers` tells the state of the worker check ([job worker](#worker)): `"pending"` until the
  check has finished, then `true` when it succeeded and `false` when it failed.
- `ready` is a promise that fulfils with `true` when the worker check succeeds and with `false`
  when it fails, and never rejects; once the check has finished, it is already fulfilled. The
  request is not copied, so the extension gets the promise itself.

A `probe` registers nothing and needs no live task registry. While `workers` is not `true`, every
`register` is refused ([`register`](#register)); once it is `false`, it stays `false`, and the
extension can run its job module itself ([job module](#module)).

## 3. `register` {#register}

A `register` request asks for one task row of kind `extension`
([task.md, task kinds](task.md#task-kinds)) in the registering session's task registry:

| Field        | Type      | Contract                                                                                                                                                                  |
| ------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`     | string    | `"register"`.                                                                                                                                                             |
| `extension`  | string    | The registering extension's name: it matches `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` and is at most 64 characters long.                                                           |
| `label`      | string    | The row's `label` ([task-registry.md, task row](task-registry.md#task-row)); it holds a character that is not white space.                                                |
| `key`        | string?   | The job key: requests of one `extension` with equal keys join one job ([joining](#joining)); compared as strings, without normalization. Absent: the request never joins. |
| `toolCallId` | string?   | The tool-call ID of the tool call that makes the request.                                                                                                                 |
| `module`     | string    | The job module ([job module](#module)): a `file:` URL of the module whose `run` the job's worker calls ([job worker](#worker)).                                           |
| `input`      | any?      | The job's input, a value the structured clone algorithm accepts ([host terms](#host-terms)), plain JSON in practice. Absent: `undefined`.                                 |
| `output`     | string?   | What becomes of the text the job's worker writes to its standard output and standard error ([job worker](#worker)): `"progress"` or `"discard"`. Absent: `"progress"`.    |
| `onEnd`      | function? | Called once on the main thread when the job has ended ([job end](#job-end)).                                                                                              |

pi-dent MUST check the request in this order and answer the first failure with
`{ ok: false, code, error }`, `error` being the text and `code` the code of its row:

| Failure                                                               | `error`                                                             | `code`                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------- |
| `extension` is not a string of that pattern and length                | `invalid extension name`                                            | `invalid-request`     |
| `label` is not a string holding a character that is not white space   | `label must be a string with a character that is not white space`   | `invalid-request`     |
| `key` is present and is not a non-empty string                        | `key must be a non-empty string`                                    | `invalid-request`     |
| `toolCallId` is present and is not a string                           | `toolCallId must be a string`                                       | `invalid-request`     |
| `module` is not a string that parses as a URL whose scheme is `file:` | `module must be a file: URL`                                        | `invalid-request`     |
| The structured clone algorithm refuses `input`                        | `input must be a value that structured clone accepts`               | `invalid-request`     |
| `output` is present and is neither `"progress"` nor `"discard"`       | `output must be "progress" or "discard"`                            | `invalid-request`     |
| `onEnd` is present and is not a function                              | `onEnd must be a function`                                          | `invalid-request`     |
| The registering session's task registry is not live                   | `task registry is not live: <cause>`, `<cause>` per the table below | `registry-not-live`   |
| The worker check has not finished ([job worker](#worker))             | `job workers are not checked yet`                                   | `workers-pending`     |
| The worker check has failed                                           | `job workers are not available`                                     | `workers-unavailable` |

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
that joins a job has its `module`, `input`, `output`, and `onEnd` checked and then left unused:
the job keeps those of its creating request, and `joined` `true` tells the extension so.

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

A job is live from its creation until it leaves the job table ([job end](#job-end)). It is
stopping from the first of these moments until it leaves the job table: its first cancel
([cancellation and stop grace](#cancellation)), and the arrival of its outcome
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
  has exited. Every other job starts at once. So, in one job table, an `extension` and `key` have
  at most one stopping job, at most one live job that is not stopping, and at most one job worker
  running at a time.
- pi-dent MUST start a job's worker at most once, and exactly once unless the job is cancelled
  before that start: in a microtask queued during the emission that created the job, or, for a
  queued job, in a microtask queued when the job it waits for leaves the job table. A job
  cancelled before that start, queued or not, is never started
  ([cancellation and stop grace](#cancellation)).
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
- pi-dent MUST pass the `execArgv` of
  [package.md, worker command-line options](package.md#worker-execargv), `[]` by default, when it
  starts the worker, so the bootstrap runs without the starting thread's Node command-line options.
  Worker constructor options, `stdout` and `stderr` among them, are not Node command-line options.
- The bootstrap MUST load the job's `module` through jiti, a dependency of the package
  ([package.md, package manifest](package.md#package-manifest)), so that a TypeScript module, and
  the TypeScript modules it imports, load from a `node_modules` directory and from an asar
  archive, where Node strips no types. It MUST create its jiti with no alias and no virtual
  module, unlike the jiti the host loads extensions with, so that a job module, and every module
  it imports, resolves each import from the importing module's own location as Node does, jiti
  adding only its handling of file extensions ([job module](#module)). The bootstrap then calls the
  module's `run` once, with the job's input and controller.
- The host can itself run in a worker thread; a job worker is then a nested worker. A job worker
  ends when the thread that started it ends, whatever the job is doing, and nothing settles its
  rows then: a host that ends that thread without the `session_shutdown` of
  [session end](#session-end) ends its jobs with it.
- The worker sends pi-dent its messages over one port: output (below), progress updates
  ([progress](#progress)), the start report ([job end](#job-end)), completion requests
  ([model completion](#complete)), and the outcome ([settlement](#settlement)). pi-dent MUST apply
  them in the order the worker sent them, so that whatever a worker sent before its outcome is
  applied before its rows settle with that outcome. A progress update or output that arrives after
  the job's rows have settled changes nothing; a start report that arrives before the job leaves
  the job table still sets `started` ([job end](#job-end)).
- Before it loads the job module, the bootstrap MUST replace the `write` function of the worker's
  `process.stdout` and of its `process.stderr`, through which the worker's `console` writes too,
  so that what the job writes to either goes to neither stream. The replacement takes a string as
  written, whatever encoding the call names, and bytes decoded as UTF-8 by one streaming decoder
  per stream, so that a character split across writes is kept whole; it returns `true` and
  calls the write's callback, when given, with no error. For a job whose `output` is `"progress"`
  ([`register`](#register)), it sends the text to pi-dent as output of that stream; for
  `"discard"`, it sends nothing.
- pi-dent MUST split the output of each of the two streams into lines as a `line` is split
  ([progress](#progress)), as one text per stream whatever the writes that carried it, and MUST
  append each line, once its line break is complete, to every running row of the job by
  `progress` ([task-registry.md, operations](task-registry.md#operations)), under the progress cap.
  A CR that ends the text received so far is a complete line break only once the stream's next
  text tells whether an LF follows it. The text after a stream's last complete line break is its
  unfinished line: before pi-dent settles the job's rows, by an outcome or by the stop grace
  ([cancellation and stop grace](#cancellation)), it MUST append each stream's unfinished line
  that is not empty, standard output's first; a CR still pending at that moment ends the line and
  is not part of it. An output line never becomes the job's latest entry
  ([progress](#progress)).
- pi-dent MUST start the worker with its `stdout` and `stderr` options set, so that nothing the
  worker's two streams still carry reaches the standard output or standard error of the process,
  and MUST discard what they carry; no failure is reported.
- The worker check tells whether this host can run job workers. In its factory call, once per
  extension instance, pi-dent MUST start one worker from the bootstrap, as it starts a job's, with
  no job; the factory call does not wait for it. The bootstrap then imports jiti and loads through
  it, as it loads a job module, the check fixture `lib/extension/job-worker-check.ts`: a
  TypeScript module beside the bootstrap that holds a type annotation and exports `ok` with the
  value `true`. It answers with one message, which tells that `ok` was `true` or carries an error
  text — the `<error>` ([settlement](#settlement)) of what the import or the load threw, or
  `the check fixture did not export ok as true` — and the worker ends. The check succeeds when the first kind
  of message arrives. It fails when the worker cannot be created, when the bootstrap answers with
  an error text, when the worker emits an error or exits before a message, and when no message has
  arrived one worker check limit after the start, in which case pi-dent terminates that worker.
  The worker check limit is 10000 ms. A failed check MUST be reported as one diagnostic
  ([config-file.md, diagnostics](config-file.md#diagnostics)) with the message
  `extension task API: job workers are not available: <error>`, `<error>` being the `message` of
  the error that the creation threw or the worker emitted, the bootstrap's error text,
  `the worker exited with code <code>`, or `no answer within <limit> ms`, `<limit>` the worker
  check limit in milliseconds. The check is made once, and its result does not change once it has
  finished; until then its state is pending ([`probe`](#probe)).

### 4.2 Job module {#module}

A job module is the module a `register` request names in `module`.

- The bootstrap calls the module's export `run` once, as `run(input, controller)`, `input` being
  the job's input ([`register`](#register)) and `controller` its controller
  ([controller](#controller)); the value `run` returns settles the job
  ([settlement](#settlement)). A module that cannot be loaded, or whose export `run` is not a
  function, fails the job at its start.
- `run` can rely on `input` and on the controller, and on nothing else of pi-dent or of its own
  extension. The worker shares no memory with the main thread: it has no `pi` API, tool, UI, or
  extension context, and none of the objects its extension holds there. It has the file system,
  the network, and the Node built-in modules.
- A module's imports resolve from its own location ([job worker](#worker)), with none of the
  host's aliases or virtual modules: a package the host supplies to extensions loads in a job
  worker only when it also resolves from there, and a module whose load imports one that does not
  fails the job at its start. An import of types only is erased and loads nothing.
- A module whose load imports `electron`, itself or through a module it imports, fails the job at
  its start where the host runs inside an Electron application: a worker thread cannot load
  `electron` there.
- Termination ([settlement](#settlement), [cancellation and stop grace](#cancellation)) runs none
  of the module's code: no `finally` block, no exit handler. pi-dent provides no lock and no shared
  state between a job and the main-thread code of its extension, or between jobs. Whatever they
  share — a file, a lock file — is the extension's to coordinate, and a lock that a terminated job
  held stays as that job left it; `onEnd` ([job end](#job-end)) tells the main thread that a job
  has ended and whether it was terminated.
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
Every value that crosses between the two threads is copied ([host terms](#host-terms)). An error
crosses as the text this document names for it — a job's failure text
([settlement](#settlement)), a completion's rejection ([model completion](#complete)), the cause
text of a cancel ([cancellation and stop grace](#cancellation)) — and keeps neither its class nor
any other property.

A job can outlive the attempt of the child session that registered it: which rows keep an attempt
from ending, and what the attempt's end does to the job's rows, are
[agent-tool.md, child session](agent-tool.md#child-session)'s. The child's extension context can
be stale from then ([host terms](#host-terms)). The main session's extension context, and so the
model registry that completions use ([model completion](#complete)), stays usable until every job
has left the job table at that session's end ([session end](#session-end)), since the host makes
it stale only after pi-dent's `session_shutdown` handler has returned.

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
  `TypeError` with code `invalid-update` and no `detail` property, and send nothing: an `update`
  that is not an object or carries none of the three fields, message
  `progress update must carry line, counts or label`; a `line` that is not a string, message
  `line must be a string`; a `counts` that breaks its contract, message
  `counts must map at most 32 names to finite numbers`; a `label` that breaks its contract, message
  `label must be a string with a character that is not white space`.
- A call that passes sends the update to the main thread and returns without waiting for it.
  pi-dent applies the updates of a job in the order of the worker's messages
  ([job worker](#worker)): in the order of their calls, in their order among the job's output
  lines, and, for every update sent before the job's outcome ([settlement](#settlement)), before
  the rows settle with that outcome. An update that arrives after the job's rows have settled
  changes nothing.
- To apply an update, pi-dent MUST, on every running row of the job, first replace `label` and
  `counts`, those given, by one `amend`, then append each line of `line` in order by `progress`
  ([task-registry.md, operations](task-registry.md#operations)); the progress cap applies, so a row
  keeps only its latest entries up to that cap, the oldest dropped without a report. The job
  keeps its counts and its latest entry, the last progress entry an update appended, for joining
  rows ([joining](#joining)); a line of the worker's output ([job worker](#worker)) never replaces
  it.
- pi-dent applies no rate limit: every call that passes reaches the rows.

### 4.5 Model completion {#complete}

`complete(request, options?)` runs one model completion on the main thread, through the model
registry of the main session of the job table ([event buses](#buses); [host terms](#host-terms)),
read from that session's extension context at each call, and returns a promise:

| Field              | Type         | Contract                                                                                                                                                                                            |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request.provider` | string       | The model's provider ID.                                                                                                                                                                            |
| `request.id`       | string       | The model's ID.                                                                                                                                                                                     |
| `request.context`  | object       | The host's completion context (system prompt, messages, tools), passed to the stream call unchanged.                                                                                                |
| `request.options`  | object?      | The host's provider-neutral stream options, `maxTokens` and `reasoning` among them, passed to the stream call unchanged, with the `signal` pi-dent adds; it holds no `signal` itself. Absent: none. |
| `options.signal`   | AbortSignal? | A signal of the worker whose abort aborts this completion alone.                                                                                                                                    |
| `options.timeout`  | integer?     | The completion's time limit in milliseconds, from 1 to 2147483647 inclusive, counted from the moment the completion is past its wait for the completion limit (below). Absent: no time limit.       |

Every failure rejects the promise with an `Error`, made in the worker, whose `message` is the text
this section gives and whose `code` is the code it gives. On a failure whose `message` ends in
`<error>`, the `Error` also has a `detail`, that `<error>` text; on any other failure it has no
`detail` property. `complete` never throws. A field of `request`, of `request.options`, or of
`options` whose value is `undefined` is absent.

The call first checks its arguments in the worker, in this order; the first failure rejects the
promise, and nothing is sent:

| Failure                                                                                                                                                                   | `message`                                                                            | `code`            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------- |
| `request` is not an object with a string `provider`, a string `id`, an object `context`, and an `options` that is absent or an object                                     | `invalid request: complete takes { provider, id, context, options? }, all cloneable` | `invalid-request` |
| `request.options` holds a `signal`                                                                                                                                        | `invalid request: pass the signal as options.signal`                                 | `invalid-request` |
| The structured clone algorithm refuses `request`                                                                                                                          | `invalid request: complete takes { provider, id, context, options? }, all cloneable` | `invalid-request` |
| `options` is neither absent nor an object, or its `signal` is present and is not an `AbortSignal`, or its `timeout` is present and is not an integer from 1 to 2147483647 | `invalid options: complete takes { signal?, timeout? }`                              | `invalid-options` |

A call that passes these checks when `options.signal` or the job's `signal` has already aborted
rejects with `aborted`, code `aborted`, and sends nothing. Any other call sends the request to the main thread,
and its promise settles with the first of these that the worker observes; the other is then
ignored:

- The abort of `options.signal` or of the job's `signal`: the promise rejects with `aborted`, code `aborted`, at
  once, without waiting for the main thread. For an abort of `options.signal`, the worker tells the
  main thread, and pi-dent MUST then abort that completion: its stream call when one has started,
  else its wait or its preparation, so that none starts.
- The main thread's answer. A final assistant message whose `stopReason` is neither `error` nor
  `aborted`, of a completion that has not timed out, resolves the promise with
  `{ text, stopReason, message }`: `message` is that message, `stopReason` its `stopReason`, and
  `text` the `text` of its content parts of type `text`, concatenated in order. Any other answer
  rejects it:

| Answer                                                                                                                       | `message`                                                                                                                                                         | `code`               |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| The request reached the main thread after the job's first cancel or after its outcome                                        | `aborted`                                                                                                                                                         | `aborted`            |
| The completion was aborted for a cause other than its time limit, or its final assistant message's `stopReason` is `aborted` | `aborted`                                                                                                                                                         | `aborted`            |
| The completion's time limit passed                                                                                           | `timed out after <timeout> ms`, `<timeout>` the `options.timeout`                                                                                                 | `timed-out`          |
| The model registry holds no model of that provider and ID                                                                    | `model not found: <provider>/<id>`                                                                                                                                | `model-not-found`    |
| The model's request credentials do not resolve                                                                               | `credentials failed: <error>`, `<error>` the registry's error text                                                                                                | `credentials-failed` |
| The stream call throws, or its final assistant message's `stopReason` is `error`                                             | `provider error: <error>`, `<error>` the `message` of what was thrown, or the assistant message's `errorMessage`, or `unknown error` when that is absent or empty | `provider-error`     |
| The structured clone algorithm refuses the final assistant message that would resolve the promise                            | `unsendable message: <error>`, `<error>` the `message` of the clone failure                                                                                       | `unsendable-message` |

On the main thread:

- pi-dent MUST answer `aborted`, without a model lookup, every completion request that reaches the
  main thread after the job's first cancel ([cancellation and stop grace](#cancellation)) or after
  its outcome ([settlement](#settlement)).
- For every other request, once the completion is past its wait for the completion limit, pi-dent
  MUST, in this order, look the model up by provider and ID, resolve its request credentials, and
  start the provider-neutral stream call (`streamSimple`) with the model, `request.context`, and
  `request.options` with a `signal` of pi-dent's own; it awaits the call's final assistant message
  and streams nothing to the job. The lookup and the credentials are those of each call, never
  kept from an earlier one, so an expiring token is renewed as for any request of the session.
- A cancel of the job, and the arrival of its outcome, abort every completion of the job, waiting
  or past its wait.
- A completion with an `options.timeout` times out when that many milliseconds have passed since
  it was past its wait and its stream call has not ended: during the lookup, the credentials, or
  the call. pi-dent MUST then abort the completion and answer `timed out after <timeout> ms`,
  whatever the stream call then returns. The time a completion waits for the completion limit
  does not count. Without an `options.timeout`, pi-dent sets no time limit.
- The completion limit is 4. At most that many completions of one `extension`, counted across
  all its jobs of the job table, are past their wait at a time: a further one waits before its
  model is looked up, and waiting completions proceed in the order their requests reached the main
  thread. A completion stops counting when its stream call has ended or it has failed before one;
  a waiting completion that is aborted leaves the queue.
- For every completion whose stream call ends with a final assistant message, whatever its
  `stopReason` and whatever the answer, pi-dent MUST add that message to the `usage` of the job's
  first row, the row its creating request registered
  ([task-registry.md, task row](task-registry.md#task-row)), while that row is running: through
  `amend`, as an assistant message is added to a usage sum
  ([agent-tool.md, usage](agent-tool.md#usage)), the row's `usage` being a zero usage sum while
  absent. Each addition is written to the task ledger
  ([task-ledger.md, write rules](task-ledger.md#write-rules)), whose derived figures then count it
  in the session usage and the agent figures of the row's session, and in the cumulative usage
  and the agent figures of the row's ancestors
  ([task-ledger.md, derived figures](task-ledger.md#derived-figures)), and is added to the usage
  tally at the same time ([agent-tool.md, usage](agent-tool.md#usage)). The other rows of the job
  get no `usage`, so each completion is counted once.

### 4.6 Settlement {#settlement}

The bootstrap awaits the value `run` returns, as `await` does, and reports the job's outcome to
the main thread. pi-dent settles every running row of the job with the first outcome that
arrives, in the order the job's requests registered the rows, whatever registry holds each row by
then:

| Outcome                                                                                                             | `status`      | `result`                                                                                                          | `code`            |
| ------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------- |
| The value is an object whose `status` is `"completed"`, `"failed"`, or `"cancelled"` and whose `result` is a string | That `status` | That `result`.                                                                                                    | absent            |
| Any other value                                                                                                     | `failed`      | `Extension task settled with an invalid value: expected { status, result }.`                                      | `invalid-outcome` |
| `run` throws, or the awaited value rejects                                                                          | `failed`      | `Extension task failed: <error>`                                                                                  | `run-failed`      |
| The worker cannot be created, the bootstrap cannot load `module`, or `module` exports no function `run`             | `failed`      | `Extension task could not start: <error>`, `<error>` being `the module exports no run function` in the last case. | `start-failed`    |
| The worker emits an error before an outcome arrives                                                                 | `failed`      | `Extension task worker failed: <error>`                                                                           | `worker-failed`   |
| The worker exits before an outcome arrives                                                                          | `failed`      | `Extension task worker exited before it settled (code <code>)`, `<code>` the worker's exit code.                  | `worker-exited`   |

Each outcome pi-dent makes carries the `code` the table gives; an outcome the value gives has none.
`onEnd` receives it ([job end](#job-end)).

`<error>` is the `message` of the error, or the error converted to a string when it carries no
readable string `message`, or `an error that cannot be read or converted to a string` when that
conversion throws. It is read in the thread where the error arises; the error reaches the main
thread as that text alone. The bootstrap reads `status` and `result` in the worker, and nothing
else of the value crosses. A `process.exit` call in the worker ends the worker, not the process.

- When the outcome arrives, pi-dent MUST append the unfinished lines of the worker's output
  ([job worker](#worker)), settle the rows, abort the job's completions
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
([task-registry.md, task row](task-registry.md#task-row)). A cancel of any running row of a job,
and a `cancel` request that names the job ([`cancel`](#cancel)), cancel the job, for every one of
its rows. The cause text of a cancel is `killed with Task kill` for a `Task` `kill`
([task-tool.md, `kill`](task-tool.md#kill)), `killed by the user from the task browser` for a
browser kill ([task-browser.md, kill key](task-browser.md#kill-key)), `its task registry ended`
for a `cancelAll` ([task-registry.md, operations](task-registry.md#operations)), and, for a
`cancel` request, the text that section gives. A job keeps the cause text of its first cancel; a
later cancel of the same job changes nothing.

- When the job's worker has been started, pi-dent MUST have the controller's `signal` abort in the
  worker, with an `Error` made there whose `name` is `AbortError`, whose `message` is the cause
  text, and whose `code` is `aborted` and which has no `detail` property, and MUST abort every
  completion of the job ([model completion](#complete)). The job is then stopping, and its rows
  settle when its outcome arrives ([settlement](#settlement)). A worker that does not return to
  its event loop, one in a synchronous loop for example, never sees the abort.
- The stop grace is 1000 ms. When no outcome of the job has arrived one stop grace after its first
  cancel, pi-dent MUST settle every running row of the job `cancelled` with the result
  `Extension task did not stop within <grace> ms of cancellation: <reason>` and code
  `stop-timeout`, `<grace>` the stop grace in milliseconds and `<reason>` the cause text, and MUST
  terminate the worker. Termination ends the worker whatever it runs, a synchronous loop included,
  and with it the timers and sockets it holds. The job leaves the job table when the worker has
  exited.
- The stop grace is all the time a cancelled job has, from its cancel, for its last write and for
  releasing a lock of its own. What a terminated job left undone is the main thread's to clean up,
  from `onEnd` ([job end](#job-end)).
- A job cancelled before its worker is started, queued or not, leaves the job table at once, and
  pi-dent MUST settle every running row of it `cancelled`, in a microtask queued at the cancel,
  with the result `Extension task cancelled before it started: <reason>` and code
  `cancelled-before-start`, `<reason>` the cause text.

### 4.8 Job end {#job-end}

A job ends when it leaves the job table: at the exit of its worker
([settlement](#settlement), [cancellation and stop grace](#cancellation)), or at its cancel when
its worker was never started. When a job ends whose creating request gave an `onEnd`
([`register`](#register)), pi-dent MUST call that `onEnd` once, on the main thread, with one
object:

| Field        | Type    | Value                                                                                                                                                                                                           |
| ------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`     | string  | The status the job's rows settled with: `completed`, `failed`, or `cancelled`.                                                                                                                                  |
| `result`     | string  | The result text the job's rows settled with, whole.                                                                                                                                                             |
| `code`       | string? | The `code` of the outcome when pi-dent made it ([settlement](#settlement), [cancellation and stop grace](#cancellation)); absent when the job's own value gave the status.                                      |
| `started`    | boolean | `true` when the bootstrap reported that it called `run`; `false` for a job cancelled before its worker was started, for one that could not start, and for one whose worker failed or exited before that report. |
| `terminated` | boolean | `true` when the stop grace settled the job's rows and pi-dent terminated the worker for it ([cancellation and stop grace](#cancellation)); else `false`.                                                        |

- The bootstrap MUST send the start report just before it calls `run`.
- pi-dent MUST call `onEnd` in a microtask queued when the job leaves the job table, queued before
  the microtask that starts a job queued behind it ([extension job](#job)), so that `onEnd` has
  returned before that job's worker is started. For a job cancelled before its worker was started,
  that microtask is queued after the one that settles its rows.
- pi-dent does not wait for a promise `onEnd` returns: only what `onEnd` does before it returns
  precedes the start of a job queued behind it, so cleanup that must precede that job is
  synchronous. When `onEnd` throws, or returns a promise
  that rejects, pi-dent MUST report one diagnostic
  ([config-file.md, diagnostics](config-file.md#diagnostics)) with the message
  `extension <extension>: onEnd of job <taskId> failed: <error>`, `<extension>` the job's
  `extension`, `<taskId>` the task ID of the job's first row, and `<error>` as in
  [settlement](#settlement); the job's rows and the job table are unaffected.
- A job whose worker ends with the thread that started it ([job worker](#worker)) gets no `onEnd`
  call.

### 4.9 Session end {#session-end}

When the main session's task registry ends — session replacement, close, host shutdown, or reload
([task-registry.md, registry end and adoption](task-registry.md#registry-end)) — pi-dent MUST cancel
every job of the job table, as a `cancelAll` cancels it ([cancellation and stop grace](#cancellation)),
whether or not its rows are in that registry. pi-dent's handler of the main session's
`session_shutdown` MUST NOT return before every job so cancelled has left the job table: it waits
at most one stop grace after that end, and then for the exit of the workers it has terminated.
The `onEnd` ([job end](#job-end)) of each job so cancelled is called before that handler returns,
and can follow the extension's own `session_shutdown` handler.
The end of a child session's attempt is not a session end: what it does to the rows of a job is
[agent-tool.md, child session](agent-tool.md#child-session)'s.

## 5. `find` {#find}

A `find` request carries `extension` and `key`, checked in that order as in [`register`](#register),
with code `invalid-request`, `key` being required: a request without one gets
`{ ok: false, code: "invalid-request", error: "key must be a non-empty string" }`.
Its result is `{ ok: true, live, stopping, input?, taskId? }`:

- `live` is `true` when the job table holds a live job of that `extension` and `key`, stopping and
  queued jobs included.
- `stopping` is `true` when the job table holds such a job and every one it holds is stopping, so
  that a `register` with that `key` would create a queued job ([joining](#joining)); else `false`.
- `input` is a structured clone, made for this result, of the input of the job a `register` with
  that `key` would join, or of the stopping job when `stopping` is `true`. It is absent when `live`
  is `false` and when that input is `undefined`.
- `taskId`, present only when the registering session's task registry holds a running row of such
  a job, is the first such row in registration order.

A `find` registers nothing and needs no live task registry; before the main session has started,
the job table holds no job, so `live` is `false`.

## 6. `cancel` {#cancel}

A `cancel` request names the jobs to cancel by `key` or by `taskId`:

| Field       | Type    | Contract                                                                                                                                                                                                     |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `action`    | string  | `"cancel"`.                                                                                                                                                                                                  |
| `extension` | string  | The extension's name, as in [`register`](#register).                                                                                                                                                         |
| `key`       | string? | A job key: the request names every live job of that `extension` and `key`.                                                                                                                                   |
| `taskId`    | string? | The task ID of a row registered for a job of that `extension`, by the job's creating request or by a joining one, whichever task registry holds the row by now: the request names that job while it is live. |
| `reason`    | string? | The cause text of the cancel, in place of `cancelled by its extension`.                                                                                                                                      |

pi-dent MUST check the request in this order and answer the first failure with
`{ ok: false, code, error }`, `code` always `invalid-request`:

| Failure                                                                                                                          | `error`                                                            |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `extension` is not a string of the pattern and length of [`register`](#register)                                                 | `invalid extension name`                                           |
| Both `key` and `taskId` are present, or neither is                                                                               | `cancel takes exactly one of key and taskId`                       |
| `key` is present and is not a non-empty string                                                                                   | `key must be a non-empty string`                                   |
| `taskId` is present and is not a non-empty string                                                                                | `taskId must be a non-empty string`                                |
| `reason` is present and is not a string that holds, once its control characters are removed, a character that is not white space | `reason must be a string with a character that is not white space` |

The control characters are U+0000 to U+001F and U+007F to U+009F.

pi-dent MUST cancel every job the request names that is not cancelled yet
([cancellation and stop grace](#cancellation)), the cause text being the request's `reason` with
its control characters removed, or `cancelled by its extension` when it gives none. The request
consumes no row: the rows settle and are delivered as those of any cancelled job. Its result is
`{ ok: true, cancelled }`: `cancelled` is `true` when the request names at least one live job,
stopping and queued jobs included, whether or not this request is that job's first cancel, and
`false` when it names none — no live job has that `key`, or `taskId` is the task ID of no row of
a live job of that `extension` — in which case the request changes nothing. A `cancel` needs no
live task registry, and it reaches a job whichever task registries hold its rows. A `register`
with the `key` of a job a `cancel` has cancelled does not join that job: it creates a job, queued
while the cancelled one is still stopping ([joining](#joining)).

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
- Output a job writes past the bootstrap's replaced `write` functions is not captured. What still
  reaches the worker's own standard streams is discarded ([job worker](#worker)). What is written
  to the process's file descriptors 1 and 2 directly, by native code or by a file-system write to
  them, reaches the standard output and standard error of the process: pi-dent cannot intercept it.
- Whether a job worker starts, nested in the host's own worker thread, from a bootstrap inside an
  asar archive, and whether jiti then loads an extension's module from inside that archive, is to
  be verified in a packaged Electron build. The worker check covers the bootstrap's start and
  jiti's load of the check fixture beside it, not the load of any job module.
- How a bundler emits the bootstrap as an entry and keeps the check fixture beside it, and which
  `file:` URL a bundled extension gives as `module`, are the bundler's.
- How jiti transforms a module, the TypeScript it accepts, the file extensions it tries when it
  resolves an import, and where it caches its output are jiti's.
- Which Node command-line options a job worker inherits from its starting thread, and their
  effect on the bootstrap, are the host's.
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
