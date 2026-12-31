# `Script` tool specification

This document specifies the `Script` tool: in-process execution of agent-authored JavaScript or
TypeScript, its sources, inputs, results, timeout, and delivery, and the typed functions through
which a script calls the session's other tools. The plugin script it can read is owned by
[plugin.md](plugin.md). The extension MUST register the tool through the host `registerTool` API
with `name` and `label` `"Script"`; the host shows a call as a tool card
([tool-card.md](tool-card.md)).

## 1. Parameter schema {#parameter-schema}

The parameter schema is a JSON object schema with `type: "object"` and
`additionalProperties: false`:

| Field         | Type     | Contract                                                                                                                                                         |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`        | string?  | Inline JavaScript or TypeScript source.                                                                                                                          |
| `plugin`      | string?  | Namespace of the plugin owning the script.                                                                                                                       |
| `path`        | string?  | Plugin-relative path matching the plugin script path pattern of [plugin.md, plugin layout](plugin.md#plugin-layout).                                             |
| `input`       | object?  | JSON-compatible object exposed as the `input` binding ([execution model](#execution-model)). The schema admits any object and does not check JSON-compatibility. |
| `cwd`         | string?  | Working directory observed by the script ([execution model](#execution-model)): the `cwd` parameter ([task.md, the `cwd` parameter](task.md#cwd-parameter)).     |
| `timeout`     | integer? | Per-call timeout in milliseconds, `1` to `600000`. Omitted gives a foreground call `600000` ms and imposes no timeout on a background call.                      |
| `background`  | boolean? | Background delivery (default `false`).                                                                                                                           |
| `description` | string?  | UI label for the call.                                                                                                                                           |

The schema requires no field and admits no property other than these eight; it constrains the
types of the table and the `1` to `600000` bounds of `timeout`, and nothing else. The tool treats
a blank `code`, `plugin`, `path`, or `description` as absent ([validation](#validation) and [timeout and delivery](#timeout-delivery)): one that
is empty or has only white space.

## 2. Validation {#validation}

The host validates the call's arguments against the schema of [parameter schema](#parameter-schema) before the tool runs,
and rejects a call whose arguments do not satisfy it. That rejection is a schema rejection
([task.md, task kinds](task.md#task-kinds)).

The tool's own checks run after the host's, and the first of them precedes the row. After blank
values are treated as absent ([parameter schema](#parameter-schema)), the call MUST have exactly one source, inline `code`,
or `plugin` together with `path`; a call without one MUST be rejected, before any task row is
registered and with no file created, with one of these two verbatim strings as its text (the
source-shape rejection):

- when `code` is absent and neither `plugin` nor `path` is present, or when `code` is present
  together with any of `plugin` and `path`:
  `exactly one source is required: non-blank code, or non-blank plugin plus non-blank path`
- when `code` is absent and only one of `plugin` and `path` is present:
  `plugin source requires both non-blank plugin and non-blank path`

That rejection is neither a schema rejection, because the text is the tool's, nor a pre-start
rejection, because the call has no row ([task.md, task kinds](task.md#task-kinds)).

The remaining checks the schema cannot express MUST reject the call as a pre-start rejection
([timeout and delivery](#timeout-delivery)), checked in this order after the row is registered, the first failure reported:

- The invoking session ([task.md, host terms](task.md#host-terms)); the failure text is
  verbatim `pi-dent: no invoking session for the Script call`.
- The `cwd` check of [task.md, the `cwd` parameter](task.md#cwd-parameter).
- A `plugin` the live catalog ([plugin.md, live catalog](plugin.md#live-catalog)) does not
  resolve, a late read that throws included; the failure text is the unknown-plugin message of
  [plugin.md, plugin catalog](plugin.md#plugin-catalog). A plugin the live catalog resolves from a
  late read is used, with `path` resolved against the resolved plugin's root.
- With a plugin source, a `path` that does not match the plugin script path pattern of
  [plugin.md, plugin layout](plugin.md#plugin-layout), or that does not resolve to a contained path
  ([plugin.md, contained paths](plugin.md#contained-paths); root: the plugin root).
- A plugin script file that is missing at call time ([plugin.md, contained paths](plugin.md#contained-paths)); the
  failure text is `plugin "<plugin>": missing script <path>`, `<path>` the resolved path.
- A plugin script file that exists but cannot be read; the failure text is
  `plugin "<plugin>": failed to read <path>: <error>`, `<path>` the resolved path and `<error>` the
  error's system error code when it has one, else its message.

The plugin script file MUST be read fresh at call time per [plugin.md, plugin catalog](plugin.md#plugin-catalog).

## 3. Execution model {#execution-model}

- A call runs one script in an in-process worker thread. The worker is a lifecycle boundary, not a
  sandbox: scripts run with the caller's privileges and full Node capabilities. No external
  runtime binary is invoked.
- ESM semantics, TypeScript syntax, and top-level `await` MUST work with no build step.
- Imports resolve `node:*` builtins and, by name, exactly these bundled packages: `cheerio`,
  `csv-parse`, `csv-stringify`, `fast-xml-parser`, `file-type`, `glob`, `gray-matter`, `ini`,
  `js-yaml`, `jsonc-parser`, `jszip`, `semver`, `smol-toml`; and by name the host packages. Web
  globals (`fetch`, `URL`, `AbortController`, `TextEncoder`/`TextDecoder`, `crypto`, `Buffer`, `process`, `console`,
  timers), `tools` ([calling a tool](#calling-tool)), and the frozen global `dent` namespace are pre-bound. Nothing is
  auto-installed: any other bare specifier resolves by Node resolution from the script's file name
  (the plugin script, or `<cwd>/__pi_dent_script__.ts` for inline `code`).
- The host packages come from the environment variable `PI_DENT_SCRIPT_PACKAGES`, read from the
  host process environment at each call: unset or empty, there are none. Its value is a JSON
  object mapping an import specifier to an absolute path, or to an object with the string field
  `path`, that path, and the optional string field `note`. A key that is a package name (`xlsx`,
  `@scope/name`) maps to the installed package directory, whose `package.json` has the key as its
  `name`; the name imports the file of the package's `.` export under the conditions
  `node`, `import`, `default`, `require` when it has `exports`, else the directory through `main`
  or `index.js`. Any other `<name>/<rest>` without its own key imports the path `<rest>` under the
  directory when the package has no `exports`, and does not resolve when it has. A key that is a
  package name followed by `/<subpath>`, whose segments are neither empty, `.` nor `..`, maps to
  an existing file, which that specifier imports. An entry is refused when:

  1. its value is an object with a field other than `path` and `note`, or a `note` that is not a
     string;
  2. its key is neither form above;
  3. its key's package name is a Node builtin or a bundled package (the builtin or bundled package
     stays);
  4. its path is not a string holding an absolute path;
  5. its key is a package name and its directory holds no `package.json` that is read and parsed as a JSON object,
     its `package.json` does not have the key as its `name`, its `exports` has no `.` entry, the
     target of its `.` export is not a relative path inside the package directory, or the file its
     `.` export names is not a file;
  6. its key is a package name followed by `/<subpath>` and its path is not an existing file.

  Of an entry's several problems, the tool reports the first of them in that order.

- Each refused entry, a value that does not parse as JSON, and a value that parses to anything but
  a JSON object, is a problem; a value that does not parse as JSON is a problem of its own, never a
  value that is not a JSON object. A value that is not a JSON object is read for no entry, so its
  call has no host packages; otherwise a call imports the host packages of the entries not refused.
  Each problem is one line `PI_DENT_SCRIPT_PACKAGES: <problem>` written to the call's `stderr`
  before the script's output. `<problem>` is one of these, `<key>` the entry's key as written,
  `<path>` the value's path, `<name>` the manifest's `name` in its JSON form (`undefined` when
  absent), `<target>` the `.` export's target in its JSON form, `<manifest>` the directory's
  `package.json`, and `<message>` the first
  line of the error the system or the JSON parser raised, which is not pi-dent's text, or
  `not a JSON object` for a `<manifest>` that parses to anything but a JSON object:

  | Case                                                                         | `<problem>`                                                                                  |
  | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
  | The value does not parse as JSON                                             | `not JSON: <message>`                                                                        |
  | The value parses to anything but a JSON object, `null` and an array included | `not a JSON object`                                                                          |
  | An entry's value has a field other than `path` and `note`                    | `<key>: unknown field "<field>"`, several fields separated by `, `                           |
  | An entry's `note` is not a string                                            | `<key>: note is not a string`                                                                |
  | The key is neither a package name nor a package name with `/<subpath>`       | `"<key>": not a package name or subpath`                                                     |
  | The key's package name is a Node builtin                                     | `<key>: a Node builtin; the builtin stays`                                                   |
  | The key's package name is a bundled package                                  | `<key>: a bundled package; the bundled one stays`                                            |
  | The path is not a string holding an absolute path                            | `<key>: <path in its JSON form> is not an absolute path`, an absent path written `undefined` |
  | `<manifest>` cannot be read or parsed, or is not a JSON object               | `<key>: cannot read <manifest>: <message>`                                                   |
  | `<manifest>` names another package                                           | `<key>: <manifest> names <name>`                                                             |
  | `<manifest>` exports no `.`                                                  | `<key>: <manifest> exports no "." entry`                                                     |
  | A `.` export's target is not a relative path inside the package              | `<key>: its "." export <target> is not a relative path inside the package`                   |
  | A `.` export names no file                                                   | `<key>: its "." export <path> is not a file`                                                 |
  | The path of a `/<subpath>` key is not an existing file                       | `<key>: <path> is not a file`                                                                |

  A plugin UI call ([plugin-ui.md, `run`](plugin-ui.md#run)) imports the host packages of
  `PI_DENT_SCRIPT_PACKAGES` as read at that call, and its problems are `warning` diagnostics ([config-file.md, diagnostics](config-file.md#diagnostics)),
  not `stderr` lines: the call MUST report each distinct problem line
  `PI_DENT_SCRIPT_PACKAGES: <problem>` as one diagnostic whose message is exactly that line, in
  production order, and MUST NOT report a problem line that it or an earlier plugin UI call of the
  same extension instance already reported. The problems MUST NOT change the host packages the call
  imports, which are those of the entries not refused, or its reply. A `Script` call writes its
  problems to its `stderr` on every call, whether or not a plugin UI call reported the same line.

- The tool description lists the bundled packages, and, by specifier, the host packages of the
  entries not refused when the tool is registered, each followed by its trimmed `note` in
  parentheses when that is not empty.
- The frozen global `dent` object holds:
  - `dent.apiVersion`, the number `1`: the version of the script contract of this spec and
    [plugin-ui.md](plugin-ui.md), a non-writable own property;
  - `dent.toolTypes()`, returning the tool declarations of the call ([tool declarations](#tool-declarations)), as a string;
  - `dent.ui`, which is `undefined` outside a plugin UI call ([plugin-ui.md, the `dent.ui` binding](plugin-ui.md#dent-ui));
  - `dent.state`, bound for plugin scripts and `undefined` for inline scripts
    ([plugin-state.md, the `dent.state` binding](plugin-state.md#dent-state)).
- Every call compiles its script and every module it imports afresh in a new worker: no module
  instance or module state is cached or reused across calls.
- `input`, when provided, reaches the script as the top-level `input` binding and
  `globalThis.input`, the latter a non-writable, non-configurable own property of the worker's global object, so every module
  the script imports reads the same value through `globalThis.input`; it is isolated from the caller by structured cloning. For a plugin script,
  omitted `input` leaves `input` `undefined`; a plugin script conventionally treats that as a help
  request and returns structured help. Explicit `input: {}` is execution input. Inline `code` has
  no help convention.
- The script's `cwd` MUST be observed by `process.cwd()`, by every relative path argument to
  `node:fs` and `node:fs/promises` functions however imported (a `symlink` target is passed
  unchanged), by `path.resolve`, and as the default working directory of processes started
  through `node:child_process`; other modules use the host process working directory. A glob
  pattern is not a path: `glob`, `globSync`, and the `node:fs/promises` `glob` MUST pass their
  pattern unchanged and MUST resolve a relative or absent `cwd` option against the script `cwd`.
  A relative `cwd` option passed to a `node:child_process` function MUST resolve against the
  script `cwd`.
- A `node:fs` or `node:fs/promises` function patched to observe the script `cwd` MUST keep the
  original's own properties: `realpathSync.native`, `realpath.native`, and the `promisify`
  behavior of `fs.exists` included.
- The worker's `process.env` is the host process environment, with the call's caller-supplied
  environment merged over it, and then the session temporary folder of
  [bash-tool.md, execution model](bash-tool.md#execution-model) applied to it. When the session temporary folder of
  [bash-tool.md, execution model](bash-tool.md#execution-model) sets `TMPDIR`, `os.tmpdir()` in the script returns it.
- `console.log` / `console.error` are captured as `stdout` / `stderr`, each stream capped at
  1 MiB (`1048576` bytes) of its text encoded as UTF-8: the first chunk that would exceed the cap
  is cut at the cap on a character boundary and followed by the truncation marker
  `\n... [truncated] ...\n`, later output of that stream is dropped, and the stream is reported in
  `details.truncated` (`{ stdout: boolean, stderr: boolean }`).
- `process.exit(code)` inside the worker is intercepted without terminating the host process: it
  settles the run with `exitReason: "exit-called"` and `exitCode: code` (default `0`) and throws an
  error the script can catch in place of returning, whose `code` is `exit-called`. The tool MUST drop the script's timers and
  immediates pending at the call, and MUST NOT run one the script registers after it. The worker
  MUST keep its event loop running while a child of the spawned tree lives ([timeout and delivery](#timeout-delivery)), so the
  children the tool kills at settlement can still be reaped; the script's other pending callbacks —
  an I/O completion, a promise continuation — MAY run until the tool terminates the worker, as MAY
  the code of a script whose run settled for any other `exitReason`.
- A thrown error or unhandled rejection settles the run with `exitReason: "threw"`, formatting
  the error's `name`, `message`, and `stack` as strings; nested `cause` chains are not
  propagated. So does the worker ending without settling, with the message
  `script worker exited unexpectedly (code <code>)`. The error text — the `stack`, preceded by
  the line `<name>: <message>` when the `stack` has no such line — is appended to `stderr` at
  settlement, on a new line, and is not otherwise written to `stderr`.

## 4. Module contract {#module-contract}

- A script declares its return value with a top-level default export (`export default <expr>`)
  or a top-level `return` statement.
- A top-level `return` is a `return` statement outside every function and class body, at the
  module body's top level or nested in its statements (`if`, `for`, `switch`, `try`, a labelled
  or bare block). The module
  body MUST parse with such statements allowed, in plain and in TypeScript source, with or without
  `import` and `export` declarations. When one executes, the module body completes as a function
  body does at that `return` — enclosing `finally` blocks run, and `import` declarations, hoisted,
  have already loaded — and the statement's operand — `undefined` for `return;` — is the return
  value, ahead of a default export, of `module.exports`, and of the completion value; statements
  after it, an `export default` included, do not run. A `finally` block that itself returns or
  throws replaces that outcome, as in a function. A top-level `return` after a top-level `await` behaves the same. A
  thenable operand is awaited: its fulfilment value is the return value, and its rejection settles
  the run as a thrown error ([execution model](#execution-model)).
- A script that fails to parse as a module MUST NOT run: the run settles with
  `exitReason: "threw"`, the error's `name` `SyntaxError` and its `message` the parser's text
  followed by ` (<file>:<line>:<column>)`, `<file>` the script's file — the plugin script's
  resolved path, or `<cwd>/__pi_dent_script__.ts` for inline `code` — `<line>` counting from 1.
- Without a default export and with no top-level `return` executed, the return value is the module
  body's completion value; it is `undefined` when the body contains top-level `await` or a
  top-level `return`, or does not end with an expression statement. Top-level `await` is an `await` expression or a `for await` statement outside every
  function and class body; the word `await` in a comment, a string, a template, a regular
  expression, or a nested function does not make the completion value `undefined`. A body whose
  top level uses the identifier `arguments` MAY have the completion value `undefined`. A missing
  default export MUST NOT fail the run.
- When the module body sets `module.exports` to a primitive or `null`, that value is the return
  value: it is used when there is no default export, ahead of the completion value.
- A script can declare `const`, `let`, `var`, `function`, or `class` for a pre-bound name
  ([execution model](#execution-model)), shadowing that binding; with no default export, a script declaring `var` for such
  a name has the completion value `undefined`.
- A return value that cannot be structured-cloned degrades, without failing the run, to the
  string `<non-cloneable: <error>>`, `<error>` being the string form of the cloning error; that
  string is then the return value.

## 5. Result contract {#result-contract}

- The foreground body (`content[0].text`) is `stdout`, then `\n--- stderr ---\n<stderr>` when
  `stderr` is non-empty, then `\n--- return ---\n<rendered>` when `exitReason` is `ok`, then
  `\nFull return value: <outputPath>` when the return json section applies ([result contract](#result-contract), below),
  followed by ` (or <hint>)` with the full-output hint `<hint>` for the task
  ([search-tool.md, full output](search-tool.md#full-output)), then
  `\n--- exited <exitReason>[ code=<exitCode>] in <durationMs>ms ---`, then
  `\n--- killed by the user from the task browser ---` when the run ended as a browser kill
  ([task-registry.md, task row](task-registry.md#task-row)), then
  `\n--- tool calls: <n>; log: <toolLogPath>; read it with SessionSearch, session <taskId> ---` when the run
  made one or more nested calls ([tool log](#tool-log)), then `\n--- return metadata ---\n<json>` when
  `exitReason` is `ok`. `<n>` is the number of nested calls the run made. `<rendered>` is the
  return value rendered per the rendering rules below; `<json>` is `details.returnValueRender`
  serialized as single-line JSON; ` code=<exitCode>` is present only when `exitCode` is.
- `details` carries `{ stdout, stderr, returnValue?, returnValueRender?, exitReason, exitCode?,
  truncated: { stdout, stderr }, durationMs, taskId?, outputPath, toolCalls, toolLogPath?,
  background? }`. `outputPath` is present for every call that starts a run ([timeout and delivery](#timeout-delivery)).
  `toolCalls` is the number of nested calls the run made, `0` when it made none or did not start;
  `toolLogPath` is present exactly when the tool log was created ([tool log](#tool-log)). `returnValue` and
  `returnValueRender` are present exactly when `exitReason` is `ok`. The run starts when the
  worker is created and ends at settlement; `durationMs` is the whole milliseconds between them,
  rounded down, and `0` when no run started.
- A JSON-compatible value is `null`, a boolean, a finite number, a string, a dense array (no
  missing elements / holes) whose elements are JSON-compatible, or a plain object (prototype
  `Object.prototype` or `null`) whose own enumerable values are JSON-compatible, with no cycles.
- A JSON-compatible return value round-trips as `details.returnValue`, a non-cloneable marker
  string ([module contract](#module-contract)) included; any other return value, `undefined` included, uses
  `{ type: "non-json-return-value", representation: string }` there, `representation` being
  `<rendered>`.
- `details.returnValueRender` carries `{ stringsOverLimit, truncatedStrings, aggregateTruncated }`.
  `stringsOverLimit` is the number of strings clipped, the length of `truncatedStrings`; each is
  `{ path, originalLength, renderedLength: 500 }`, where `path` is the array of property names
  and indexes from the root `[]`. `aggregateTruncated` is `true` when the aggregate cap applied.
- Rendering rules. A string longer than 500 characters is clipped to its first 500 characters
  followed by `... [truncated]`; the aggregate render is capped at 10000 characters
  (`\n... [aggregate truncated] ...` appended after the first 10000). Values render as:

  | Value                                                  | Rendering                                                                                                                                         |
  | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `null`, `undefined`                                    | `null`, `undefined`.                                                                                                                              |
  | string                                                 | A JSON string literal of the (clipped) string.                                                                                                    |
  | number, boolean                                        | The value's string form.                                                                                                                          |
  | bigint                                                 | The decimal digits followed by `n`.                                                                                                               |
  | function                                               | `[Function <name>]`, `anonymous` for a nameless function.                                                                                         |
  | symbol                                                 | Its string form.                                                                                                                                  |
  | array                                                  | `[]` when empty, else `[`, one member per line indented by 2 spaces per nesting level, members separated by `,`, then `]` at the parent's indent. |
  | plain object (prototype `Object` or `null`)            | `{}` when empty, else the array layout with `<JSON string literal of key>: <value>` members, own enumerable string keys in insertion order.       |
  | array or plain object already being rendered (a cycle) | `[Circular]`; a cyclic value is not JSON-compatible.                                                                                              |
  | any other object                                       | The output of Node.js `util.inspect` with default options; its strings are not clipped.                                                           |

- A JSON-compatible return value whose rendering is clipped (`stringsOverLimit` above `0`, or
  `aggregateTruncated` `true`) has its full value appended to `outputPath` ([timeout and delivery](#timeout-delivery)) as one
  section, `\n--- return json ---\n<json>`, `<json>` being `JSON.stringify` of the value (single-line,
  unclipped). The section follows the `\n--- return ---` block and precedes the `\n--- exited`
  block. No other return value adds it, and the body does not carry the section. When
  `JSON.stringify` throws for a clipped value, the section does not apply: nothing is written, no
  `Full return value` line is added, and the run is unaffected. When the section applies, the body
  carries the `Full return value` line after its `\n--- return ---` block: the body's
  only path to the full value. `details` has no path field for it. A failure to write `outputPath`
  MUST NOT fail the call, and no field reports it.
- `exitReason` is one of `running` (initial background return), `ok` (normal completion),
  `exit-called` (`process.exit`), `timeout` (deadline expired), `threw` (uncaught error), `killed`
  (`Task` `kill`), or `aborted` (tool-call signal). The call is an error (`isError: true`)
  unless `exitReason` is `ok`, `exit-called`, or `running`.

## 6. Timeout and delivery {#timeout-delivery}

- Every settled run MUST terminate its worker outright (`worker.terminate()`) and, when the
  script has spawned children, MUST first signal the spawned process tree with `SIGTERM`.
  After that signal, the tool MUST drain child exit reports, checking every 25 ms whether
  direct children remain, until a check finds none or 200 ms have elapsed since `SIGTERM`,
  whichever occurs first, then send `SIGKILL` to the remaining tree. After `SIGKILL`, it MUST
  drain again with the same check interval until a check finds no direct children or 100 ms
  have elapsed since `SIGKILL`, whichever occurs first, then terminate the worker.
  That holds for every `exitReason` a settlement carries, `ok` and `exit-called` included. A child
  that has already exited is part of the tree: its process group, which can still hold processes,
  MUST be terminated too. A process group with no members when its leader exits is no longer part
  of the tree, and its pid MUST NOT be signalled at settlement. A child that does not lead its own
  process group MUST be signalled by its process ID alone, never as a group. A foreground call
  MUST NOT move itself to the background. The tool MUST leave no child of the tree that it terminated
  in the host's process table: on a platform where a terminated process stays there until its parent
  reaps it, the worker reaps it before the tool terminates the worker, an `exit-called` settlement
  included.
- On Windows, the signals of the rule above are one forced termination of the spawned child's
  process tree. A failure to start it MUST be reported as one `warning` through the session's
  warning channel ([agent-tool.md, tools](agent-tool.md#tools)), naming the failure and its error;
  a later such failure in the same call is dropped.
- Except for the source-shape rejection of [validation](#validation) and a call where [task.md, task kinds](task.md#task-kinds) registers no row, every call registers one task row (`kind: "script"`) after the host
  has accepted its arguments and the source shape, and before the remaining checks of [validation](#validation),
  `label` set to `description` when [parameter schema](#parameter-schema) does not treat it as absent, else to `path` when
  [parameter schema](#parameter-schema) does not treat it as absent, else to the first line of `code` with its leading white
  space, line breaks included, removed, cut to 500 characters (no marker); task lifetime, cohort,
  and completion notification follow [task-registry.md](task-registry.md). The label MUST NOT be
  empty: the source-shape rejection of [validation](#validation) guarantees a present `path` or a `code` with a
  non-white-space first character. The registration sets the row's `code`
  ([task-registry.md, task row](task-registry.md#task-row)): an inline call to the call's `code` text; a
  plugin call, to the file's content once the source resolution of [validation](#validation) has succeeded and
  before the run starts, so a call failing it leaves `code` empty.
- Registering into a task registry that is not live fails the call with the tool error of
  [task-registry.md, ownership](task-registry.md#ownership); the error's `details` carries
  `code` `registry-not-live`.
- In both foreground and background delivery, the run's stdout and stderr chunks MUST be appended
  to the row's progress projection as they arrive, in arrival order, and not one line per stream,
  with lines formed, and each entry built from its line's display text and cut, as
  [bash-tool.md, output capture](bash-tool.md#output-capture) states for progress entries; the unterminated last line
  is appended at settlement.
- A call failing the remaining checks of [validation](#validation) is a pre-start rejection: its row is consumed
  ([task-registry.md, cohorts and completion notification](task-registry.md#cohorts)) and settles `failed`, and the call returns the
  tool error directly in both foreground and background delivery.
- In a call that passes [validation](#validation), a cancellation before the worker starts, and in a foreground
  call also an abort, a tool-call signal already aborted included, MUST prevent the run; the row
  settles with that outcome's `exitReason`, and its body is the `\n--- exited` block of [result contract](#result-contract)
  alone. A background call so prevented still returns the background result below.
- A foreground call aborts when its tool-call signal aborts (`exitReason: "aborted"`). A
  background call MUST ignore the tool-call signal, before and after the call has returned: a
  background call never aborts, and a tool-call signal already aborted MUST NOT prevent the run.
- A call's deadline is its `timeout`, counted from the run's start; when `timeout` is omitted, a
  foreground call takes the [parameter schema](#parameter-schema) default and a background call
  has none.
- `background: true` returns immediately (`isError` unset) with the text
  `Script started in background (taskId <taskId>).\nTool calls, if the script makes any: <toolLogPath>`
  and `details` `{ taskId, outputPath, background: true, exitReason: "running", stdout: "",
  stderr: "", truncated: { stdout: false, stderr: false }, durationMs: 0, toolCalls: 0 }`.
  `<toolLogPath>` is the path of [tool log](#tool-log), named whether or not the log is ever created. In
  both deliveries, the row settles with the [result contract](#result-contract) body as its result text and `outputPath` as
  its `resultPath`.
- In both foreground and background delivery, captured output is appended to `outputPath` as it
  arrives, stdout and stderr chunks interleaved in arrival order without labels. On settlement, the
  `\n--- return ---` block, the `\n--- return json ---` section when [result contract](#result-contract) adds it, and the
  `\n--- exited`, `\n--- killed by the user from the task browser ---`, `\n--- tool calls` and
  `\n--- return metadata ---` blocks of [result contract](#result-contract) are appended to `outputPath`, in that order. The
  `Full return value` line is not appended.
- The output file, `outputPath`, is `<dir>/output/<safeTaskId>.log`, where `<dir>` is the agent
  directory of the session that invoked the task ([agent-tool.md, child session](agent-tool.md#child-session)) and
  `<safeTaskId>` is the safe name of that section applied to the task ID. A tool writing the file
  MUST create `<dir>/output/`, and `<dir>` itself when it is absent. The file lives inside `<dir>`
  and is deleted only with it, by the retention sweep ([agent-tool.md, retention sweep](agent-tool.md#retention-sweep)).
- A failure to create or write `outputPath` MUST NOT fail the call, and no failure is reported.
- Output path hint. When a `read` tool result has `isError` `true`, its text contains `ENOENT`, and
  the base name of its `path` argument is `<safe>.log`, where `<safe>` is one or more characters of
  `A–Z`, `a–z`, `0–9`, `.`, `_`, and `-`, the hook MUST search for files of exactly that base name
  under the search root of the session that made the call, as follows:
  - The search root is, for the main session, the directory `PI_DENT_SESSION_DIR` names in the
    process environment, when that variable is set; for a child session, the child's agent
    directory ([agent-tool.md, child session](agent-tool.md#child-session)). With no root, the hook does nothing.
    The search MUST NOT walk outside the root.
  - The hook is registered for the main session and for every child session.
  - The search visits the root, and each subdirectory whose name ends in `.agents` or is `output`,
    recursively. It MUST NOT enter any other directory and MUST NOT follow a symbolic link. The root
    is at depth 0; a subdirectory is one level deeper than its parent.
  - The search counts each directory entry it reads, in every visited directory. When the count
    exceeds 10000, or a directory deeper than 16 would be visited, the search stops and the result
    is unchanged.
  - A match is a regular file of that base name directly inside a visited `output` directory.
  - When exactly one match exists, the last text part's text MUST gain `\n` followed by
    `Did you mean <path>?`, `<path>` being the match's absolute path. With zero or several matches,
    the result is unchanged.
  - The hook MUST NOT throw, and MUST NOT change the result of any other tool or of a `read` result
    that is not such an error.
- Inspection and cancellation go through the `Task` tool ([task-tool.md](task-tool.md)); the task
  browser's kill key cancels through the same handler ([task-browser.md, kill key](task-browser.md#kill-key)), and the body names a browser kill ([result contract](#result-contract)). The task row's cancellation handler
  terminates the worker and its spawned process tree per the termination rule above
  (`exitReason: "killed"`).
- The task settles `cancelled` when `exitReason` is `killed` or `aborted`, `failed` when it is
  `timeout` or `threw`, and `completed` otherwise.
- Child processes spawned by a script are owned by the host runtime; their termination follows the
  worker termination rule above. `Bash` `background: true` ([bash-tool.md, timeout, termination, and delivery](bash-tool.md#timeout-delivery)) keeps a command running beyond a tool call. A child process spawned with an `env`
  option the script passes that does not name `PI_DENT_SESSION_DIR` or `PI_DENT_SESSION_KIND` MUST
  still receive the script's values ([agent-tool.md, child session](agent-tool.md#child-session);
  [session-tool.md, environment variable](session-tool.md#environment-variable)), when set; likewise each of
  `TMPDIR`, `TMP` and `TEMP` that the worker's `process.env` holds and that `env` option does not
  name. A call to `spawnSync`, `execSync`, or `execFileSync` MUST throw an error inside the script, whose `code` is `sync-spawn-rejected`;
  uncaught, it settles the run with `exitReason: "threw"`.
- A child process a script spawns MUST NOT receive the host process's standard streams. When its
  `stdio` option is `"inherit"`, or an element of it is `"inherit"`, a numeric file descriptor
  `0`, `1`, or `2`, or the worker's `process.stdin`, `process.stdout`, or `process.stderr`, the
  tool resolves each such element before the spawn: stdin to `"ignore"`, stdout and stderr to
  pipes whose chunks the run appends to its captured output as they arrive, in arrival order,
  like the worker's own writes. A `stdio` element that names a different file descriptor or an
  already-open file passes through unchanged. The resolution applies to `spawn`, `exec`,
  `execFile`, and `fork`, `fork` with `silent` unset or `false` included, whose stdio is
  otherwise inherited. The child's standard streams are therefore never a terminal.

## 7. Configuration {#configuration}

The root key `script` of the configuration file ([config-file.md, format](config-file.md#format))
configures the `Script` tool:

| Key                    | Type      | Contract                                                                                                            |
| ---------------------- | --------- | ------------------------------------------------------------------------------------------------------------------- |
| `script`               | object?   | The `Script` options.                                                                                               |
| `script.network`       | object?   | Reserved network options (validated and accepted; no network filter is enforced while scripts run in Node workers). |
| `script.network.allow` | string[]? | Reserved host-name allowlist (validated as a string array; ignored at run time while scripts run in Node workers).  |
| `script.tools`         | object?   | The tool function options.                                                                                          |
| `script.tools.allow`   | string[]? | Names of the tools a script may call ([bound tools](#bound-tools)), compared case-sensitively. Default: `["*"]`.    |

A `script`, `script.network`, or `script.tools` value that is not an object, and an `allow` that
is not an array of strings, MUST produce one diagnostic naming its layer file
([config-file.md, attribution](config-file.md#attribution)) and be ignored, so the default applies. Unknown
keys follow the unknown-key rule ([config-file.md, format](config-file.md#format)). The key loads and
merges per [config-file.md, merge](config-file.md#merge) and [config-file.md, value substitution](config-file.md#value-substitution): arrays replace, so a layer
declaring `allow` replaces every lower layer's list whole.

## 8. Tool functions {#tool-functions}

A script calls the session's other tools through typed functions, one per tool, and never by
passing a tool name as a string. The host gives a running tool the callable tools: the list of
tools it can run on the session's behalf, each with a `name`, a `description`, a `parameters`
JSON Schema, and optionally an `outputSchema` JSON Schema. The host also gives it a function that
runs one callable tool by name with an arguments object, through the same argument validation,
hooks, and permission checks as a call the model issues, and that resolves, without rejecting, to
the tool's result (`content`, `details`, optional `structuredContent`) and an `isError` flag. A
call made that way is a nested call.

### 8.1 Bound tools {#bound-tools}

- The tool reads the callable tools once per call, after the checks of [validation](#validation) have passed. The
  bound tools are the callable tools of that reading, without:
  - the tool named `Script`;
  - a tool excluded by [config-file.md, disabled tools](config-file.md#disabled-tools);
  - a tool whose name matches no entry of `script.tools.allow` ([configuration](#configuration)). An entry matches a
    name equal to it; an entry ending in `*` matches every name that starts with the text before
    the `*`, so the entry `*` matches every name;
  - a tool whose `parameters` is not an object with `type` equal to `"object"` (an unbindable
    tool).
- An MCP tool whose effective exposure is `hidden` is no callable tool, and MUST NOT be bound because
  the run's plugin source declares its server.
- The `tools` binding holds an own enumerable property `Script` whose value is a function that
  always rejects with an `Error` whose message is exactly
  `tools.Script is not callable from a script; invoke the Script tool directly`, and whose `code`
  is `script-not-callable`; a plugin UI call
  binds `tools.Script` as [plugin-ui.md, tool functions](plugin-ui.md#tool-functions) says instead.
- The tool registration MUST set the host's `reachesTools` field so that every `Script` call is
  reported as reaching all tools.

> Note (non-normative): `reachesTools` lets an extension that registers tools late, such as one
> whose servers are still connecting, finish before the callable tools are read.

### 8.2 Tool declarations {#tool-declarations}

The tool declarations are one TypeScript text, lines joined by `\n`, with a final `\n`. They are
these lines verbatim, with `<members>` and `<unbound>` replaced as below:

```ts
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "other"; readonly kind: string };
type ToolResult<S = Json> = {
  readonly text: string;
  readonly content: readonly ToolContent[];
  readonly details: Json | undefined;
  readonly structured: S;
};
declare const tools: {
<members>
};
<unbound>
```

- `<members>` is one member per bound tool, in ascending order of name. A member is, when its
  doc text is not empty, the line `  /** <doc> */`, then the line
  `  readonly <key>: (args: <A>) => Promise<<R>>;`. With no bound tool, the `<members>` line is
  absent.
  - `<doc>` is the tool's `description` up to its first line break (`\r\n`, `\r`, or `\n`), with
    leading and trailing white space removed, every `*/` replaced by `* /`, cut to its first 200
    characters (no marker).
  - `<key>` is the tool's name when it matches `[A-Za-z_$][A-Za-z0-9_$]*`, else the name as a
    JSON string literal.
  - `<A>` is the type text of `parameters`.
  - `<R>` is `ToolResult` when the tool has no `outputSchema`, else `ToolResult<<S>>`, `<S>`
    being the type text of `outputSchema`.
- `<unbound>` is one line per unbindable tool that is not `Script` and matches
  `script.tools.allow`, in ascending order of name:
  `// not bound: <name>: parameters is not an object schema`. With no such tool, the line is
  absent.

