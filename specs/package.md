# Package specification

This document specifies the pi-dent package: the manifest that declares which extensions the host
loads, and the bundled extensions installed with pi-dent. Each bundled extension is owned by its
own package; only its membership and entry path are specified here.

## 1. Package manifest {#package-manifest}

The package name is `pi-dent-agent`. The `pi` key of `package.json` holds the package manifest, whose
`extensions` array is the entry list of [entry list](#entry-list).

- The manifest MUST declare exactly the entries of [entry list](#entry-list), in listed order.
- Every entry MUST be a relative path from the package root resolving to an installed dependency
  file, except `./index.ts`.
- A bundled extension is an entry of [entry list](#entry-list) other than order 1. Each bundled extension MUST
  be listed in `dependencies` under the package name in its entry path, with an exact version.
- The published package MUST list every bundled extension in `bundleDependencies`, each at an
  exact version, so that its entry path resolves under the package's own `node_modules` after an
  npm install.
- `dependencies` MUST NOT contain `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`,
  `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, or `typebox`. Each MUST be a
  `peerDependencies` entry with value `*`.
- The bundled packages of [script-tool.md, execution model](script-tool.md#execution-model), and
  `jiti`, MUST be dependencies, never devDependencies.

> Note (non-normative): the host installs the package with its development dependencies omitted.

## 2. Entry list {#entry-list}

| Order | Extension          | Entry                                            |
| ----- | ------------------ | ------------------------------------------------ |
| 1     | pi-dent            | `./index.ts`                                     |
| 2     | pi-dent-purse      | `./node_modules/pi-dent-purse/index.ts`          |
| 3     | pi-dent-terms      | `./node_modules/pi-dent-terms/index.ts`          |
| 4     | pi-dent-web-fetch  | `./node_modules/pi-dent-web-fetch/index.ts`      |
| 5     | pi-dent-web-search | `./node_modules/pi-dent-web-search/index.ts`     |
| 6     | pi-anthropic-oauth | `./node_modules/pi-anthropic-oauth/src/index.ts` |

## 3. Installation {#installation}

- One installation of the package, and one entry for it in the host's package list, loads every
  entry of [entry list](#entry-list) and no further extension of its own.
- The host loads each entry as a separate extension, with its own factory call and tools.
- Installed under a `node_modules` directory, where Node refuses to strip TypeScript types, every
  worker thread the package or its library dependencies start MUST still load its TypeScript
  modules.
- Every worker thread the package or its library dependencies start MUST start from a JavaScript
  module with an explicit `execArgv`: the one of
  [worker command-line options](#worker-execargv), `[]` by default. Omitting the option inherits
  host flags such as `--input-type=module`, which Node rejects for a file entry. With the default,
  the worker needs no loader flags, even when Electron runs the package from an asar archive.
- A worker that transforms TypeScript MUST keep its on-disk transform cache in the session's own
  directory, and keep none when there is no session directory: a cache in a temporary folder
  other users can write would run whatever they place there.
- A job worker of the extension task API is such a worker
  ([extension-task-api.md, job worker](extension-task-api.md#worker)).

### 3.1 Worker command-line options {#worker-execargv}

The environment variable `PI_DENT_WORKER_EXECARGV` sets the Node command-line options, the
`execArgv`, of every worker thread the package starts.

- pi-dent MUST read the variable from its process environment each time it starts a worker
  thread.
- Unset, empty, or only whitespace (what JavaScript's `String.prototype.trim` removes): the
  worker's `execArgv` MUST be `[]`.
- Any other value MUST parse as JSON to an array whose every element is a string. pi-dent MUST
  pass that array as the worker's `execArgv` verbatim: in order, with no option added, removed,
  changed or checked.
- A value that is not JSON, or is JSON other than an array of strings (an object, a string, an
  array with a non-string element), MUST fail that worker's start before any worker exists, with
  an `Error` whose `code` is `worker-execargv-invalid` and whose `message` is
  `PI_DENT_WORKER_EXECARGV must be a JSON array of strings: <detail>`, `<detail>` naming the
  defect. pi-dent MUST NOT fall back to `[]`. The start reports that error the way it reports
  any other failure to start that worker: a `Script` run settles with `exitReason: "threw"`
  ([script-tool.md, execution model](script-tool.md#execution-model)), a plugin UI `run` replies
  with the code `start-failed` ([plugin-ui.md, UI feed](plugin-ui.md#ui-feed)), a job settles with the
  code `start-failed` ([extension-task-api.md, settlement](extension-task-api.md#settlement)),
  the worker check fails ([extension-task-api.md, job worker](extension-task-api.md#worker)),
  and a `SessionSearch` `find` call ends as `SessionSearch failed: <message>`
  ([search-tool.md, abort and responsiveness](search-tool.md#abort)).
- pi-dent derives no option from its own process. That the worker resolves the package's modules
  under the given options (for example a package loaded from a mounted archive by
  `--experimental-vfs --vfs-load=<archive>`) is the responsibility of whoever sets the variable.

## 4. Bundled extensions {#bundled-extensions}

- A bundled extension MUST be loaded from its own entry of [entry list](#entry-list), never imported by another
  entry.
- The bundled extension set MUST be exactly the entries of [entry list](#entry-list) other than order 1.
- A bundled extension MUST NOT register a tool name or command name registered by another entry
  of [entry list](#entry-list).
- A library imported by an entry, such as `pi-dent-markdown`, MUST be a `dependencies` entry and
  MUST NOT have a row in [entry list](#entry-list) or a `pi.extensions` entry.

## 5. Local links {#local-links}

A local link is a symbolic link `node_modules/<name>` under the package root that points at a
development checkout of the package `<name>`, in place of its installed version. Local links are
declared in the file `.local-links` in the package root. The repository MUST ignore `.local-links`
in git, and nothing in this section writes a file outside `node_modules/`.

### 5.1 File format {#file-format}

`.local-links` is UTF-8 text read line by line; a line ends at LF or CRLF. Each line is trimmed of
leading and trailing whitespace. An empty line and a line starting with `#` declare nothing. Every
other line declares one local link as `<name>=<path>`, split at its first `=`, both sides trimmed.

The file is invalid when it cannot be read or a line fails a check below. Lines are checked in file
order, each against the checks in listed order; the first failure gives the file's error message,
where `<n>` is the 1-based line number.

| Check                                                                                      | Error message                                                                      |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| The file exists and cannot be read                                                         | `.local-links: <the host's error message>`                                         |
| The line has no `=`, `<path>` is empty, or `<name>` is not an npm package name (see below) | `.local-links line <n>: expected <package name>=<absolute path>`                   |
| An earlier line declares the same `<name>`                                                 | `.local-links line <n>: duplicate package <name>`                                  |
| `<path>` is not an absolute path                                                           | `.local-links line <n>: path is not absolute: <path>`                              |
| `<path>` is not a directory holding a `package.json` whose `name` is the string `<name>`   | `.local-links line <n>: <path> is not a directory whose package.json names <name>` |

An npm package name here matches `^(@[a-z0-9~-][a-z0-9._~-]*/)?[a-z0-9~-][a-z0-9._~-]*$`.

A local link is in place when `node_modules/<name>` and `<path>` resolve, symbolic links followed,
to the same existing directory.

### 5.2 Link script {#link-script}

`node scripts/link-local.ts`, run from any directory, acts on the package root that holds it. The
`prepare` script of `package.json` MUST be exactly that command.

- No `.local-links`: it MUST print nothing, change nothing, and exit with status 0.
- Invalid file: it MUST write `link-local: <error message>` and a newline to standard error, exit
  with status 1, and create or remove nothing, whichever line is at fault.
- Otherwise, for each declared link in file order: when the link is in place it MUST print
  `already linked <name> -> <path>` to standard output and leave it unchanged; when not, it MUST
  remove whatever is at `node_modules/<name>` (a symbolic link itself, never its target), create
  missing parent directories, create there a symbolic link to `<path>` as written, and print
  `linked <name> -> <path>`. Each line ends with a newline. It exits with status 0.
- A filesystem operation that fails MUST end the script with a non-zero status and the host's
  error on standard error; links made before it stay.

### 5.3 Load-time check {#load-time-check}

Each time the host calls the factory of `./index.ts`, pi-dent checks the `.local-links` of its own
package root. A missing `.local-links`, or a file that declares no link, MUST report nothing. A
file that is invalid, and each declared link that is not in place, MUST produce one diagnostic
([config-file.md, diagnostics](config-file.md#diagnostics)):

| Case                            | Message                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Invalid file                    | `local links: <error message>; correct .local-links, then run node scripts/link-local.ts`                           |
| A declared link is not in place | `local link <name> is not in place: node_modules/<name> does not resolve to <path>; run node scripts/link-local.ts` |

When the file declares at least one link and every declared link is in place, pi-dent MUST instead
show one `info` notification `pi-dent: local links in use: <names>`, at once while a session of
the instance is open and otherwise at that instance's next `session_start`. The not-in-place
diagnostic is raised once per such link, in file order, and the info notification is then omitted.
`<names>` is the declared names in file order, joined by `, `. The check MUST NOT create or change
a link.

> Note (non-normative): a package manager command can reset a link to the installed version
> without running `prepare`, so the load-time check is what tells the user.

## 6. Session shutdown {#session-shutdown}

At the `session_shutdown` event, pi-dent MUST run the steps of this table in table order, each
only when its condition holds, awaiting a step that returns a promise before the next starts:

| Step                                    | Runs when                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ending the session's schedules`        | the session has an ID                                                                       |
| `aborting the session recap`            | always                                                                                      |
| `disposing plugin MCP servers`          | always                                                                                      |
| `ending open questions`                 | the session has an ID                                                                       |
| `stopping model guidance`               | always                                                                                      |
| `stopping the fleet feed`               | always                                                                                      |
| `stopping the task feed`                | always                                                                                      |
| `stopping the task detail feed`         | always                                                                                      |
| `closing the task browser`              | always                                                                                      |
| `stopping the task tree widget`         | always                                                                                      |
| `restoring the built-in footer`         | pi-dent's footer replaced the built-in one ([footer.md, activation](footer.md#activation))  |
| `ending owned tasks`                    | always                                                                                      |
| `cancelling owned task runs`            | always                                                                                      |
| `writing the task ledger session row`   | always                                                                                      |
| `closing the task ledger`               | always                                                                                      |
| `cancelling plugin UI calls`            | always                                                                                      |
| `disposing the plugin UI tool proxy`    | always                                                                                      |
| `stopping SessionSearch`                | always                                                                                      |
| `closing the session's agent directory` | the session has an ID                                                                       |
| `releasing the fleet endpoint`          | the session has an ID and the event's reason is `reload`                                    |
| `unregistering the fleet endpoint`      | the session has an ID and the event's reason is not `reload`                                |
| `closing the fleet`                     | the event's reason is `reload` or `quit`, and no other session of the boot window is active |

> Note (non-normative): the schedules end before any step that is awaited, so none fires into a
> session that is closing.

What each step does is owned by the spec of its subject. A step fails when it throws or its
promise rejects. pi-dent MUST then report the failure through the host's `notify` with level
`warning`, as `pi-dent: session shutdown: <step> failed: <error>`, `<step>` the step's name from
the table and `<error>` the thrown value's `message` when it is an `Error`, else the value as a
string, and MUST go on to the next step. A failed step reports once; a step that does not fail
reports nothing. The handler MUST NOT throw or reject for a failed step.

## 7. Specification gaps {#gaps}

The behavior of `pi update --extensions` on the package's dependencies is not specified, and
neither is the effect of a bundled extension failing to load on the remaining entries.

The Electron and asar half of the [installation](#installation) rule on starting worker threads
can be checked only end-to-end, in the host app: this repository's tests run in plain Node,
which accepts `execArgv` hooks.

The `<detail>` text of the [worker command-line options](#worker-execargv) error is not specified.
