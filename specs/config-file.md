# Configuration file specification

This document specifies the layered configuration file: which files are read, in what order,
how they merge, and how failures behave. It also owns the pi-dent directory, the root of every
machine-wide path of pi-dent.

## 1. pi-dent directory {#pi-dent-dir}

The pi-dent directory holds pi-dent's machine-wide files. Its path is the value of the environment
variable `PI_DENT_DIR`, used as given, when that value is set and contains a character other than
whitespace; otherwise it is `~/.pi/pi-dent`, `~` being the user's home directory. The pi-dent
directory is always an absolute path: a relative value is resolved against the process working
directory. When the extension loads, it MUST replace a relative `PI_DENT_DIR` value in its process
environment with that absolute path, so that every worker and child process it starts (a script
worker, an Agent child session, a `Bash` command) inherits the absolute path. A script worker's working directory is the
script's, so the script runner MUST likewise replace a relative `PI_DENT_DIR` in the worker's
environment, including one added for that run, with its path resolved against the host process's
working directory. A consumer reads
`PI_DENT_DIR` from the process environment each time it resolves a path from it.

Every machine-wide file or directory that a spec of this folder places in the pi-dent directory
MUST be resolved from it, so that setting `PI_DENT_DIR` moves all of them together. A variable that
names one such file or directory on its own (such as `PI_DENT_TASKS_DB`, `PI_DENT_FLEET_DB`,
`PI_DENT_SEARCH_DB` or `PI_DENT_STATE_DIR`) wins over the path derived from the pi-dent directory,
as its owning spec states. Paths under a project's `<cwd>/.pi/pi-dent/` do not depend on the pi-dent
directory.

## 2. Layers {#layers}

