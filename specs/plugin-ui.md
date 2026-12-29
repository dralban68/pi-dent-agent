# Plugin UI protocol specification

This document specifies the agent side of the plugin UI protocol: the `dent-ui` extension
command, plugin UI calls, the `dent.ui.send` script binding, and the `pi-dent-ui` widget feed. The
boot snapshot's plugin catalog and plugin script path rules are owned by [plugin.md](plugin.md);
script execution and termination by [script-tool.md](script-tool.md).

## 1. Registration and gating {#registration-gating}

- The extension MUST register the extension command `dent-ui` with the description of its row in
  [slash-commands.md, registration](slash-commands.md#registration), which owns that text. The host
  lists it in `get_commands` with `name` `dent-ui` and `source` `extension`.
- Outside RPC mode (`mode !== "rpc"`), `/dent-ui` MUST be a no-op: it starts no script and sets
  no widget. Unlike the task and fleet feeds ([task.md, task feed](task.md#task-feed)), it does not
  require `PI_DENT_FEEDS`.
- The argument string ([slash-commands.md, registration](slash-commands.md#registration)) splits at its first
  whitespace character into `<subcommand>` and `<json>` (trimmed). Any subcommand other than `run`
  or `cancel` MUST be a no-op.

## 2. `run` {#run}

`/dent-ui run <json>` starts one plugin UI call for a plugin script.

- `<json>` MUST be parsed as JSON. When parsing fails, or the value is not a plain object with a
  non-empty string `id`, the command MUST start no script, send no `reply`, and report one `warning`
  diagnostic ([config-file.md, diagnostics](config-file.md#diagnostics)) with the text
  `plugin-ui: /dent-ui run payload is not valid JSON; no effect` or
  `plugin-ui: /dent-ui run payload needs a non-empty string id; no effect`.
- Otherwise the command MUST validate, in order, emitting one `reply` with `ok: false` ([UI feed](#ui-feed))
  and starting no script on the first failure:
  1. `id` is already the `id` of an executing plugin UI call: `error` `UI call "<id>" is already running`,
     `code` `duplicate-id`.
  2. `namespace` is not a non-empty string (`error` `Invalid plugin namespace`), or resolves to no plugin
     ([plugin admission](#plugin-admission)); both carry `code` `plugin-not-found`, or the code
     [plugin admission](#plugin-admission) gives.
  3. `root` is not a string, or does not equal the resolved plugin's plugin root
     ([plugin admission](#plugin-admission)): `code` `root-mismatch`.
  4. `check` is present and is not a string (`Invalid UI check`), or `round` is present and is not
     a string or `check` is absent (`Invalid check round`), or the run override event ([extension event seam](#extension-event-seam))
     for `check` (and optional `round`) receives no result (`Unknown UI check "<check>"`) or
     receives `{ ok: false, error }` (`<error>`). The codes: `invalid-check` for the first,
     `invalid-round` for the second, `unknown-check` for the third, `check-refused` for the fourth.
  5. `path` is not a non-blank string, or fails the plugin script path check
     ([plugin.md, contained paths](plugin.md#contained-paths); [script-tool.md, validation](script-tool.md#validation)):
     `code` `invalid-path`.
  6. The resolved script file cannot be read as UTF-8: `code` `script-unreadable`.
- Otherwise the command MUST start one plugin UI call without blocking the command handler, and
  execute the plugin script as the `Script` tool executes a foreground call
  ([script-tool.md, execution model](script-tool.md#execution-model) and [script-tool.md, timeout and delivery](script-tool.md#timeout-delivery)) with:
  - `code` the file's text and `filename` its resolved path,
  - `cwd` the working directory of the session that received the `/dent-ui run`,
  - `input` `{ "ui": <data> }`, with absent or `undefined` `data` taken as `null` (the agent
    imposes no payload cap on incoming `run` `data`),
  - the bundled packages and host packages available, host-package problems being diagnostics
    instead of `stderr` lines ([script-tool.md, execution model](script-tool.md#execution-model)),
  - a failure to start the Windows forced termination ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery))
    reported as one `warning` diagnostic `plugin-ui: <namespace>: <failure>` instead of through a
    session's warning channel,
  - a `dent.state.onChange` watch failure ([plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state))
    reported as one `warning` diagnostic `plugin-ui: <namespace>: state.onChange failed: <message>`
    instead of on the call's `stderr`, `<message>` the error's message; when that report fails, the
    call's `stderr` carries the line [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state) gives a `Script` call,
  - no time limit,
  - tool functions per [tool functions](#tool-functions), or the `tools` supplied by a run override ([extension event seam](#extension-event-seam)),
  - `dent.state` per [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state) (using the override's
    `stateDir` when supplied),
  - no task row in the task registry, task feed, task detail feed, or task browser, and no output
    file or tool log.
- Standard output and standard error of a plugin UI call MUST NOT be sent on the UI feed.

### 2.1 Plugin admission {#plugin-admission}

A `run` request resolves its `namespace` through the live catalog
([plugin.md, live catalog](plugin.md#live-catalog)), which owns the resolution, the late read, its
diagnostics and what a plugin it resolves does and does not gain. This section states what a `run`
request checks and the texts it replies with.

- A late read for a `run` request takes place only for a `namespace` that is a non-empty string,
  after the checks of [`run`](#run) that precede the namespace check and before the `root` check.
- `root` MUST equal the plugin root of the boot entry or of the late entry, whichever resolved the
  namespace; otherwise the reply's `error` is exactly `Plugin "<namespace>" root mismatch`, with
  `<namespace>` written verbatim. [plugin.md, live catalog](plugin.md#live-catalog) owns what the
  failed check does to a remembered entry.
- When a `run` request's namespace resolves to no plugin, the reply's `error` MUST be exactly
  `Plugin "<namespace>" not found in the configuration`, `code` `plugin-not-found`; when the read for it produced diagnostics,
  it MUST append `: <diagnostics>`, their messages in production order joined by `"; "`. A tool
  call's failure text follows its own spec ([script-tool.md, validation](script-tool.md#validation),
  [plugin-tool.md, execution contract](plugin-tool.md#execution-contract)).
- When the late read throws, the reply's `error` MUST be exactly
  `Failed to read the configuration for plugin "<namespace>": <message>`, with `code`
  `config-read-failed` and `detail` `<message>`, where `<message>` is the thrown value's `message`
  when that is a string, else the thrown value converted to a string. A
  `Plugin` or `Script` call reports the same throw as its own spec says
  ([plugin.md, live catalog](plugin.md#live-catalog)).

## 3. `cancel` {#cancel}

`/dent-ui cancel <json>` cancels executing plugin UI calls.

- When `<json>` parses as a plain object whose `ids` is an array of strings, for each `id` that
  names an executing plugin UI call the command MUST cancel that call as a `Task` kill cancels a
  `Script` run ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery): terminating the worker and its
  spawned process tree).
- The command answers nothing directly. An unknown `id` changes nothing. A `<json>` that is not
  JSON, or whose `ids` is not an array of strings, changes nothing and MUST report one `warning`
  diagnostic ([config-file.md, diagnostics](config-file.md#diagnostics)) with the text
  `plugin-ui: /dent-ui cancel payload is not valid JSON; no effect` or
  `plugin-ui: /dent-ui cancel payload needs an ids array of strings; no effect`.

## 4. Bindings {#bindings}

### 4.1 The `dent.ui` binding {#dent-ui}

A JSON-compatible value is per [script-tool.md, result contract](script-tool.md#result-contract),
which owns the contract; a value's size is the UTF-8 byte length of its `JSON.stringify` text. The
payload cap is 262,144 bytes.

- In a plugin UI call, and in no other script execution, `dent.ui` MUST be a frozen object with one
  method `send(data)`. Outside a plugin UI call `dent.ui` MUST be `undefined`.
- `dent.state` and `dent.state.user` are bound for the plugin per
  [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state).
- `dent.ui.send(data)` MUST throw an `Error`, sending nothing, when `data` is not a
  JSON-compatible value or when its size exceeds the payload cap. Its `code` is `invalid-value` for
  the first and `value-too-large` for the second.
- Otherwise, unless the call has already settled (including after `process.exit`), it MUST emit
  one `message` record on the UI feed ([UI feed](#ui-feed)), in the order `send` was called, before the
  call's `reply`.
- The `Error` of a value that cannot be serialized to a JSON-compatible value MUST have one of
  these messages, `<label>` being `UI message data` for `dent.ui.send` and `Return value` for a run's
  return value ([UI feed](#ui-feed)):
  - when the value is a function,
    `<label> must be a JSON-compatible value — it was a function; export the value itself (call the function top-level and return or export default its result)`;
  - otherwise `<label> must be a JSON-compatible value (got <typeof>)`, `<typeof>` being `typeof` of the value.

### 4.2 Tool functions {#tool-functions}

- This section binds the tools of a plugin UI call unless a run override ([extension event seam](#extension-event-seam)) supplies a
  replacement `tools` object. Either way, [disabled tools](config-file.md#disabled-tools) apply to
  the final binding: a disabled name MUST NOT be among its bound names, MUST be bound as the
  unavailable rejection below, MUST be rejected with that rejection by its call dispatcher and by
  a late MCP lookup, and its declaration MUST be removed from `dent.toolTypes()`: in the form of
  [script-tool.md, tool declarations](script-tool.md#tool-declarations), the `readonly <Name>:`
  member line between `declare const tools: {` and its closing `};`, with the doc-comment line
  directly before it. No other line changes, so a disabled tool named like a member of
  `ToolResult` (such as `text`) leaves `ToolResult` intact; declarations in another form are left
  unchanged. The run override's
  `sessionToolNames` MUST NOT name a disabled tool.
- A plugin UI call MUST bind two sets of callable tools, each filtered by `script.tools.allow`
  ([script-tool.md, configuration](script-tool.md#configuration)) and the object-schema check
  ([script-tool.md, bound tools](script-tool.md#bound-tools)), with `Script`, `AskUserQuestion`,
  `PluginUI`, and [disabled tools](config-file.md#disabled-tools) excluded:
  1. **Direct tools** — the active tools pi-dent registers itself (`Agent`, `Bash`, `Fleet`,
     `Markdown`, `Plugin`, `Schedule`, `Session`, `SessionSearch`, `Skill` when the boot snapshot holds at
     least one skill, and `Task`), filtered by the host's `getActiveTools()` when reported,
     executed directly in-process and concurrently.
  2. **Proxied tools** — every other callable tool of the session (active `direct` tools and
     registered `codemode` or `deferred` tools reported by the host's `getAllTools()` and
     `getActiveTools()`, including pi's built-in host tools, MCP tools, and other extensions'
     tools), executed through the tool proxy ([tool proxy](#tool-proxy)), unless a listener
     supplies its definition ([supplied tools](#supplied-tools)).
- Calling a bound tool `tools.<Name>(args)` MUST validate `args` against the tool's parameter
  schema and execute the tool with the same resolve and reject behaviour as a `Script` tool call
  ([script-tool.md, calling a tool](script-tool.md#calling-tool)).
- `dent.toolTypes()` MUST declare exactly the bound tools (direct and proxied,
  [script-tool.md, tool declarations](script-tool.md#tool-declarations)).
- Every tool listed by the host's `getAllTools()` that is neither direct nor proxied — including
  `Script`, `AskUserQuestion`, `PluginUI`, inactive `direct` tools such as built-in `bash`, tools
  excluded by `script.tools.allow`, and tools without an object parameter schema — MUST be bound
  on `tools` as a function that rejects with an `Error` whose message is
  `tool <Name> is unavailable in a plugin UI call` and whose `code` is `tool-unavailable`, and MUST
  NOT appear in `dent.toolTypes()`.
- With pi's built-in MCP enabled, an `mcp__<server>__<tool>` name not registered when the
  script starts MUST be callable by property lookup (`typeof tools[name]` is `"function"`), but
  MUST NOT be reported by `in`, enumerated by `Object.keys()`, or declared by `dent.toolTypes()`.
  Repeated lookups of the same name MUST return the same function during the run.
  On invocation, the call MUST wait for the host to register that name before applying the same
  eligibility, validation, and execution rules as for a bound tool. A name excluded by
  `script.tools.allow` or [disabled tools](config-file.md#disabled-tools) MUST reject without waiting
  as the unavailable rejection above states. A disabled tool also cannot run as a nested call of a
  proxied tool: the proxy session excludes it and blocks its call
  ([config-file.md, disabled tools](config-file.md#disabled-tools)). The host and proxy registration
  waits share one 12,000 ms deadline from invocation. Cancelling the call MUST stop the wait.
  While the host registration wait runs, the call MUST probe the status of its owning server — the
  server `/mcp` names for that tool ([tool proxy](#tool-proxy)) — through the proxy session's
  built-in MCP, and MUST NOT wait for the deadline once that server needs sign-in or has failed.
  Such a rejection is an MCP failure: a `ToolError` with the own properties `code`, one of the
  values below, and `server`, the server label `/mcp` lists; a registration timeout of a call whose
  owning server the status read does not name omits `server`. The text of a rejection message beyond
  its prefix is unspecified, and MUST NOT carry a credential, a URL, a header value or raw server
  output; a reason the message reports is one of the reasons of [tool proxy](#tool-proxy). The codes
  are:
  - `needs sign-in`: the call MUST first attempt the proxy's one reconnect for that server
    ([tool proxy](#tool-proxy)) and then, when the status still reports `needs sign-in`, reject as
    a `ToolError` whose message starts `MCP server "<server>" needs sign-in`, with own properties
    `code: "mcp-needs-sign-in"` and `server: "<server>"`, `<server>` the server label `/mcp`
    lists.
  - `failed: …`: the call MUST attempt that reconnect in the same way and then, when the status
    still reports `failed: …`, reject as a `ToolError` whose message starts
    `MCP server "<server>" failed`, with own properties `code: "mcp-server-failed"` and
    `server: "<server>"`.
  - Another status, an unreadable status, or a status that names no single server: the call MUST
    keep waiting until the deadline. If registration has not occurred by then, the call rejects as
    a `ToolError` whose message is `MCP tool "<name>" was not registered in the host session within 12000 ms.`,
    carrying `code: "mcp-registration-timeout"` and, when the status read named the owning server, that
    `server`.
- A registered proxied MCP call ([tool proxy](#tool-proxy)) whose nested result is `isError`, or
  whose proxy registration wait rejects (unless the call was cancelled), MUST read its owning server's status once through the
  proxy session's built-in MCP, with no reconnect, the read taking at most 1000 ms; a longer read
  counts as unreadable. The owner follows [tool proxy](#tool-proxy). When that status reports
  `needs sign-in`, or `failed: …`, the call MUST reject as a `ToolError` with the own properties
  `code` (`mcp-needs-sign-in` or `mcp-server-failed`) and `server`, and a message starting
  `MCP server "<server>" needs sign-in` or `MCP server "<server>" failed: <reason>`, `<reason>` one
  of the reasons of [tool proxy](#tool-proxy), followed by `; tool "<name>" failed.`. That message
  MUST carry no `/mcp` or `/login` advice. Any other status, an unreadable status, or an owner that
  names no server leaves the call's own rejection unchanged, its `code` as [script-tool.md, calling a tool](script-tool.md#calling-tool) gives. A proxy registration
  timeout carries `code: "mcp-registration-timeout"` and, when the status read named the owning
  server, that `server`. Each such rejection is the run's MCP failure ([ui feed](#ui-feed)).
- A `Task` call, and the `resume` of an `Agent` call, of a plugin UI call reach only the tasks of the
  same plugin and root ([task-registry.md, tags](task-registry.md#tags)).
- A `Fleet` call of a plugin UI call is made as the plugin, not as the session
  ([fleet-tool.md, plugin caller](fleet-tool.md#plugin-caller)).
- A direct tool whose execution throws, or returns no result, rejects with `code` `tool-error`.
- Tool calls made by a plugin UI call write no tool log. Tasks dispatched through `Agent` or
  `Bash` register in the session's task registry as usual, and carry the host tags of the call.
- Every task row a tool call of a plugin UI call registers MUST carry these host tags
  ([task-registry.md, tags](task-registry.md#tags)), taken from the call's [`run`](#run) request.
  A tool call registers a task row when the `Agent` or `Bash` tool it executes registers that row
  for it, before the tool call ends:

  | Key           | Value                                |
  | ------------- | ------------------------------------ |
  | `dent.plugin` | The request's `namespace`, verbatim. |
  | `dent.script` | The request's `path`, verbatim.      |
  | `dent.ui`     | The request's `id`, verbatim.        |
  | `dent.root`   | The request's `root`, verbatim.      |

  The tags do not depend on the call's outcome: a background task that outlives its plugin UI
  call, or survives [`cancel`](#cancel), keeps them. A task a plugin UI call does not register
  carries none: not a task of a turn the session starts later, even a turn started by a message
  of a `Schedule` entry the call created, by the completion notification of a task the call
  started, or by a `Fleet` message the call sent; not a `Fleet` query row, which the target
  session registers ([fleet-tool.md, query](fleet-tool.md#query)); and not a task started by the
  replacement `tools` of a run override ([extension event seam](#extension-event-seam)), which
  are the override's own.

- On settlement (normal completion, `/dent-ui cancel`, or `session_shutdown`), every in-flight
  tool call's abort signal MUST be aborted ([script-tool.md, calling a tool](script-tool.md#calling-tool)). A
  foreground `Agent` or `Bash` call aborts with that signal; a task dispatched with
  `background: true` survives `/dent-ui cancel` and is ended by `session_shutdown`.

### 4.3 Tool proxy {#tool-proxy}

- Proxied tools execute in one lazily created, long-lived in-memory proxy session per parent
  session, started on the first proxied tool call. The proxy uses an in-memory session manager and
  registers no task row, so it writes no session file and never appears in the session list,
  session index, task feed, task detail feed, or task browser.
- The proxy inherits the parent session's non-pi-dent extension sources (including MCP extensions)
  and project trust, and drives each proxied tool call through a scripted `streamSimple` provider
  with no LLM requests, clearing its in-memory message history between calls.
- Calls ready to execute in the proxy serialize on a FIFO queue. When a call's abort signal fires while queued, it MUST
  be removed from the queue and rejected without entering the proxy session; when it fires while
  the call is in flight, the proxy MUST abort the active proxy turn. A call rejected for an abort has the message `Tool call aborted` and `code` `aborted`.
- If the proxy session fails to start, or the extension supplying a tool fails to load in the
  proxy, the proxied call MUST reject as a `ToolError` naming the cause, with `code` `proxy-failed`; a failed startup clears
  the pending startup state so a subsequent proxied call may retry, and direct tools MUST remain
  unaffected.
- A proxied tool whose declared exposure is `codemode` or `deferred`, whatever its source, MUST be
  active in the proxy session for its call, its previous activation restored afterwards.
- A proxied call is an MCP call when the host reports its tool's source as the built-in MCP
  extension, or when its name matches `mcp__<server>__<tool>`, whether the host registered the tool
  or not. Only an MCP call waits for registration and can reconnect.
- The proxy MUST start when an eligible MCP name lookup starts waiting for host registration,
  so both sessions can connect concurrently. Before entering the FIFO queue, a proxied MCP call
  MUST wait for the tool to register in the proxy session, sharing the deadline and cancellation
  behavior in [tool functions](#tool-functions). If the tool is missing and its enabled built-in MCP
  server can be identified unambiguously, the call MUST attempt one reconnect when that server needs
  sign-in or has failed. It MUST NOT start
  a reconnect unless at least one call for that server is still waiting within its registration
  deadline and has not been cancelled. An in-progress reconnect for the same server counts as the
  call's attempt and MAY finish after its last waiter leaves. The reconnect MUST use any credentials
  saved by the host, without requiring a proxy turn or interactive sign-in, and MUST NOT extend the
  registration deadline. A later call can try again if the previous attempt has ended. Calls ready
  to execute MUST NOT wait behind a call still waiting for registration. Interactive MCP sign-in
  takes place in the host session.
- A host registration wait ([tool functions](#tool-functions)) reads its owning server's status
  through this proxy session's built-in MCP: the same status read, the same one reconnect per
  server, and the same sanitised failure reasons this section gives the proxy's own wait, so a host
  wait and a proxy wait for one server share the attempt. The proxy session MUST start for that read
  even when the run makes no proxied call, and an unreadable status leaves the host wait running. A
  proxy session that fails to start for that read MUST be reported as one `warning` with the text
  `pi-dent: Plugin UI proxy failed to start: <message>`, `<message>` the error's message, through
  the host `notify` API ([config-file.md, diagnostics](config-file.md#diagnostics)), unless the
  call was cancelled, and the host wait MUST run on.
- The owner of a proxied MCP tool is the server that registers it. The proxy MUST use the server
  name the host reports for a tool whose source is the built-in MCP extension — a tool of that
  source that reports no server name, and a tool of any other source, has no owner — and, for a
  tool whose source the host does not report, the one enabled server whose name,
  with every character other than a letter, a digit or `_` replaced by `_`, makes
  `mcp__<server>__` a prefix of the tool name and leaves a remainder holding no `__`, that
  replaced name not ending in `_`; it MUST NOT attempt a reconnect when that names no server or
  several, and MUST NOT take an owner from a shortened name. The host shortens a
  `mcp__<server>__<tool>` name, with those replacements, that is longer than 64 characters or
  already taken, to its first 55 characters followed by `_` and 8 lowercase hexadecimal digits, so a
  name of exactly 64 characters so ending can have lost the end of its server segment; the proxy
  MUST treat such a name as naming no server.
- A proxy registration timeout MUST reject as a `ToolError` whose message is exactly
  `MCP tool "<name>" was not registered in the plugin UI proxy session within <timeout> ms; the host has it, but its server is slow to start or failed in the headless proxy.`,
  `<name>` the tool name and `<timeout>` the registration deadline of
  [tool functions](#tool-functions) in milliseconds. When the call's reconnect attempt, or the read
  of the proxy's server status, reported a failure, the message MUST be that message followed by
  ` Reconnect failed: <reason>.`, `<reason>` one of `server returned HTTP <status>`, with `<status>`
  a `4` or a `5` and two further digits, `server requires sign-in`, `connection timed out`,
  `network connection failed`, `server connection failed`, and
  `could not read the proxy MCP server status`; `<reason>` MUST NOT carry a credential, a URL, a
  header value or raw server output.
- On `session_start` (when a previous proxy exists) and on `session_shutdown`, the proxy MUST
  reject queued calls, abort any in-flight call, wait up to `1000` ms for inherited extensions to
  complete `session_shutdown`, and dispose its proxy session so inherited extensions (including
  MCP server connections) shut down cleanly.
- A call rejected because the proxy session ended, queued at dispose or made after it, has `code`
  `proxy-ended`, and its message contains `Plugin UI proxy session ended`. A call with no live host
  session (`No live host session for proxied tool call`) rejects with `code` `proxy-failed`.
- A failed abort or dispose of the proxy session MUST be reported as one `warning` through the host
  `notify` API ([config-file.md, diagnostics](config-file.md#diagnostics)), and MUST NOT be written
  to stderr. The text MUST be
  `pi-dent: Plugin UI proxy failed to abort the proxy session: <message>` for a failed abort and
  `pi-dent: Plugin UI proxy failed to dispose the proxy session: <message>` for a failed dispose,
  `<message>` the error's message. Such a failure MUST NOT stop the remaining shutdown steps.

  > Note (non-normative): a line written to stderr corrupts the prompt an interactive terminal UI
  > draws.

- A failed restore of a tool's activation after a proxied call, and a failed clearing of the proxy
  session's message history after it, MUST each be reported as one `warning` through the host
  `notify` API ([config-file.md, diagnostics](config-file.md#diagnostics)), and MUST NOT be written
  to stderr. The text MUST be
  `pi-dent: Plugin UI proxy failed to restore tools after "<name>": <message>` for a failed restore
  and `pi-dent: Plugin UI proxy failed to clear messages after "<name>": <message>` for a failed
  clearing, `<name>` the proxied call's tool name and `<message>` the error's message. Such a
  failure MUST NOT change the call's outcome.

### 4.4 Supplied tools {#supplied-tools}

A tool another extension registers only where its host application's UI is present has no instance
in the headless proxy session. A listener on the session's `pi.events` MAY supply such a tool's
definition for a plugin UI call through the `pi-dent:plugin-ui-tools:v1` event; pi-dent then
executes that definition in-process instead of through the proxy.

- A plugin UI call that binds the tools of [tool functions](#tool-functions) MUST emit
  `pi-dent:plugin-ui-tools:v1` exactly once, synchronously, after it has computed its direct and
  proxied tools and before its script starts. A call whose tools a run override replaces
  ([extension event seam](#extension-event-seam)) MUST NOT emit it.
- The payload is mutable and holds `{ version: 1, id, namespace, cwd, tools: [] }` when emitted:
  `version` the number `1`, `id` and `namespace` the call's [`run`](#run) request fields verbatim,
  `cwd` the session's working directory, and `tools` an empty array. pi-dent reads `payload.tools`
  alone, once, as soon as the emission returns; a definition pushed later is not bound.
- pi-dent MUST read each entry's `name`, `execute` and `prepareArguments` once, when it reads
  `payload.tools`, and use those values for the whole call; a later change to the entry has no
  effect. An entry is usable when it is an object whose `name` is a string and whose `execute` is a
  function. A usable entry whose `name` is the name of one of the call's proxied tools replaces that
  proxied tool: a call `tools.<Name>(args)` passes `args` through the entry's `prepareArguments`
  when that is a function, validates the result against the proxied tool's parameter schema as the
  host reports it, then MUST invoke the entry's `execute` in-process, with the call's
  abort signal and the session's tool context, as a direct tool is invoked; it never enters the tool
  proxy, and the proxy does not start for it.
- An entry whose `name` names no proxied tool of the call — a direct tool, a tool excluded by
  [tool functions](#tool-functions) such as `PluginUI`, a tool `script.tools.allow` excludes, an
  inactive tool, or a name the session does not have — MUST NOT be bound: the call's set of
  bound tools, `dent.toolTypes()`, and the unavailable tools stay as
  [tool functions](#tool-functions) states, and no warning names it.
- An emission that throws, a non-array `payload.tools`, an entry that is not usable, and a second
  entry of a name an earlier entry supplied MUST each be skipped and reported as one `warning` through the host `notify` API
  ([config-file.md, diagnostics](config-file.md#diagnostics)), naming the event and the reason; the
  call proceeds with the remaining entries, after a throwing emission with the entries pushed
  before the throw.
- A supplied tool's call registers task rows and carries host tags as a direct tool's does
  ([tool functions](#tool-functions)).

## 5. UI feed {#ui-feed}

The UI feed uses the widget key `pi-dent-ui`. Each UI message and each reply MUST be emitted as
one host `setWidget("pi-dent-ui", [line])` call, where `line` is the JSON text of one of:

| `piDent` | `type`    | Other fields                                                                                                                                                                                                       |
| -------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"ui/1"` | `message` | `id`: string; `data`: JSON-compatible value.                                                                                                                                                                       |
| `"ui/1"` | `reply`   | `id`: string; `ok`: `true`; `value`: JSON-compatible value; `mcpFailure` when the run raised one.                                                                                                                  |
| `"ui/1"` | `reply`   | `id`: string; `ok`: `false`; `error`: string; `code`: string; `server` when the settling failure carries one; `detail` when [plugin admission](#plugin-admission) gives one; `mcpFailure` when the run raised one. |

- Records MUST NOT be coalesced or dropped. Every `message` of a plugin UI call MUST be emitted
  before its `reply`, and a `message` MUST NOT be emitted after its `reply`.
- `data` in a `message` and `value` in a `reply` MUST NOT exceed the payload cap ([the `dent.ui` binding](#dent-ui)).
- A failed `reply` MUST carry `code`: the code of its outcome in the table below, except that an MCP
  failure names its own. When the thrown value, or the first value on its `cause` chain, has an own
  `code` that is an MCP failure `code` ([tool functions](#tool-functions)), `code` is that value's
  and `server` is that value's own `server`, dropped when it has none. The chain is walked at most 8
  links and stops at a value it has already seen; a field whose getter throws counts as not carried.
  Only `code`, `server` and `detail` are contract.
- A `reply` of either kind MUST carry `mcpFailure`, an object `{ code, server }` holding the last
  MCP failure ([tool functions](#tool-functions)) that names a server and that a tool call of the
  run raised, whether the script caught it or not, and MUST omit the field when no tool call of
  the run raised one.
- Exactly one `reply` MUST be emitted for each `run` command with a non-empty string `id`:

| Outcome                                                               | Reply                                                                                                                                                                                      |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Returns a JSON-compatible value with size at most the payload cap.    | `ok: true`, `value` the return value.                                                                                                                                                      |
| Returns `undefined`, or ends by `process.exit(0)` / `process.exit()`. | `ok: true`, `value: null`.                                                                                                                                                                 |
| Returns a non-JSON-compatible value.                                  | `ok: false`, `error` the message of [the `dent.ui` binding](#dent-ui) for `<label>` `Return value`; `code` `invalid-value`.                                                                |
| Returns a JSON-compatible value with size over the payload cap.       | `ok: false`, `error` stating the return value exceeds the cap; `code` `value-too-large`.                                                                                                   |
| Throws.                                                               | `ok: false`, `error` naming the cause; `code` the thrown value's own string `code`, else `script-threw`, unless an MCP failure names its own (above); `server` when the cause carries one. |
| Is cancelled or killed, including by [lifecycle](#lifecycle).         | `ok: false`, `error` naming the cause; `code` `cancelled`.                                                                                                                                 |
| Exits non-zero.                                                       | `ok: false`, `error` `Script exited with code <n>`; `code` `exit-nonzero`.                                                                                                                 |
| Fails to start.                                                       | `ok: false`, `error` `Failed to start script: <message>`; `code` `start-failed`.                                                                                                           |

- A failed `setWidget` call reports no failure (per `specs/AGENTS.md`).

## 6. Lifecycle {#lifecycle}

On `session_start` (when a prior session's calls or proxy remain) and on `session_shutdown`
(session switch, reload, or quit), every executing plugin UI call MUST be cancelled as in
[`cancel`](#cancel), and any active tool proxy MUST be disposed as in [tool proxy](#tool-proxy). Each cancelled plugin UI
call settles with `ok: false` and an `error` naming the session shutdown.

## 7. Extension event seam {#extension-event-seam}

Other extensions loaded in the same Pi instance MAY integrate with plugin UI script calls and the
plugin catalog through five synchronous `pi.events` channels:

- `pi-dent:plugin-ui-run-override:v1` — emitted synchronously by `/dent-ui run` when the payload
  carries a string `check`, with `{ check, round?, sessionToolNames }`. A listener MAY set
  `payload.result` to `{ ok: true, tools?, stateDir? }` (omitted `tools` keeps [tool functions](#tool-functions)'s
  tools; `stateDir` redirects `dent.state` per [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state)) or
  to `{ ok: false, error }`. When no listener sets `result`, `/dent-ui run` replies with
  `Unknown UI check "<check>"`.
- `pi-dent:plugin-ui-cancel-tag:v1` — handled by pi-dent; a payload `{ check, reason? }` with a
  string `check` cancels every executing plugin UI call tagged with that `check` ([`cancel`](#cancel)).
- `pi-dent:plugin-catalog:v1` — handled by pi-dent; populates `payload.plugins` synchronously
  with `Array<{ namespace, root }>`: the boot snapshot's admitted plugins
  ([plugin.md, plugin catalog](plugin.md#plugin-catalog)) in plugin admission order
  ([plugin.md, discovery](plugin.md#discovery)), then the plugins of one late read
  ([plugin.md, live catalog](plugin.md#live-catalog)) whose `namespace` the boot snapshot does not
  hold, sorted in lexicographic order by `namespace`, so a namespace the snapshot holds appears
  once, with the boot entry's `root`. Each event performs its own late read
  ([plugin.md, live catalog](plugin.md#live-catalog)).
  - When that read throws, pi-dent MUST report one diagnostic
    ([config-file.md, diagnostics](config-file.md#diagnostics)) whose message is exactly
    `plugin-ui: failed to read the configuration for the plugin catalog: <message>`, `<message>`
    read as in the `run` reply's failure text ([plugin admission](#plugin-admission)), and MUST
    populate `payload.plugins` with the boot entries in plugin admission order followed by the
    entries remembered so far, sorted as above.
- `pi-dent:child-tools:v1` — emitted by a dispatch; a listener supplies tool definitions the child
  binds, `PluginUI` among them, through `payload.tools`
  ([agent-tool.md, child-tools event](agent-tool.md#child-tools-event)).
- `pi-dent:plugin-ui-tools:v1` — emitted by a plugin UI call; a listener supplies the definitions
  of proxied tools that the call then executes in-process ([supplied tools](#supplied-tools)).

## 8. Specification gaps {#gaps}

- Exact wording of `reply` `error` strings is not specified beyond naming the cause, the
  non-JSON message of [the `dent.ui` binding](#dent-ui), the fixed texts of
  [plugin admission](#plugin-admission), and the message prefixes of
  [tool functions](#tool-functions).
- Proxied tools do not declare or validate `outputSchema` because the host's `getAllTools()`
  metadata does not expose it, so their `structured` value
  ([script-tool.md, calling a tool](script-tool.md#calling-tool)) is never validated.
- Rate limiting of UI messages is not specified.