The type text of a schema is given by the first row of this table that applies. A `$defs` or
`definitions` name is looked up in the root schema, the tool's `parameters` or `outputSchema`, and
is all the text of the `$ref` after `#/$defs/` or `#/definitions/`, taken as written with no
unescaping. A schema is being typed from the moment a `$ref` names it until its type text is
complete, so a schema that refers to itself, directly or through others, meets the second `$ref`
row. In every row, an `enum`, `anyOf`, `oneOf`, `allOf`, or `type` array that is empty, and an
`enum`, `anyOf`, `oneOf`, or `allOf` that is not an array, counts as empty; a `properties` that is
not an object, an array included, counts as absent.

| Schema                                                                                    | Type text                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `false`                                                                                   | `never`                                                                                                                                                                                                |
| `true`, or a value that is not an object: `null` and an array included                    | `Json`                                                                                                                                                                                                 |
| has `$ref` equal to `#/$defs/<n>` or `#/definitions/<n>`, naming a schema not being typed | The type text of the named schema.                                                                                                                                                                     |
| has any other `$ref`: another form, a missing name, or a schema already being typed       | `Json /* unsupported: $ref */`                                                                                                                                                                         |
| has `const`                                                                               | The literal of the value.                                                                                                                                                                              |
| has `enum`                                                                                | The union of the literals of its values; `never` when empty.                                                                                                                                           |
| has `anyOf` or `oneOf` (`anyOf` when both)                                                | The union of the type texts of its members; `never` when empty.                                                                                                                                        |
| has `allOf`                                                                               | The type texts of its members, each in parentheses when it is a union, joined by an ampersand with one space on each side; `Json` when empty; a single member's type text unchanged when there is one. |
| has `type`, an array                                                                      | The union of the type texts of the schema with `type` replaced by each entry in turn, each computed without the unsupported marker below; `never` when empty.                                          |
| `type` is `"string"`, `"boolean"`, or `"null"`                                            | `string`, `boolean`, `null`.                                                                                                                                                                           |
| `type` is `"number"` or `"integer"`                                                       | `number`                                                                                                                                                                                               |
| `type` is `"array"`                                                                       | `<T>[]`, `<T>` being the type text of `items`, in parentheses when it is a union or an intersection; `Json[]` when `items` is absent.                                                                  |
| `type` is `"object"`, with `properties`                                                   | `{}` when `properties` is empty, else `{ <p>; <p> }`, one `<p>` per property in the schema's order: `<key>: <T>` when `required` names it, else `<key>?: <T>`.                                         |
| `type` is `"object"`, without `properties`                                                | `{ [key: string]: <T> }`, `<T>` being `never` when `additionalProperties` is `false`, `Json` when it is absent, else its type text.                                                                    |
| any other schema                                                                          | `Json`                                                                                                                                                                                                 |