`<cwd>` is the process working directory at the time of the boot read; the resulting snapshot
is shared by every consumer in the boot window regardless of a consumer's own working directory.
The global layer directory is the [pi-dent directory](#pi-dent-dir), written `<pi-dent-dir>` below;
the project layer directory is `<cwd>/.pi/pi-dent/`.
Each layer's `pi-dent.conf` lies directly in its layer directory. An optional lowest-priority
`bundled` layer MAY be supplied through the environment variable `PI_DENT_BUNDLED_CONF`: when set
to a non-empty string naming an absolute path, that file is read as the `bundled` layer; when unset
or empty, no `bundled` layer is read; when set to a non-empty string that is not an absolute path,
reading MUST produce one diagnostic naming `PI_DENT_BUNDLED_CONF` and contribute no `bundled` layer.
The `bundled` layer supplies configuration only and is not a layer directory for bare agents or
skills. Configuration is read from at most three layers, in merge order:

| Order        | Layer     | Path                                                      |
| ------------ | --------- | --------------------------------------------------------- |
| 0 (optional) | `bundled` | `PI_DENT_BUNDLED_CONF`, when set to an absolute file path |
| 1 (base)     | `global`  | `<pi-dent-dir>/pi-dent.conf`                              |
| 2 (priority) | `project` | `<cwd>/.pi/pi-dent/pi-dent.conf`                          |

A missing file contributes no layer, silently. One layer alone stands as the whole configuration.
pi-dent ignores project trust and trusts the workspace: it reads the project layer whether or not
the host marks the project as trusted.

## 3. Format {#format}

Each layer is a JSONC document ([JSONC]): JSON ([RFC 8259]) with comments and trailing commas. Its root MUST be an
object. A layer whose parse fails or whose root is not an object MUST produce one diagnostic and
be dropped; the remaining layers MUST still provide their values. A file-read failure other than a
missing file MUST produce one diagnostic and the layer dropped.

The unknown-key rule covers the keys of an object this folder's specifications define and read
from configuration, frontmatter, and plugin manifests; it does not cover the messages of
external protocols (billing.md states its own rule for a billing reply). An object with unknown
keys MUST produce exactly one diagnostic naming the object, all of its unknown keys, and, for
each key, the file of its owning layer ([attribution](#attribution)); those keys are ignored while the rest of the
object loads. For an object other than a layer's root, its text is
`<file>: <object>: unknown keys <key>, <key> ignored` when one file owns every key, else
`<object>: unknown keys <key> (<file>), <key> (<file>) ignored`. For the root keys of a layer,
the diagnostic also names the file and the supported set.

| Root key        | Contributing spec                                                         |
| --------------- | ------------------------------------------------------------------------- |
| `modelClasses`  | [model-string.md, model classes](model-string.md#model-classes)           |
| `agentLiveness` | [agent-tool.md, child session](agent-tool.md#child-session)               |
| `agents`        | [agent.md, the `agents` configuration override](agent.md#agents-override) |
| `plugins`       | [plugin.md, discovery](plugin.md#discovery)                               |
| `modelGuidance` | [model-guidance.md, configuration](model-guidance.md#configuration)       |
| `taskBrowser`   | [task-browser.md, configuration](task-browser.md#configuration)           |
| `footer`        | [footer.md, configuration](footer.md#configuration)                       |
| `recapModel`    | [slash-commands.md, input and model](slash-commands.md#input)             |
| `script`        | [script-tool.md, configuration](script-tool.md#configuration)             |
| `tools`         | [disabled tools](#disabled-tools)                                         |
| `browser`       | the host application's bundled browser extension (legacy)                                |
| `search`        | the host application's `Search` tool                                             |
| `terms`         | pi-dent-terms `specs/terms-tool.md`, Section 4.2                          |
| `web`           | pi-dent-web-fetch `specs/web-fetch.md`, Section 8                         |
| `webSearch`     | pi-dent-web-search `specs/web-search.md`, Section 7                       |
| `office`        | pi-dent-office `specs/office.md`, Section 8                               |

The root keys `terms`, `web`, `webSearch` and `office` are owned by the sibling packages
`pi-dent-terms`, `pi-dent-web-fetch`, `pi-dent-web-search` and `pi-dent-office`.
pi-dent MUST accept these keys, the host application's `search` key and the legacy `browser` key, MUST NOT validate their values or the
keys within them, and MUST NOT report an unknown key within them. Substitution
([value substitution](#value-substitution)) applies to their string values like any value.
[Merge](#merge) and [attribution](#attribution) apply to them like any root key.

`recapModel` optionally selects the model for `/recap` ([slash-commands.md, `recap`](slash-commands.md#recap)).
[slash-commands.md, input and model](slash-commands.md#input) owns its value, the boot diagnostic of an
invalid one, and its resolution.

### 3.1 Disabled tools {#disabled-tools}

`tools` MUST be an object. Its only key, `disabled`, is optional and MUST be an array of strings.
[Merge](#merge) applies: the highest-priority `tools.disabled` array replaces the whole lower-priority
array; `[]` clears it. After merging, a malformed `tools` or `tools.disabled` MUST produce one
[diagnostic](#diagnostics) naming that key and its [owning file](#attribution). An absent or
malformed value disables no tools; no part of a malformed array applies. An unknown key within
`tools` is reported by the unknown-key rule of [format](#format).

An entry matches the exact, case-sensitive registered tool name, including a pi built-in, a
pi-dent tool, or a tool from another extension. Entries are not trimmed or expanded as patterns.
Duplicate names have the same effect as one entry.

A disabled tool stays excluded for the whole session: no later activation, by pi-dent, the host
or another extension, may declare it to the model or execute it, except as the main-session gap
below allows.

- **Sessions pi-dent creates.** An `Agent` child session and the plugin UI tool proxy session
  ([plugin-ui.md, tool proxy](plugin-ui.md#tool-proxy)) MUST pass every disabled name that
  contains no `*` to the host's tool exclusion when the session is created, so that the host never
  registers, activates, declares or executes a tool of that name in that session. The host's
  exclusion reads `*` as a wildcard, so a name containing `*` MUST NOT be passed to it; such a name
  still matches only a tool of exactly that name, and the tool cap, the removal before every run
  and the call guard below enforce it. Every session therefore disables exactly the same tool
  names.
- **Main session.** pi-dent does not create the main session and cannot exclude a tool from its
  registry. At session start pi-dent MUST remove disabled names from the active tools, after its
  other session-start tool selection, and before every model run it MUST remove them from the
  active tools and the run's tool selection. Every tool pi-dent registers in the main session MUST
  carry the host's loadout hook, which the host calls each time it applies an active-tool set
  (including an activation during a run, such as by the host's `tool_search` or another
  extension); the hook MUST hide the declaration of every active disabled tool from model requests
  and the system prompt.
- **Calls.** When the host emits a `tool_call` event for a disabled name in the main session, an
  `Agent` child or the tool proxy session, including a nested call another tool makes through the
  host's tool execution, pi-dent MUST block it with `Tool <name> is disabled by tools.disabled.`
  where `<name>` is the tool name as a JSON string.
- **Tool caps.** The tool cap of an `Agent` dispatch, including a Fleet query child, MUST exclude
  disabled names, even if they are active at dispatch or supplied through an extension.
- **Bound tools.** A `Script` call MUST exclude disabled names from its bound tools regardless of
  `script.tools.allow`. A plugin UI call MUST treat disabled names as unavailable, in the tools
  pi-dent binds and in the replacement tools of a run override alike
  ([plugin-ui.md, tool functions](plugin-ui.md#tool-functions)), including names that would
  otherwise wait for late MCP registration. The tool proxy MUST reject a disabled name before it
  activates or executes anything.
- At main-session start, pi-dent MUST compare the disabled names with all tool names registered
  in the host at the check, including inactive ones. If any do not match, pi-dent MUST issue a
  single warning `pi-dent: <file>: tools.disabled: no registered tool named <names>` through
  the host's `notify` API. `<file>` is the owning file; `<names>` lists distinct unmatched entries
  in configuration order, each as a JSON string, separated by `, `. The warning is issued at most
  once per process, including across reloads. Unmatched entries still apply to tools registered later.

## 4. Merge {#merge}

Layers merge before any consumer validation or defaulting, on raw parsed values:

- Plain objects merge deeply and recursively, key by key.
- Arrays and every other value from the higher-priority layer replace the lower layer's value.
- A key present only in the lower layer is retained unchanged.

Each higher-priority layer wins every conflict (`project` over `global` over `bundled`); lower
layers supply only what higher layers do not declare.

## 5. Attribution {#attribution}

For any configuration key, the owning layer is the highest-priority layer that declares that
key as an own property (its path in the layer's root object). Diagnostics for a key MUST name
the owning layer's file path; when no layer declares the key, diagnostics MUST name the
highest-priority existing layer (or `<cwd>/.pi/pi-dent/pi-dent.conf` when no layer file exists).

## 6. Snapshot {#snapshot}

The merged configuration is part of the boot snapshot (alongside the agent catalog, skill
catalog, and plugin catalog). A boot — process start or reload — reads the layers once, and
every consumer inside that boot window reuses the read: the first reader performs the read;
later readers share its result silently. The next boot or reload starts a new window and
re-reads the files. Every boot window reads the layers from disk; there is no retained byte
snapshot.

All consumers inside one window observe the identical configuration image, even when the files
change mid-window. Configuration changes take effect only at the next boot — a restart or
reload — never mid-window, and change between windows is neither detected nor reported. A
window is bounded by boots, not sessions: one session can cross several windows through reload,
and one window can serve many sessions. Replacing the session through the host's `new`, `resume`,
or `fork` opens no window, though it starts a new extension instance
([billing.md, extension instance and held billing](billing.md#held-billing)).

The plugin inventory ([plugin.md, plugin inventory](plugin.md#plugin-inventory)) is no consumer of
the snapshot: each call reads the layers anew, and neither reads nor changes a window's image. A
late read ([plugin.md, live catalog](plugin.md#live-catalog)) is no consumer of the snapshot
either: it neither reads nor changes a window's image.

## 7. Diagnostics {#diagnostics}

A diagnostic is one message with level `warning`. Reading the boot snapshot collects
diagnostics from configuration, model classes, model guidance, agent and skill discovery,
plugin discovery, catalog composition, and environment values. The extension MUST report each
diagnostic once per boot window, on `session_start`, through the host `notify` API as
`pi-dent: <message>`. A diagnostic produced after boot (a late read, a billing failure) MUST be
reported through the host `notify` API as `pi-dent: <message>` at once while a session of the
extension instance is open, and otherwise at that instance's next `session_start`; it is not
de-duplicated against the boot window's diagnostics. The host `notify` API takes the levels
`info`, `warning`, and `error`; a session without a UI shows none. A diagnostic never fails the
boot. The diagnostics of a plugin inventory are returned to its caller per
[plugin.md, plugin inventory](plugin.md#plugin-inventory), and are not reported here.

## 8. Value substitution {#value-substitution}

String values in a layer can contain placeholders of the form `${token}`. The token set is:

| Token          | Expansion                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `env.<NAME>`   | The value of the environment variable `NAME`.                                                                          |
| `project.root` | The process working directory at the boot read — the same `<cwd>` that resolves the project layer ([layers](#layers)). |

- Substitution runs at layer read time, before validation and merging; substituted values are
  part of the boot snapshot, so later environment or working-directory changes do not
  propagate mid-window.
- Substitution applies to string values only; object keys are never substituted.
- `$$` renders a literal `$` (so `$${env.X}` writes `${env.X}` verbatim); `$$` is the only
  escape.
- `<NAME>` matches `^[A-Za-z_][A-Za-z0-9_]*$`. A `${` with no later `}` is an invalid form. A `$` followed by neither `$` nor `{` is a literal `$`.
- A reference to an undefined environment variable or any other invalid `${...}` form MUST
  produce one diagnostic; the containing value is absent from its layer (an object property is
  absent, an array element removed, merge falls through to lower layers) and MUST NOT expand to
  an empty string.
- A substitution diagnostic MUST name the path of the value in the layer's root object — dotted
  keys, array indices in brackets — and the file path of the layer whose value failed.

## 9. Normative references {#references}

- [JSONC] JSON with Comments (<https://jsonc.org/>): the document syntax of a layer.
- [RFC 8259] The JavaScript Object Notation (JSON) Data Interchange Format (STD 90),
  T. Bray, Ed., 2017.

## 10. Specification gaps {#gaps}

- Configuration-key diagnostic wording is open: any wording that names the file path selected by
  [attribution](#attribution) and the affected key is allowed.
- [Disabled tools](#disabled-tools) in the main session: the host offers an extension no way to
  exclude a tool from a session it did not create. Only while no tool pi-dent registers (`Script`
  and `AskUserQuestion` included) is active, a
  disabled tool activated during a run is declared to the model until the next run starts; and the
  text of host tools that list other tools (the result of `tool_search`, the description of
  `codemode`) can name a disabled tool. A call to it is still blocked.
