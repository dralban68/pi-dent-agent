# Plugin UI protocol specification

This document specifies the agent side of the plugin UI protocol: the `dent-ui` extension
command, plugin UI calls, the `dent.ui.send` script binding, and the `pi-dent-ui` widget feed. The
boot snapshot's plugin catalog and plugin script path rules are owned by [plugin.md](plugin.md);
script execution and termination by [script-tool.md](script-tool.md).

## 1. Registration and gating {#registration-gating}

- The extension MUST register the extension command `dent-ui` ([slash-commands.md, registration](slash-commands.md#registration)) with description `Run and cancel plugin UI script calls`.
  The host lists it in `get_commands` with `name` `dent-ui` and `source` `extension`.
- Outside RPC mode (`mode !== "rpc"`), `/dent-ui` MUST be a no-op: it starts no script and sets
  no widget. Unlike the task and fleet feeds ([task.md, task feed](task.md#task-feed)), it does not
  require `PI_DENT_FEEDS`.
- The argument string ([slash-commands.md, registration](slash-commands.md#registration)) splits at its first
  whitespace character (ECMAScript `\s`) into `<subcommand>` and `<json>` (trimmed). Any
  subcommand other than `run` or `cancel` MUST be a no-op.

## 2. `run` {#run}

`/dent-ui run <json>` starts one plugin UI call for a plugin script.

- `<json>` MUST be parsed as JSON. When parsing fails, or the value is not a plain object with a
  non-empty string `id`, the command MUST do nothing and start no script.
- Otherwise the command MUST validate, in order, emitting one `reply` with `ok: false` ([UI feed](#ui-feed))
  and starting no script on the first failure:
  1. `id` is already the `id` of an executing plugin UI call.
  2. `namespace` is not a string, or resolves to no plugin ([plugin admission](#plugin-admission)).
  3. `root` is not a string, or does not equal the resolved plugin's plugin root
     ([plugin admission](#plugin-admission)).
  4. `check` is present and is not a string (`Invalid UI check`), or `round` is present and is not
     a string or `check` is absent (`Invalid check round`), or the run override event ([extension event seam](#extension-event-seam))
     for `check` (and optional `round`) receives no result (`Unknown UI check "<check>"`) or
     receives `{ ok: false, error }` (`<error>`).
  5. `path` is not a non-blank string, or fails the plugin script path check
     ([plugin.md, contained paths](plugin.md#contained-paths); [script-tool.md, validation](script-tool.md#validation)).
  6. The resolved script file cannot be read as UTF-8.
- Otherwise the command MUST start one plugin UI call without blocking the command handler, and
  execute the plugin script as the `Script` tool executes a foreground call
  ([script-tool.md, execution model](script-tool.md#execution-model) and [script-tool.md, timeout and delivery](script-tool.md#timeout-delivery)) with:
  - `code` the file's text and `filename` its resolved path,
  - `cwd` the invoking session's working directory,
  - `input` `{ "ui": <data> }`, with absent or `undefined` `data` taken as `null` (the agent
    imposes no payload cap on incoming `run` `data`),
  - the bundled packages and host packages available ([script-tool.md, execution model](script-tool.md#execution-model)),
  - no time limit,
  - tool functions per [tool functions](#tool-functions), or the `tools` supplied by a run override ([extension event seam](#extension-event-seam)),
  - `dent.state` per [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state) (using the override's
    `stateDir` when supplied),
  - no task row in the task registry, task feed, task detail feed, or task browser, and no output
    file or tool log.
- Standard output and standard error of a plugin UI call MUST NOT be sent on the UI feed.

### 2.1 Plugin admission {#plugin-admission}

One live catalog per extension instance serves that instance's plugin surfaces — a `run` request,
the `pi-dent:plugin-catalog:v1` extension event ([extension event seam](#extension-event-seam)),
the `Script` tool's `plugin`+`path` source ([script-tool.md, validation](script-tool.md#validation))
and the `Plugin` tool ([plugin-tool.md, execution contract](plugin-tool.md#execution-contract)) —
which all resolve a namespace from it. A namespace resolves in two tiers, in order:

1. The boot snapshot's plugin catalog ([plugin.md, plugin catalog](plugin.md#plugin-catalog)). A
   namespace it holds resolves to that entry, and the configuration MUST NOT be read again for it,
   even when the files changed since boot.
2. A late read: the configuration read fresh from disk, from the working directory the boot read
   used, and its plugins discovered as at boot
   ([config-file.md, snapshot](config-file.md#snapshot), [plugin.md, discovery](plugin.md#discovery)),
   whose catalog then resolves the namespace.

- A late read happens at most once per resolution — for a `run` request only for a `namespace` that
  is a non-empty string, after the checks of [`run`](#run) that precede it and before the `root`
  check — and at most once per catalog event. It MUST leave the boot snapshot and the plugin
  catalog unchanged.
- A plugin a late read resolves is remembered for the life of the extension instance, in the live
  catalog apart from the plugin catalog, so a later resolution of that namespace through any of
  that instance's surfaces reads nothing. A new extension instance starts with nothing remembered,
  so it reads again. A `run` request MUST remember the plugin its read resolved for it, and MUST
  forget that entry when its `root` check fails. A catalog event MUST remember every plugin its
  read resolves and MUST forget every remembered namespace that read no longer declares. A boot
  entry is never remembered and never re-read.
- The late read is synchronous, so two resolutions of one namespace cannot overlap within one
  extension instance: a surface that resolves a namespace remembers it before it answers, and a
  second resolution of that namespace through that instance reads nothing, while a resolution whose
  late read found nothing remembers nothing and the next one reads again.
- Every diagnostic of a late read — the configuration's and its plugin discovery's, in production
  order — MUST be reported once for that read through the extension instance's diagnostic reporter
  ([config-file.md, diagnostics](config-file.md#diagnostics)).
- `root` MUST equal the plugin root of the boot entry or of the late entry, whichever resolved the
  namespace; otherwise the reply's `error` is exactly `Plugin "<namespace>" root mismatch`, with
  `<namespace>` written verbatim. When this check fails for a late entry, the entry MUST be
  forgotten, so the next request for that namespace reads again; a boot entry is never re-read.
- When a `run` request's namespace resolves to no plugin, the reply's `error` MUST be exactly
  `Plugin "<namespace>" not found in the configuration`; when the read for it produced diagnostics,
  it MUST append `: <diagnostics>`, their messages in production order joined by `"; "`. A tool
  call's failure text follows its own spec ([script-tool.md, validation](script-tool.md#validation),
  [plugin-tool.md, execution contract](plugin-tool.md#execution-contract)).
- When the late read throws, the reply's `error` MUST be exactly
  `Failed to read the configuration for plugin "<namespace>": <message>`, where `<message>` is the
  thrown value's `message` when that is a string, else the thrown value converted to a string; a
  tool call reports that failure as one `warning` diagnostic instead and fails as its own spec
  says.
- A late read that resolves no plugin or throws remembers nothing, so the next resolution of that
  namespace reads again.
- A plugin a late read resolves MUST NOT gain plugin MCP servers
  ([plugin.md, plugin MCP servers](plugin.md#mcp-servers)), slash commands
  ([plugin.md, slash commands](plugin.md#slash-commands)), plugin context
  ([plugin.md, plugin context](plugin.md#plugin-context)), agents, skills or a plugin inventory
  entry ([plugin.md, plugin inventory](plugin.md#plugin-inventory)): it is never part of the boot
  snapshot or the plugin catalog. Its own files are readable through the `Plugin` tool
  ([plugin-tool.md, execution contract](plugin-tool.md#execution-contract)) and its scripts run
  through the `Script` tool's `plugin`+`path` ([script-tool.md, validation](script-tool.md#validation)),
  by the resolution rules above.

## 3. `cancel` {#cancel}

`/dent-ui cancel <json>` cancels executing plugin UI calls.

- When `<json>` parses as a plain object whose `ids` is an array of strings, for each `id` that
  names an executing plugin UI call the command MUST cancel that call as a `Task` kill cancels a
  `Script` run ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery): terminating the worker and its
  spawned process tree).
- The command answers nothing directly. An unknown `id`, or a malformed `<json>`, changes nothing.

## 4. Bindings {#bindings}

### 4.1 The `dent.ui` binding {#dent-ui}

A JSON value is a JSON-compatible value per [script-tool.md, result contract](script-tool.md#result-contract). Its size
is the UTF-8 byte length of its `JSON.stringify` text. The payload cap is 262,144 bytes.

- In a plugin UI call, and in no other script execution, `dent.ui` MUST be a frozen object with one
  method `send(data)`. Outside a plugin UI call `dent.ui` MUST be `undefined`.
- `dent.state` and `dent.state.user` are bound for the plugin per
  [plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state).
- `dent.ui.send(data)` MUST throw an `Error`, sending nothing, when `data` is not a JSON value or
  when its size exceeds the payload cap.
- Otherwise, unless the call has already settled (including after `process.exit`), it MUST emit
  one `message` record on the UI feed ([UI feed](#ui-feed)), in the order `send` was called, before the
  call's `reply`.
- The `Error` of a value that cannot be serialized to a JSON value MUST have one of these
  messages, `<label>` being `UI message data` for `dent.ui.send` and `Return value` for a run's
  return value ([UI feed](#ui-feed)):
  - when the value is a function,
    `<label> must be a JSON value — it was a function; export the value itself (call the function top-level and export default its result)`;
  - otherwise `<label> must be a JSON value (got <typeof>)`, `<typeof>` being `typeof` of the value.

### 4.2 Tool functions {#tool-functions}

- This section binds the tools of a plugin UI call unless a run override ([extension event seam](#extension-event-seam)) supplies a
  replacement `tools` object.
- A plugin UI call MUST bind two sets of callable tools, each filtered by `script.tools.allow`
  ([script-tool.md, configuration](script-tool.md#configuration)) and the object-schema check
  ([script-tool.md, bound tools](script-tool.md#bound-tools)), with `Script`, `AskUserQuestion`, and
  `PluginUI` excluded:
  1. **Direct tools** — the active tools pi-dent registers itself (`Agent`, `Bash`, `Fleet`,
     `Markdown`, `Plugin`, `Schedule`, `Search`, `Session`, `Skill` when the boot snapshot holds at
     least one skill, and `Task`), filtered by the host's `getActiveTools()` when reported,
     executed directly in-process and concurrently.
  2. **Proxied tools** — every other callable tool of the session (active `direct` tools and
     registered `codemode` or `deferred` tools reported by the host's `getAllTools()` and
     `getActiveTools()`, including pi's built-in host tools, MCP tools, and other extensions'
     tools), executed through the tool proxy ([tool proxy](#tool-proxy)).
- Calling a bound tool `tools.<Name>(args)` MUST validate `args` against the tool's parameter
  schema and execute the tool with the same resolve and reject behaviour as a `Script` tool call
  ([script-tool.md, calling a tool](script-tool.md#calling-tool)).
- `dent.toolTypes()` MUST declare exactly the bound tools (direct and proxied,
  [script-tool.md, tool declarations](script-tool.md#tool-declarations)).
- Every tool listed by the host's `getAllTools()` that is neither direct nor proxied — including
  `Script`, `AskUserQuestion`, `PluginUI`, inactive `direct` tools such as built-in `bash`, tools
  excluded by `script.tools.allow`, and tools without an object parameter schema — MUST be bound
  on `tools` as a function that rejects with an `Error` whose message is
  `tool <Name> is unavailable in a plugin UI call`, and MUST NOT appear in `dent.toolTypes()`.
- With pi's built-in MCP enabled, an `mcp__<server>__<tool>` name not registered when the
  script starts MUST be callable by property lookup (`typeof tools[name]` is `"function"`), but
  MUST NOT be reported by `in`, enumerated by `Object.keys()`, or declared by `dent.toolTypes()`.
  Repeated lookups of the same name MUST return the same function during the run.
  On invocation, the call MUST wait for the host to register that name before applying the same
  eligibility, validation, and execution rules as for a bound tool. A name excluded by
  `script.tools.allow` MUST reject as unavailable without waiting. The host and proxy registration
  waits share one 12,000 ms deadline from invocation. If registration has not occurred by that
  deadline in the host session, the call MUST reject as a `ToolError` naming the MCP tool, the
  host session, and the timeout, and pointing to `/mcp` to check if the server is still connecting
  or needs sign-in. Cancelling the call MUST stop the wait.
- Tool calls made by a plugin UI call write no tool log. Tasks dispatched through `Agent` or
  `Bash` register in the session's task registry as usual.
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
  the call is in flight, the proxy MUST abort the active proxy turn.
- If the proxy session fails to start, or the extension supplying a tool fails to load in the
  proxy, the proxied call MUST reject as a `ToolError` naming the cause; a failed startup clears
  the pending startup state so a subsequent proxied call may retry, and direct tools MUST remain
  unaffected.
- The proxy MUST start when an eligible MCP name lookup starts waiting for host registration,
  so both sessions can connect concurrently. Before entering the FIFO queue, a proxied MCP call
  MUST wait for the tool to register in the proxy session, sharing the deadline and cancellation
  behavior in [tool functions](#tool-functions). If the tool is missing and its enabled built-in MCP
  server can be identified unambiguously, the call MUST attempt one reconnect when that server needs
  sign-in or has failed. The proxy MUST use the host tool's server identity when available and MUST
  NOT infer ownership from a truncated name that could name more than one server. It MUST NOT start
  a reconnect unless at least one call for that server is still waiting within its registration
  deadline and has not been cancelled. An in-progress reconnect for the same server counts as the
  call's attempt and MAY finish after its last waiter leaves. The reconnect MUST use any credentials
  saved by the host, without requiring a proxy turn or interactive sign-in, and MUST NOT extend the
  registration deadline. A later call can try again if the previous attempt has ended. Calls ready
  to execute MUST NOT wait behind a call still waiting for registration. A proxy registration
  timeout MUST reject as a `ToolError` naming the MCP tool, the proxy session, and the registration
  timeout, and explaining that the server is slow or failed in the proxy. If its reconnect failed,
  the timeout MUST include the failure category without exposing credentials or raw server output.
  Interactive MCP sign-in takes place in the host session.
- On `session_start` (when a previous proxy exists) and on `session_shutdown`, the proxy MUST
  reject queued calls, abort any in-flight call, wait up to `1000` ms for inherited extensions to
  complete `session_shutdown`, and dispose its proxy session so inherited extensions (including
  MCP server connections) shut down cleanly.

## 5. UI feed {#ui-feed}

The UI feed uses the widget key `pi-dent-ui`. Each UI message and each reply MUST be emitted as
one host `setWidget("pi-dent-ui", [line])` call, where `line` is the JSON text of one of:

| `piDent` | `type`    | Other fields                                     |
| -------- | --------- | ------------------------------------------------ |
| `"ui/1"` | `message` | `id`: string; `data`: JSON value.                |
| `"ui/1"` | `reply`   | `id`: string; `ok`: `true`; `value`: JSON value. |
| `"ui/1"` | `reply`   | `id`: string; `ok`: `false`; `error`: string.    |

- Records MUST NOT be coalesced or dropped. Every `message` of a plugin UI call MUST be emitted
  before its `reply`, and a `message` MUST NOT be emitted after its `reply`.
- `data` in a `message` and `value` in a `reply` MUST NOT exceed the payload cap ([the `dent.ui` binding](#dent-ui)).
- Exactly one `reply` MUST be emitted for each `run` command with a non-empty string `id`:

| Outcome                                                               | Reply                                                                                               |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Returns a JSON value with size at most the payload cap.               | `ok: true`, `value` the return value.                                                               |
| Returns `undefined`, or ends by `process.exit(0)` / `process.exit()`. | `ok: true`, `value: null`.                                                                          |
| Returns a non-JSON value.                                             | `ok: false`, `error` the message of [the `dent.ui` binding](#dent-ui) for `<label>` `Return value`. |
| Returns a JSON value with size over the payload cap.                  | `ok: false`, `error` stating the return value exceeds the cap.                                      |
| Throws, is cancelled/killed, exits non-zero, or fails to start.       | `ok: false`, `error` naming the cause.                                                              |

- A failed `setWidget` call reports no failure (per `specs/AGENTS.md`).

## 6. Lifecycle {#lifecycle}

On `session_start` (when a prior session's calls or proxy remain) and on `session_shutdown`
(session switch, reload, or quit), every executing plugin UI call MUST be cancelled as in
[`cancel`](#cancel), and any active tool proxy MUST be disposed as in [tool proxy](#tool-proxy). Each cancelled plugin UI
call settles with `ok: false` and an `error` naming the session shutdown.

## 7. Extension event seam {#extension-event-seam}

Other extensions loaded in the same Pi instance MAY integrate with plugin UI script calls and the
plugin catalog through three synchronous `pi.events` channels:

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
  ([plugin admission](#plugin-admission)) whose `namespace` the boot snapshot does not hold, sorted
  in ascending ASCII order by `namespace`, so a namespace the snapshot holds appears once, with the
  boot entry's `root`. Each event performs its own late read, remembering every plugin that read
  resolves and forgetting every remembered namespace it no longer declares
  ([plugin admission](#plugin-admission)).
  - When that read throws, pi-dent MUST report one diagnostic of level `warning` through the
    extension instance's diagnostic reporter ([config-file.md, diagnostics](config-file.md#diagnostics))
    whose message is exactly
    `plugin-ui: failed to read the configuration for the plugin catalog: <message>`, `<message>`
    read as in the `run` reply's failure text ([plugin admission](#plugin-admission)), and MUST
    populate `payload.plugins` with the boot entries in plugin admission order followed by the
    entries remembered so far, sorted as above.

## 8. Specification gaps {#gaps}

- Exact wording of `reply` `error` strings is not specified beyond naming the cause, the
  non-JSON message of [the `dent.ui` binding](#dent-ui), and the fixed texts of
  [plugin admission](#plugin-admission).
- Interactive OAuth sign-in for an MCP server cannot prompt inside the headless tool proxy; the
  user must sign in through the host session first.
- Proxied tools do not declare or validate `outputSchema` / `structured` content because the host's
  `getAllTools()` metadata does not expose `outputSchema`.
- Rate limiting of UI messages is not specified.