- A literal is the value's JSON text when the value is `null`, a boolean, a number, or a string,
  and `Json` otherwise.
- A union is its member type texts joined by a vertical bar with one space on each side, a member
  that is an intersection in parentheses; a member text equal to an earlier one is dropped, and a
  union of one member is that member.
- A property `<key>` follows the member `<key>` rule above.
- A schema with `type` `"object"` and `properties` has a closed type: `additionalProperties` adds
  no index signature.
- When the schema whose type text a row gives has one of the keywords `not`, `if`,
  `prefixItems`, `patternProperties`, `propertyNames`, `dependentSchemas`, `contains`,
  `unevaluatedProperties`, or `unevaluatedItems`, or has both `properties` and an
  `additionalProperties` other than `false`, the type text is followed by
  ` /* unsupported: <keywords> */`, `<keywords>` being those keywords in the order of this
  sentence, `additionalProperties` last, joined by a comma and a space. The marker follows the
  whole type text of that schema: for a `type` array, the union, once; for a `$ref` of the first
  `$ref` row, the named schema's type text, markers of its own included. Every other keyword
  leaves the type text unchanged.

The tool declarations are a reference for whoever writes the script: the tool MUST NOT
type-check a script against them, and a script that misuses a tool function fails at run time
([calling a tool](#calling-tool)). `tools.Script` gets no member there: it is not a bound tool
([bound tools](#bound-tools)).

> Note (non-normative): the declarations can be narrower or wider than the schema where a marker
> says so; the host's validation of the arguments at call time ([calling a tool](#calling-tool)) is what holds.

### 8.3 Calling a tool {#calling-tool}

- `tools` is a frozen object: an own enumerable property for each bound tool, named and in the
  order of the tool declarations, holding its tool function, and then, last, `Script`, holding
  the function of [bound tools](#bound-tools). A tool function takes one argument, `args`, and
  returns a promise.
- A tool function settles by the first of these steps that applies, in foreground and
  background delivery alike:
  1. When `args` is not a plain object that is JSON-compatible ([result contract](#result-contract)), it rejects with an
     `Error` whose message is `tools.<name> args must be a JSON-compatible object` and whose `code` is
     `invalid-args`.
  2. It starts a nested call of the tool with `args`. When the nested call's `isError` is true,
     it rejects with an `Error` whose `name` is `ToolError` and whose message is the result's
     text, or `tool <name> failed` when that text is empty, and whose `code` is the result's
     `details.code` when that is a string, else its `details.failureCode` when that is a string
     (the failure code of [agent-tool.md, result contract](agent-tool.md#result-contract)), else
     `tool-error`. A rejection of a plugin UI call carries the MCP failure fields
     [plugin-ui.md, tool functions](plugin-ui.md#tool-functions) owns, and its `code` is that
     failure's `code` instead; its message MAY instead be the one that section defines for an MCP
     failure (the owning server's `MCP server "<server>" …` text, not the result's text). A nested
     call the host fails to run (its call rejects instead of replying) rejects with an `Error` whose
     message is the host's error message and whose `code` is `host-failed`.
  3. When the result has a structured source (below) and `JSON.stringify` of it throws or returns
     `undefined`, it rejects with an `Error` whose `name` is `ToolError`, whose message is
     `tool <name> returned structured content that is not JSON: <reason>`, and whose `code` is
     `structured-not-json`; `<reason>` is the thrown error's `message` (for a `BigInt`, a
     cycle, or a throwing `toJSON`), or `got <typeof>` when `JSON.stringify` returns
     `undefined`, `<typeof>` being `typeof` of the source.
  4. When the tool has an `outputSchema`, and the result has no own `structuredContent` other
     than `undefined`, or its structured value (below) does not validate against the
     `outputSchema`, or the `outputSchema` is one the validator cannot evaluate, it rejects with
     an `Error` whose message is
     `tool <name> returned structured content that does not match its output schema` and whose `code`
     is `output-schema-mismatch`.
  5. It resolves to a frozen object of the `ToolResult` shape ([tool declarations](#tool-declarations)).
- The result's text is the `text` of the text parts of `content`, joined by `\n`. The resolved
  object has:
  - `text`: the result's text;
  - `content`: one `ToolContent` per part of the result's `content`, in order. A part with
    `type` `"text"` and a string `text`, or with `type` `"image"` and strings `data` and
    `mimeType`, is reduced to those fields. Any other part becomes `{ type: "other", kind }`,
    `kind` being the part's `type` when that is a string, else the empty string;
  - `details`: `JSON.parse(JSON.stringify(details))`, and `undefined` when `details` is
    `undefined`, or `JSON.stringify` throws or returns `undefined`;
  - `structured`: the result's structured value, for every tool, with or without an
    `outputSchema`: `JSON.parse(JSON.stringify(<source>))`, that projection's ordinary
    conversions included (a `Date` becomes its string, a function or `undefined` member is
    dropped, `NaN` and infinities become `null`), and `null` when the result has no structured
    source. `structured` is never `undefined`.
  - The structured source is the result's own `structuredContent` property when that is neither
    `undefined` nor `null`, else its own `structured` property when that is neither `undefined`
    nor `null`; otherwise there is none. An inherited property is not read, and `structured` is
    not read when `structuredContent` is the source. A plugin UI call
    ([plugin-ui.md, tool functions](plugin-ui.md#tool-functions)) reads a direct or proxied
    tool's result by the same rule.
- A script can have several nested calls running at once; the tool starts each when its tool
  function is called, and the host orders them.
- A nested `Fleet` call of a run with a `plugin` source is made as the plugin, not as the session
  ([fleet-tool.md, plugin caller](fleet-tool.md#plugin-caller)).
- A nested call runs inside the run's deadline ([timeout and delivery](#timeout-delivery)). At settlement the tool MUST abort
  the signal it gave every nested call still running, MUST NOT wait for them, and MUST drop their
  outcomes.
- A nested call of a tool that has left the callable tools since they were read fails as the host
  reports it, by step 2.
- The host attaches a record of the nested calls to the `Script` call's result only for calls
  made before that result is returned; the nested calls of a background run, made after its
  call has returned, are in the tool log ([tool log](#tool-log)) and in no record of the host's.

### 8.4 Tool log {#tool-log}

The tool log of a run is a file in the session file format
([session-transcript.md, reading a session file](session-transcript.md#reading)) that records the run's
source and every nested call, so that `SessionSearch` reads it like the session file of an `Agent`
dispatch.

- Its path, `<toolLogPath>`, is `<dir>/script-<safeTaskId>.jsonl`, `<dir>` and `<safeTaskId>`
  being those of the output file ([timeout and delivery](#timeout-delivery)). It lies in the agent directory of the invoking
  session, so it is a member of that session's session tree
  ([session-transcript.md, session tree](session-transcript.md#session-tree)).
- The tool MUST create the tool log when the run starts its first nested call, before the call
  is started, creating `<dir>` when absent; a run that makes no nested call creates none. The
  log is deleted only with `<dir>`, by the retention sweep ([agent-tool.md, retention sweep](agent-tool.md#retention-sweep)).
- Each line is one JSON object followed by a line feed, written in this order:
  1. The session header: `type` `"session"`, `id` the task ID, `timestamp` the run's start as an
     [RFC 3339] date-time in UTC, and `cwd` the run's resolved `cwd`.
  2. One `message` entry whose `message` is `{ role: "user", content: <source> }`, `<source>`
     being the row's `code` ([task-registry.md, task row](task-registry.md#task-row)).
  3. Per nested call, when the tool starts it, one `message` entry whose `message` has `role`
     `"assistant"` and `content` `[{ type: "toolCall", id: <callId>, name: <name>, arguments:
     <args> }]`, `<name>` being the tool's name and `<args>` the arguments the script passed.
  4. Per nested call, when it settles, one `message` entry whose `message` has `role`
     `"toolResult"`, `toolCallId` `<callId>`, `toolName` `<name>`, the result's `content` and
     `details` as the host returned them, and `isError` the outcome's `isError`. A nested call
     still running when the run settles is logged as settled at that moment, with `content`
     `[{ type: "text", text: "aborted: the script run settled" }]` and `isError` `true`. A
     nested call the host fails to run, rejecting instead of resolving to an outcome, is logged
     with `content` `[{ type: "text", text: <message> }]`, `<message>` being the rejection's
     message, and `isError` `true`.
- `<callId>` is `call-<k>`, `<k>` counting the run's nested calls from `1` in the order they
  start. Entries of several nested calls interleave in the order of these events.
- Every entry other than the header carries `type`, an `id` unique in the file and usable
  ([session-transcript.md, reading a session file](session-transcript.md#reading)), a `parentId` equal to the `id` of
  the entry on the line before it (`null` for the first entry after the header), and a
  `timestamp` of the moment it is written, as an [RFC 3339] date-time in UTC.
- A nested call counts toward `toolCalls` and the `--- tool calls` block of [result contract](#result-contract) when it
  starts, whether or not the log could be written. When it starts, the tool MUST also add 1 to
  the task row's `toolCalls` ([task-registry.md, task row](task-registry.md#task-row)) through `amend`,
  so that the row's `toolCalls` is the number of nested calls the run has started.
- A failure to create or write the tool log MUST NOT fail the run or the call. The first such
  failure of a run appends the line `pi-dent: tool log write failed: <message>` to the run's
  `stderr`, `<message>` being the error's message, and the tool writes no further line to that
  log. When the failure was the creation, `details.toolLogPath` is absent, and the
  `--- tool calls` block of [result contract](#result-contract) still names `<toolLogPath>`.

## 9. Model-facing texts {#model-texts}

These texts tell the model when to pick `Script` over `Bash`.

The tool's `description` MUST contain, after its first sentence, the sentence
``Use it instead of `Bash` for `python -c`, `node -e`, `jq`, `awk` or `sed` one-liners and long pipelines: parsing or transforming data (JSON, CSV, XML, YAML, Markdown), loops over files, HTTP calls, and multi-step work over tool output, returning only the result; keep `Bash` for running existing programs (builds, tests, git, CLIs).``
followed by the sentence
``Example: instead of `python3 -c 'import json; print(len(json.load(open("data.json"))["items"]))'`, run `import { readFileSync } from "node:fs"; export default JSON.parse(readFileSync("data.json", "utf8")).items.length;`.``

The tool's `description` MUST also contain the sentence
``Inline `code` is an ES module whose top level also accepts `return`: deliver the result with `return <expr>`, `export default <expr>`, or a final top-level expression (not in a body with a top-level `await` or `return`).``
([module contract](#module-contract)), and the sentence `` `tools.Script` is not callable from a script; invoke the Script tool directly.`` ([bound tools](#bound-tools)).

The `promptSnippet` MUST be
`Run a JavaScript or TypeScript program in-process, instead of a python or node one-liner or a long shell pipeline`.

The `promptGuidelines` are the lines of this block, one guideline each, in order:

```text
Use `Script` instead of `Bash` for `python -c`, `node -e`, `jq`, `awk` or `sed` one-liners, long pipelines, parsing or transforming data (JSON, CSV, XML, YAML, Markdown), loops over files, and HTTP calls: `node:*` builtins and the bundled packages import with no install.
For multi-step work over tool output, let one `Script` call the tools through `tools.<Name>(args)` and return only the result, instead of making many separate tool calls.
Keep `Bash` for running existing programs (builds, tests, git, CLIs); run JavaScript or TypeScript with `Script`, never through `Bash`.
```

> Note (non-normative): the host shows `promptSnippet` and `promptGuidelines` only in its default
> system prompt; under a custom system prompt the `description` carries the guidance alone.

## 10. Normative references {#references}

- [RFC 3339]: Date and Time on the Internet: Timestamps, Section 5.6, for the `timestamp` of a
  tool log header and entry.

## 11. Specification gaps {#gaps}

- The rejection of a tool-call message naming a tool outside the bound tools, reachable only by a
  script posting the worker's internal messages itself, is unspecified.
- The size of a tool log is unbounded: results, image data included, are written as the host
  returned them.
- Whether the host can open a tool log as a session of its own, beyond what `SessionSearch` reads
  ([session-transcript.md](session-transcript.md)), is unspecified.
- The dialect of JSON Schema the host's tools use, and so the meaning of a keyword whose meaning
  differs between dialects, is unspecified; [tool declarations](#tool-declarations) reads the keywords it names and no other.
- Which tools the host makes callable, how it validates arguments, which hooks and permission
  checks it applies to a nested call, its error texts, and how it orders concurrent nested calls
  are the host's.
- What the host records of a nested call, in the transcript and in its events, is the host's.
- The number of nested calls one run can make has no specified bound.
- The texts of pre-start rejections beyond what [validation](#validation) requires, and the `details` of a
  pre-start rejection, are unspecified.
- A body whose top level uses the identifier `arguments` can have the completion value
  `undefined` ([module contract](#module-contract)); which such bodies do is unspecified.
- The text of a parse error before its location, and its column numbering, are the parser's
  ([module contract](#module-contract)); only the `(<file>:<line>:<column>)` form is specified.
- The grace periods of [timeout and delivery](#timeout-delivery) use host timers; delays in servicing those timers, and in
  starting worker termination after draining, have no specified upper bound.
- Windows: the termination of a script's spawned process tree ([timeout and delivery](#timeout-delivery)) is unverified;
  `SIGTERM` and `SIGKILL` have no Windows form, so whether the tree is terminated, and within the
  bounds stated there, is unspecified.
- Whether a child of the tree is reaped ([timeout and delivery](#timeout-delivery)) when the script blocks its thread in a system
  call that the worker's termination cannot interrupt — a read from a pipe with no writer, say — is
  unspecified.
- A child of the tree that exits more than 100 ms after the `SIGKILL` of [timeout and delivery](#timeout-delivery) — one stuck in
  uninterruptible I/O, say — dies after the worker's drain has ended, so whether it leaves the
  host's process table before the worker is terminated is unspecified.
- An `input` object that is not JSON-compatible is unspecified: neither the schema nor the tool
  checks it, so whether such a call fails, and how, is the worker's structured clone's.
- Whether the host, when it validates against the schema of [parameter schema](#parameter-schema), first coerces an argument
  to the type the schema names, and so whether a convertible value of the wrong type is admitted
  rather than rejected as a schema rejection, is the host's.
- A returned value of the last row of [result contract](#result-contract)'s rendering table renders as Node.js `util.inspect`
  with default options; that output varies between Node.js versions, so the exact text for a given
  value is unspecified.
- A script that catches the error `process.exit` throws ([execution model](#execution-model)) keeps running until the worker
  is terminated, after the run has settled; what it does in that time, and how far it gets, is
  unspecified.
