# Task ledger specification

This document specifies the task ledger: the database in which the pi-dent processes of one
machine keep a permanent history of every task and of each main session's own usage. It owns the
ledger's location, format and version, its tables, when rows are written, how rows of ended
processes are settled, concurrent access, failures, and the figures derived from the rows. The
task row and task registry are owned by [task-registry.md](task-registry.md); the usage sum by
[agent-tool.md, usage](agent-tool.md#usage); the surfaces that show ledger figures by
[task-tool.md, `list`](task-tool.md#list), and [session-tool.md, result](session-tool.md#result).

The task ledger is not derived data: no other file holds its rows, so pi-dent never deletes,
resets, or rewrites the file. It is neither a task record ([task-record.md](task-record.md)),
which serves only rebuild and `resume` and is deleted on consume, nor the local session store
([session-store.md](session-store.md)), nor the session index ([session-index.md](session-index.md)).

## 1. Location and format {#location}

The task ledger is one SQLite database file in write-ahead-log journal mode, opened with a busy
timeout of 10 ms. Its path is the value of the environment variable `PI_DENT_TASKS_DB`, used as
given, when set and non-empty, else `tasks-v1.sqlite` in the
[pi-dent directory](config-file.md#pi-dent-dir). The path is read when the ledger is opened.

The format version is `1` and is recorded as the database's `user_version`. Each extension
instance MUST open the ledger once, at the first `session_start` of its main session, and MUST,
in this order:

1. When the ledger path and the path of the local session store
   ([session-store.md, location and format](session-store.md#location)) or of the session index
   ([session-index.md, location and format](session-index.md#location)) name the same file — when both exist, they
   have the same device and inode; otherwise their resolved paths are equal — make the ledger
   unusable ([failures](#failures)) without opening the file.
2. Create the file's directory and the file when absent.
3. When `user_version` is `0` and the database holds no table: create the schema of [schema](#schema)
   and set `user_version` to `1`, inside one transaction begun with `BEGIN IMMEDIATE`, so that of
   two processes opening an absent file the second finds the first's schema; a creation that
   fails is rolled back whole.
4. When `user_version` is `1`: use the database, creating the `task_tags` table and its index of
   [schema](#schema) when the database has none, inside one transaction begun with
   `BEGIN IMMEDIATE`.
5. Otherwise: leave the file unchanged; the ledger is unusable ([failures](#failures)).
6. Run the sweep of [sweep](#sweep).

A ledger file of another format version (`tasks-v<n>.sqlite`) MUST NOT be read, changed, or
deleted. No ledger row is ever deleted: the ledger keeps every row for as long as the file
exists, and the `task_tags` rows of a ledger row with it ([ledger tag row](#tag-row)).

## 2. Schema {#schema}

The schema is exactly these statements; the table, column, and index names are normative:

```sql
CREATE TABLE sessions (
  session_id   TEXT    PRIMARY KEY,
  session_file TEXT,
  cwd          TEXT    NOT NULL,
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  input        INTEGER NOT NULL,
  output       INTEGER NOT NULL,
  cache_read   INTEGER NOT NULL,
  cache_write  INTEGER NOT NULL,
  cost         REAL    NOT NULL,
  turns        INTEGER NOT NULL,
  tool_calls   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE tasks (
  row_id        TEXT    PRIMARY KEY,
  session_id    TEXT    NOT NULL,
  task_id       TEXT    NOT NULL,
  parent_id     TEXT,
  resumes_id    TEXT,
  fleet_query   INTEGER NOT NULL,
  kind          TEXT    NOT NULL,
  background    INTEGER NOT NULL,
  cwd           TEXT    NOT NULL,
  agent         TEXT,
  label         TEXT    NOT NULL,
  model         TEXT,
  status        TEXT    NOT NULL,
  dispatched    INTEGER NOT NULL,
  started_at    INTEGER NOT NULL,
  settled_at    INTEGER,
  updated_at    INTEGER NOT NULL,
  owner_pid     INTEGER NOT NULL,
  owner_started INTEGER NOT NULL,
  session_path  TEXT,
  result_path   TEXT,
  input         INTEGER,
  output        INTEGER,
  cache_read    INTEGER,
  cache_write   INTEGER,
  cost          REAL,
  turns         INTEGER,
  tool_calls    INTEGER
);
CREATE INDEX tasks_session ON tasks (session_id, task_id);
CREATE INDEX tasks_parent ON tasks (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX tasks_session_path ON tasks (session_path) WHERE session_path IS NOT NULL;
CREATE INDEX tasks_running ON tasks (status) WHERE status = 'running';
CREATE TABLE task_tags (
  row_id TEXT NOT NULL,
  key    TEXT NOT NULL,
  value  TEXT NOT NULL,
  PRIMARY KEY (row_id, key)
) WITHOUT ROWID;
CREATE INDEX task_tags_key_value ON task_tags (key, value);
```

Times are milliseconds since the Unix epoch. A `tasks` row is a ledger row; a `sessions` row is a
ledger session row; a `task_tags` row is a ledger tag row ([ledger tag row](#tag-row)). The ledger
session ID of a session is its own session ID for a main session,
and for a child session the ledger session ID of the session that dispatched it, recursively.

### 2.1 Ledger session row {#session-row}

One per main session, holding the main session's own usage, never that of its tasks:

| Column                                                 | Contract                                                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session_id`                                           | The main session's ID.                                                                                                                                                                                                         |
| `session_file`                                         | Absolute path of the main session's session file; null when the session has none (`--no-session`).                                                                                                                             |
| `cwd`                                                  | The main session's working directory.                                                                                                                                                                                          |
| `started_at`                                           | Time of the row's insertion; never changed afterwards.                                                                                                                                                                         |
| `updated_at`                                           | Time of the row's latest write.                                                                                                                                                                                                |
| `input`, `output`, `cache_read`, `cache_write`, `cost` | The sums of the input, output, cache-read, and cache-write token counts and of the cost of the counted entries' host `usage`, as [footer.md, stats line](footer.md#stats-line), sums its session totals; `cost` in US dollars. |
| `turns`                                                | The number of assistant-message entries of the session, on every branch, with or without a host `usage`, that are not entries copied by a fork (below).                                                                        |
| `tool_calls`                                           | The number of tool calls ([agent-tool.md, usage](agent-tool.md#usage)) of the assistant messages of the entries `turns` counts.                                                                                                |

The counted entries are the entries of the session, on every branch, as the host holds them,
that [footer.md, stats line](footer.md#stats-line), sums into its session totals, except:

- A tool result message whose tool name is `Agent`. The usage of an `Agent` dispatch is in its
  ledger row; any host `usage` on its tool result was put there by another extension.
- An entry copied by a fork. When the session header carries a string `parentSession`, the host
  made the session from another session file, keeping the copied entries' `timestamp`s; an entry
  whose `timestamp` is earlier than the header's `timestamp` is then a copied entry. Both
  `timestamp`s are date-times ([schedule-tool.md, time values](schedule-tool.md#time-values)), compared as
  instants.

A tool result that a pi-dent tool returns MUST NOT carry a host `usage`, and pi-dent's handlers of
the host's tool-result event MUST NOT set one. The host adds the `usage` of a nested call's result to
the tool result message of the call that made it, so with this rule a `Script` run's nested
`Agent` calls add nothing to the run's tool result.

> Note (non-normative): the host totals that the footer shows count both exceptions; the ledger
> session row leaves them out so that the session usage of [derived figures](#derived-figures) counts each message once.

The six usage columns form a usage sum ([agent-tool.md, usage](agent-tool.md#usage)) whose fields
`input`, `output`, `cacheRead`, `cacheWrite`, `cost`, and `turns` are the columns of those names,
`cache_read` being `cacheRead` and `cache_write` being `cacheWrite`. `tool_calls` is not a field
of the usage sum.

### 2.2 Ledger row {#ledger-row}

One per task row ([task-registry.md, task row](task-registry.md#task-row)) of every task kind,
foreground and background, at any depth of the task tree, a `Fleet` query dispatch's row
included ([task-registry.md, ownership](task-registry.md#ownership)). An invocation that registers no task
row ([task.md, task kinds](task.md#task-kinds)) has no ledger row; a pre-start rejection, which registers
one, has one.

| Column                                                          | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `row_id`                                                        | A random UUID, version 4 ([RFC 9562], Section 5.4), in its lowercase hyphenated text form, drawn when the task row is registered.                                                                                                                                                                                                                                                                                                                                                  |
| `session_id`                                                    | The ledger session ID of the invoking session ([task.md, host terms](task.md#host-terms)); for a `Fleet` query dispatch, that of the target session, its dispatching session; for an `extension` row, that of its registering session ([extension-task-api.md, event buses](extension-task-api.md#buses)).                                                                                                                                                                         |
| `task_id`                                                       | The task row's task ID. It is not unique: a task ID is unique only among the rows of one process ([task-registry.md, task row](task-registry.md#task-row)), and another process can repeat one.                                                                                                                                                                                                                                                                                    |
| `parent_id`                                                     | The `row_id` of the parent row ([parent row](#parent-row)), else null.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `resumes_id`                                                    | For an `agent` row of a `resume` dispatch, the `row_id` of the row it continues ([write rules](#write-rules)), else null.                                                                                                                                                                                                                                                                                                                                                          |
| `fleet_query`                                                   | `1` for a `Fleet` query dispatch's row, else `0`.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `kind`                                                          | The task kind: `agent`, `script`, `bash`, or `extension`.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `background`                                                    | `1` when the row's `background` is `true`, else `0`.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cwd`                                                           | The invoking session's working directory, the registering session's for an `extension` row, until `dispatched` becomes `1`; then the working directory the task runs in: the dispatch plan's resolved cwd for an `agent` row ([agent-tool.md, dispatch plan](agent-tool.md#dispatch-plan)), the call's working directory ([task.md, the `cwd` parameter](task.md#cwd-parameter)) for a `script` or `bash` row, the registering session's working directory for an `extension` row. |
| `agent`                                                         | The row's agent identity for an `agent` row once set; else null.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `label`                                                         | The row's `label`, unchanged: not the display label.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `model`                                                         | The row's `model` for an `agent` row once set; else null.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `status`                                                        | `running`, `completed`, `failed`, `cancelled`, or `interrupted` ([write rules](#write-rules) and [settling rows of ended processes](#settling)).                                                                                                                                                                                                                                                                                                                                   |
| `dispatched`                                                    | `0` until the task's pre-start checks have passed, then `1`; a pre-start rejection's row keeps `0`.                                                                                                                                                                                                                                                                                                                                                                                |
| `started_at`                                                    | The row's `startedAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `settled_at`                                                    | Null while `status` is `running`; then the settlement time of [write rules](#write-rules) and [settling rows of ended processes](#settling).                                                                                                                                                                                                                                                                                                                                       |
| `updated_at`                                                    | Time of the row's latest write.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `owner_pid`                                                     | Process ID of the process that inserted the row.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `owner_started`                                                 | That process's start time: the current time less the process's uptime, computed once per process.                                                                                                                                                                                                                                                                                                                                                                                  |
| `session_path`                                                  | For an `agent` row, its `sessionPath` once set: the session file of the dispatch's child session, the source file of a `resume`. For a `script` row, its tool log path ([script-tool.md, tool log](script-tool.md#tool-log)) once the tool log is created. Else null.                                                                                                                                                                                                              |
| `result_path`                                                   | The row's `resultPath` once settled with one: a result spill ([agent-tool.md, result contract](agent-tool.md#result-contract); [extension-task-api.md, settlement](extension-task-api.md#settlement)) or an output file ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery); [bash-tool.md, output capture](bash-tool.md#output-capture)). Else null.                                                                                                         |
| `input`, `output`, `cache_read`, `cache_write`, `cost`, `turns` | For an `agent` row, the row's usage sum ([agent-tool.md, usage](agent-tool.md#usage)), mapped to columns as in [ledger session row](#session-row), a zero usage sum while the row's `usage` is absent; for an `extension` row, the row's usage sum once the row has a `usage` ([extension-task-api.md, model completion](extension-task-api.md#complete)), null before; null for a `script` or `bash` row.                                                                         |
| `tool_calls`                                                    | For an `agent` or `script` row, the row's `toolCalls` ([task-registry.md, task row](task-registry.md#task-row)); null for a `bash` or `extension` row.                                                                                                                                                                                                                                                                                                                             |

A task row's ledger row is the one inserted for it ([write rules](#write-rules)), or, for a row a rebuild inserts,
the one [rebuild](#rebuild) finds; a task row registered while the ledger was unusable has none.

The task's pre-start checks have passed: for an `agent` row, when the usage tally counts the
dispatch ([agent-tool.md, usage](agent-tool.md#usage)); for a `script` row, when the call has
passed the checks of [script-tool.md, validation](script-tool.md#validation); for a `bash` row, when it has
passed those of [bash-tool.md, validation](bash-tool.md#validation); for an `extension` row, when its
extension job's worker is started ([extension-task-api.md, extension job](extension-task-api.md#job)),
which is at registration for a row that joins a job already started.

### 2.3 Ledger tag row {#tag-row}

One per tag of a ledger row's task row ([task-registry.md, tags](task-registry.md#tags)):

| Column   | Contract                                           |
| -------- | -------------------------------------------------- |
| `row_id` | The `row_id` of the ledger row the tag belongs to. |
| `key`    | The tag's key, verbatim.                           |
| `value`  | The tag's value, verbatim.                         |

- The `register` write ([write rules](#write-rules)) MUST insert one `task_tags` row per tag of
  the task row ([task-registry.md, tags](task-registry.md#tags)), in the transaction that inserts the
  ledger row.
- No other write inserts or changes a `task_tags` row, and a rebuild inserts none. pi-dent-agent
  MUST NOT delete the `task_tags` rows of a ledger row. A `task_tags` row whose `row_id` names no
  ledger row can come only from a change made to the file outside pi-dent-agent; the sweep MUST
  delete every such row ([sweep](#sweep)).
- A ledger row inserted before the table existed, or by an older pi-dent-agent, has no `task_tags`
  row and reads as a row without tags. pi-dent-agent MUST NOT backfill tags.
- A reader filters by tag in SQL, served by the index `task_tags_key_value`: pi-dent-agent offers
  no filter by tag.

The format version stays `1` ([location and format](#location)): a table changes nothing an older
pi-dent-agent sharing the file reads or writes, which keeps working and writes ledger rows without
tags.

## 3. Writes {#writes}

Writes are applied in the process's ledger order ([concurrent access](#concurrent-access)); a ledger write MUST NOT change the
outcome of any task.

### 3.1 Parent row {#parent-row}

The parent row of a task row is, the first rule that applies winning:

1. For a task row registered by a nested call ([script-tool.md, tool functions](script-tool.md#tool-functions)) of a
   `Script` run: the run's ledger row. The host reports, for each tool execution started through
   its nested-call function, the tool call ID of the call that started it; pi-dent maps that ID
   to the `Script` row it registered.
2. When the session the row's dispatch runs in — the invoking session of an `Agent`, `Script`, or
   `Bash` row, the registering session of an `extension` row
   ([extension-task-api.md, event buses](extension-task-api.md#buses)), the target session of a
   `Fleet` query dispatch ([ledger row](#ledger-row), `session_id`) — is a child session: the ledger row of the dispatch whose child session it is.
3. Otherwise, none.

Rule 2 covers the rows of an attempt's task registry, whose parent is the row the registry is
attached to ([task-registry.md, nesting](task-registry.md#nesting)), and a `Fleet` query dispatch whose
target is a child session. A row's `parent_id` MUST NOT change after insertion: adoption
([task-registry.md, registry end and adoption](task-registry.md#registry-end)) moves the task row, not its ledger row.

### 3.2 Write rules {#write-rules}

For every task row registered while the ledger is usable, the extension MUST make these writes,
each setting `updated_at` to the time it is issued:

| Moment                                                                                                                                                                      | Write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register` ([task-registry.md, operations](task-registry.md#operations))                                                                                                    | Insert the ledger row with the columns of [ledger row](#ledger-row), `status` `running`, `dispatched` `0`, and `resumes_id`, `settled_at`, and `result_path` null, and insert one ledger tag row per tag of the task row ([ledger tag row](#tag-row)), in the same transaction.                                                                                                                                                                                                                                                                                       |
| An `amend` that changes the row's `label`, `agent`, `model`, or `sessionPath`; the creation of a `script` row's tool log                                                    | Set `label`, `agent`, `model`, and `session_path` to their new values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| The task's pre-start checks pass ([ledger row](#ledger-row))                                                                                                                | Set `dispatched` to `1` and `cwd` to the working directory the task runs in; for a `resume` dispatch, set `resumes_id`: for a `resume` given as a task ID or a session file stem ([agent-tool.md, continuation (`resume`)](agent-tool.md#resume)), the `row_id` of the resolved row, as for a path of a call that carries host tags; for any other path, the `row_id` of the ledger row, other than this one, with the latest `started_at` among those whose `session_path` equals, as text, the session file path the `resume` resolves to. Null when there is none. |
| An assistant message is added to the row's `usage` ([agent-tool.md, usage](agent-tool.md#usage); [extension-task-api.md, model completion](extension-task-api.md#complete)) | Set the six usage columns to the row's usage sum and, for an `agent` row, `tool_calls` to the row's `toolCalls`, whatever the ledger row's `status`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A `script` row's run starts a nested call ([script-tool.md, tool log](script-tool.md#tool-log))                                                                             | Set `tool_calls` to the row's `toolCalls`, whatever the ledger row's `status`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `settle`                                                                                                                                                                    | When the ledger row's `status` is `running`: set `status` to the row's terminal `status`, `settled_at` to its `settledAt`, and `result_path` to its `resultPath`. Otherwise change nothing.                                                                                                                                                                                                                                                                                                                                                                           |

Recovery attempts ([agent-tool.md, recovery](agent-tool.md#recovery)) are part of their dispatch's row and
add no ledger row. A `resume` is a new dispatch with its own task ID and ledger row.

> Note (non-normative): a `settle` never overwrites a row the sweep or a rebuild has already made
> `interrupted`, so the order in which an old process's settlement and a new one's rebuild reach
> the file does not matter.

### 3.3 Ledger session row writes {#session-row-writes}

For its main session, the extension MUST write the ledger session row: insert it at
`session_start`, a reload included, when the ledger holds none with that `session_id`, else
update it; and set `session_file`, `cwd`, the six usage columns, and `tool_calls` to their values
of [ledger session row](#session-row) at `session_start`, at `session_shutdown`, and each time the host reports the end
of a message or a compaction or branch summary of the main session, issuing the write at that
report. A child session has no ledger session row.

## 4. Settling rows of ended processes {#settling}

### 4.1 Sweep {#sweep}

The owner of a ledger row is gone when no process with `owner_pid` exists (a permission-denied
probe counts as existing), or when `owner_pid` is the checking process's own and `owner_started`
differs from the checking process's start time by more than 1000 ms.

The sweep MUST set, for every ledger row whose `status` is `running` and whose owner is gone,
`status` to `interrupted`, `settled_at` to the row's `updated_at`, and then `updated_at` to the
time of the sweep, in one transaction. In the same transaction it MUST delete every ledger tag
row whose `row_id` names no ledger row ([ledger tag row](#tag-row)). It runs
when the ledger is opened ([location and format](#location)), so a row left `running` by a process that ended is settled
by the next opening of the ledger by any pi-dent process, whether or not its session starts again.

> Note (non-normative): `updated_at` is the last moment the row is known to have been running;
> the time of the sweep would count the time no process ran.

### 4.2 Rebuild {#rebuild}

For each row a rebuild inserts ([task-record.md, rebuild](task-record.md#rebuild)), the extension MUST
find its ledger row: the one with the session's ledger session ID, the record's `taskId` as
`task_id`, and the record's `startedAt` as `started_at`. When the inserted row is `interrupted`
and the ledger row's `status` is `running` or `cancelled`, the extension MUST set `status` to
`interrupted`, keeping `settled_at` when it is not null, else setting it to the row's
`updated_at`, and then setting `updated_at` to the time of the write. A rebuild inserts no ledger row: a record with no matching ledger row has none.

> Note (non-normative): a reload settles a running background task `cancelled` as its task
> registry ends ([task-record.md, lifecycle](task-record.md#lifecycle)); the rebuild that follows makes it
> `interrupted`, as the user sees it.

### 4.3 Session end and reload {#session-end}

A reload, a session replacement, and a host shutdown end the task registry, whose running rows
settle per [task-registry.md, registry end and adoption](task-registry.md#registry-end); each settlement writes per
[write rules](#write-rules). Writes the process's ledger order still holds when the process ends are lost, with no
failure reported, and the rows they would have settled are settled by the sweep.

## 5. Concurrent access {#concurrent-access}

Several processes, and several extension instances of one process, read and write the ledger at
once. Child sessions run in the process of their main session, so a process writes the rows of
its own main sessions' task trees and their `Fleet` query dispatches, and the sweep writes rows of
gone processes.

- The process's ledger order: the extension MUST apply the ledger reads and writes of one
  process in the order they are issued, across every extension instance of the process, so that
  a read sees every write issued before it. A write issued by an extension instance that has
  since ended is still applied. An extension instance's opening ([location and format](#location)) precedes its other
  operations in that order.
- No task waits for the ledger: registration, every task registry operation, a dispatch, and the
  tool call that starts a task MUST proceed without waiting for a ledger read or write. Only the
  reads of [derived figures](#derived-figures) by a surface wait, for at most the read deadline below;
  the seed read of the usage tally ([agent-tool.md, usage](agent-tool.md#usage)) waits for the ledger
  with no deadline.
- Every write MUST be made in a transaction begun with `BEGIN IMMEDIATE`. Consecutive writes MAY
  share a transaction. Each write MUST be committed within 1000 ms of being issued, unless it or
  an operation before it in the process's ledger order waits for a transaction that cannot begin
  within the busy timeout.
- A transaction that cannot begin within the busy timeout is not a failure: it MUST be attempted
  again until it begins, and the operations behind it in the process's ledger order wait for it.
  Between two attempts the extension MUST yield to the process's event loop.

  > Note (non-normative): the busy timeout is short because SQLite waits inside the process's one
  > thread; the retries, not the timeout, carry a write past a long lock.

- The read deadline is 2000 ms: a surface's read that has not completed 2000 ms after it is
  issued is abandoned, and the surface shows the ledger as busy, in the text its spec gives.

## 6. Derived figures {#derived-figures}

Totals are derived when read and never stored. For a ledger row `R`:

- The descendants of `R` are the ledger rows whose `parent_id` is `R`'s `row_id`, and their
  descendants, recursively. A row whose `parent_id` names no ledger row is the descendant of no
  row; its own descendants are still its descendants.
- The own usage of `R` is the usage sum of its six usage columns; a zero usage sum when they are
  null.
- The own tool-call count of `R` is its `tool_calls`; a `bash` or `extension` row, whose
  `tool_calls` is null, has none.
- The cumulative usage of `R` is its own usage plus the own usage of every descendant, field by
  field.
- The wall time of `R` is `settled_at` minus `started_at`, or, while `R` is `running`, the time
  of the read minus `started_at`; never negative.
- The descendant time of `R` is the sum of the wall times of its descendants. Because
  descendants run in parallel and inside one another, it can exceed `R`'s wall time.
- The agent figures of `R` are the number of its descendants with `kind` `agent` and
  `dispatched` `1`, and the sum of the own usage of its descendants.

For a ledger session ID `S`:

- The session usage of `S` is the own usage of its ledger session row, a zero usage sum when it
  has none, plus the own usage of every ledger row whose `session_id` is `S`.
- The agent figures of `S` are the number of ledger rows with `session_id` `S`, `kind` `agent`,
  and `dispatched` `1`, and the sum of the own usage of every ledger row with `session_id` `S`
  and `kind` `agent` or `extension`. A `script` or `bash` row has no usage of its own, so this
  sum is the session usage of `S` less the own usage of its ledger session row, as the sum of the
  agent figures of `R` is the cumulative usage of `R` less its own usage.

Times read from the ledger are in milliseconds; a surface that renders one in whole seconds
rounds down. A sum of `cost` values is the floating-point sum of the stored values.

## 7. Failures {#failures}

The ledger becomes unusable for an extension instance when, in that instance:

| Condition                                                                                                                                                                                         | Reason                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The ledger path names the local session store's file ([location and format](#location), step 1)                                                                                                   | `the task ledger file is the local session store file`                           |
| The ledger path names the session index's file ([location and format](#location), step 1)                                                                                                         | `the task ledger file is the session index file`                                 |
| The directory or the file cannot be created or opened                                                                                                                                             | The error's message.                                                             |
| `user_version` is neither `0` with no table nor `1`                                                                                                                                               | `unsupported task ledger version <user_version>`                                 |
| SQLite reports that the file is not a database or is malformed, at opening or in any statement                                                                                                    | `task ledger file is corrupt: <message>`, `<message>` being the error's message. |
| Any other SQLite error, at opening, in creating the schema or the `task_tags` table, in the sweep, in a read, or in a write, other than a busy database ([concurrent access](#concurrent-access)) | The error's message.                                                             |

- The extension MUST NOT delete or replace a file that is corrupt or of another version, and
  MUST NOT execute a statement that writes to it; a write that fails is rolled back.
- The first time the ledger becomes unusable in an extension instance, the extension MUST show
  one `warning` notice `pi-dent: task ledger unavailable: <reason>` through the host `notify` API
  ([config-file.md, diagnostics](config-file.md#diagnostics)), and none again in that instance.
- An unusable ledger stays unusable for the rest of the extension instance: the instance makes
  no further ledger read or write, its queued reads and writes are dropped, and its surfaces show the ledger as
  unavailable, in the text their specs give, never zero figures. The next extension instance
  opens the ledger anew.
- No ledger failure fails, cancels, or delays a task or a tool call.

## 8. Normative references {#references}

- [RFC 9562] Universally Unique IDentifiers (UUIDs), K. Davis, B. Peabody, P. Leach, May 2024:
  Section 5.4, UUID version 4, and its text form.

## 9. Specification gaps {#gaps}

- An `owner_pid` reused by another live process makes a dead owner look alive, so its `running`
  rows stay `running` until that process ends.
- A lock that another process holds indefinitely stalls the process's ledger order: writes wait
  in memory without bound and every surface read shows the ledger as busy.
- Two processes running one main session ID, such as a boot window whose session-store
  registration was refused, both write its ledger session row; the last write wins.
- A session forked without a session file (`--no-session`) has no `parentSession` in its header,
  so the entries the fork copied count in its ledger session row.
- A system clock set back after a fork can give an entry added after the fork a `timestamp`
  earlier than the header's, so that entry is not counted.
- Another extension's tool-result handler that sets a host `usage` on a nested call's result adds
  it to the calling tool's result message; when that nested call is an `Agent` call of a `Script`
  run, its usage counts twice in the session usage, because the host's record of the run's
  nested calls does not say which call each part of the `usage` came from. A `Fleet` tool result
  given a host `usage` that way counts in the querying session, while the query's usage is also in
  the target session's ledger rows.
- A rebuilt row whose ledger row is missing (its task registered while the ledger was unusable)
  is not added to the ledger.
- A `resume` given as a path by a call without host tags matches earlier rows by the path's text only: a symbolic link or a
  `..` segment leaves `resumes_id` null.
- Usage a child session's host charges outside its assistant messages, a host `usage` on its tool
  results included, is in no ledger row ([agent-tool.md, specification gaps](agent-tool.md#gaps)).
- `session_path` and `result_path` can name files the retention sweep
  ([agent-tool.md, retention sweep](agent-tool.md#retention-sweep)) has since deleted, and the file grows without
  bound.
- No surface lists ledger rows of ended sessions or of other sessions; they are read with SQL.
- The task browser ([task-browser.md](task-browser.md)) and the task feeds
  ([task.md, task feed](task.md#task-feed), [task.md, task detail feed](task.md#task-detail-feed)) show no ledger figure.
- Whether the host reports the calling tool call of a nested call that a background `Script` run
  makes after its tool call has returned is the host's; without it, rule 1 of [parent row](#parent-row) does not
  apply to the row that call registers.
- Opening a file that is corrupt or of another version lets SQLite do its own housekeeping on
  it: roll back a journal a crashed writer left, and create `-wal` and `-shm` companions for a
  file in write-ahead-log mode.
- A file at the ledger path that is another application's SQLite database with `user_version`
  `1` is used as the ledger.
- The SQLite file format is SQLite's.
