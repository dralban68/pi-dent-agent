# Plugin state specification

This document specifies the durable key-value state store for plugins: its on-disk layout and
format, its Node module API for external callers such as a host application's own bridge, and the `dent.state` binding
exposed to plugin scripts. Plugin namespaces are owned by [plugin.md, identity and namespace](plugin.md#identity-namespace);
script execution by [script-tool.md](script-tool.md).

## 1. Scopes, paths, and layout {#layout}

A plugin state store belongs to one plugin namespace — valid per [plugin.md, plugin manifest](plugin.md#plugin-manifest),
and additionally neither `.` nor `..` and containing no `\` or U+0000 — and one scope: `workspace`
or `user`.

| Scope       | Store directory                                 | Store file                                                 | Data directory                                       |
| ----------- | ----------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| `workspace` | `<workspaceRoot>/.pi/pi-dent/state/<namespace>` | `<workspaceRoot>/.pi/pi-dent/state/<namespace>/state.json` | `<workspaceRoot>/.pi/pi-dent/state/<namespace>/data` |
| `user`      | `<userStateRoot>/state/<namespace>`             | `<userStateRoot>/state/<namespace>/state.json`             | `<userStateRoot>/state/<namespace>/data`             |

- `<workspaceRoot>` MUST be an absolute path.
- `<userStateRoot>` is the `userStateRoot` option when provided and non-empty, else
  `PI_DENT_STATE_DIR` when set and non-empty, else `~/.pi/pi-dent`; a relative value resolves
  against the calling process's working directory.
- When creating `<workspaceRoot>/.pi/pi-dent/state` (for a write or data directory creation),
  if `<workspaceRoot>/.pi/pi-dent/state/.gitignore` does not exist, the implementation MUST write
  `*\n` to it. An existing `.gitignore` MUST NOT be overwritten.
- Reads (`get`, `readPluginStateEntry`, `keys`) and `delete` on a missing store file or missing
  `.pi/` directory MUST NOT create any directory or file.
- Writes (`set`) and data directory access (`dir` / `ensurePluginStateDataDir`) MUST create
  missing parent directories lazily and MUST reject or throw the operating system error when the
  target cannot be created (for example on a read-only workspace).

## 2. File format and atomicity {#file-format}

- `state.json` is plain UTF-8 JSON (not intended for secrets) with the shape:
  `{"version":1,"entries":{"<key>":<JSON-compatible value>}}`.
- A missing `state.json` (`ENOENT`) counts as empty (`entries: {}`).
- A `state.json` that cannot be read, fails to parse as JSON, is not a plain object with
  `version === 1` and plain-object `entries`, or contains a non-JSON-compatible value MUST NOT be silently
  reset or overwritten; every read, list, write, or delete MUST reject with a `PluginStateError`
  identifying the store by `<scope>/<namespace>` and cause ([module API (`lib/plugin-state.ts`) and error texts](#module-api)), never an absolute path.
- Per-key writes (`set` and `delete`) MUST serialize across processes using an exclusive lockfile
  `state.lock` in the store directory (with asynchronous retry up to 5,000 ms and stale-lock
  recovery after 30,000 ms), re-read `state.json` under the lock, apply the single-key change,
  write a unique sibling temporary file, and atomically rename it onto `state.json`. All file I/O
  of the async store functions and watcher reads MUST be asynchronous so the host event loop is
  not blocked. Two concurrent writers updating different keys MUST NOT lose each other's write;
  two concurrent writers updating the same key MUST leave one whole value.

## 3. Limits and validation {#limits}

- **Key**: a non-empty string of 1 to 256 UTF-16 code units containing no U+0000 (`\0`).
- **Value**: a JSON-compatible value ([script-tool.md, result contract](script-tool.md#result-contract)) whose
  `JSON.stringify` text is at most 262,144 bytes in UTF-8. `undefined` is not a JSON-compatible
  value and MUST be rejected on `set`.
- **Scope total**: the serialized `state.json` text MUST be at most 5,242,880 bytes (5 MiB) in
  UTF-8.

## 4. Watching and change notifications {#watching}

- `watchPluginState(target, listener, onError?)` watches a plugin state store across processes,
  including before `<workspaceRoot>/.pi` exists.
- An invalid `target` MUST throw `PluginStateError` synchronously, and a non-function `listener`
  MUST throw a `TypeError` with the message `onChange listener must be a function` and the code
  `invalid-listener` synchronously, creating no watcher and invoking `onError` for neither.
- Keys already present in the store when `watchPluginState` starts MUST NOT be reported: the
  watcher snapshots the initial state asynchronously (resolving `watcher.ready` once the initial
  snapshot has been taken) and reports only subsequent changes. In-process writes wait for active
  watchers in the same module instance to finish their initial snapshot before writing, so an
  immediate write after `watchPluginState` is never absorbed into the initial snapshot. If the
  store is corrupt or unreadable at watch start, the initial read MUST report the `PluginStateError`
  to `onError(error)` and keep an empty snapshot so a later repair reports the entries.
- The watcher MUST report actual value changes made by its own process and by other processes.
  Own-process writes notify active watchers in the same module instance without duplicating on
  the subsequent file system event; de-duplication is per watcher via its own snapshot, so writes
  from another module instance, thread, or process always reach every watcher. Writing a value
  whose JSON text equals the stored value MUST NOT emit a change.
- Each change invokes `listener(key, value)`, where `value` is `undefined` for a deletion and the
  stored JSON-compatible value for an addition or update.
- Changes observed in one diff MUST be delivered in lexicographic order of `key`.
  An exception thrown by a listener MUST NOT stop later listeners or crash the watcher. When
  `onError` is provided, the watcher MUST invoke `onError(error)` with it: an `Error` as is, any
  other thrown value as `new Error(<its message>)`. Without `onError` it is unreported. When
  `onError` itself throws, the watcher MUST write `pi-dent: failed to report a plugin state watch error: <message>`
  to the process standard error, `<message>` the error's message, and run on. A watch refresh that
  rejects for any other reason is reported the same way.
- When `state.json` is corrupt or unreadable during a watch read, the watcher MUST keep its previous
  snapshot without resetting it, and MUST invoke `onError(error)` if provided once for the first failed
  read of a run of failed reads (the initial read included). It MUST NOT invoke `onError` for a later
  failed read until a watch read succeeds, after which a new run of failures is reported again.

## 5. Module API (`lib/plugin-state.ts`) and error texts {#module-api}

`lib/plugin-state.ts` MUST export:

- Constants: `PLUGIN_STATE_VERSION` (`1`), `PLUGIN_STATE_KEY_MAX_LENGTH` (`256`),
  `PLUGIN_STATE_VALUE_CAP_BYTES` (`262144`), `PLUGIN_STATE_SCOPE_CAP_BYTES` (`5242880`).
- Class: `PluginStateError extends Error` with `readonly code: PluginStateErrorCode`.
- Functions:
  - `pluginStatePaths(target)`
  - `ensurePluginStateDataDir(target)`
  - `readPluginStateEntry(target, key)` -> `Promise<{ found: true; value: unknown } | { found: false }>`
  - `getPluginState(target, key, defaultValue?)` (returns `defaultValue` by identity when absent)
  - `setPluginState(target, key, value)`
  - `deletePluginState(target, key)`
  - `listPluginStateKeys(target)`
  - `watchPluginState(target, listener, onError?)`

Validation, cap, store, and lock errors MUST throw or reject with `PluginStateError` carrying
these exact `code` and `message` values (`<store>` is `<scope>/<namespace>`):

| Condition                         | `code`                   | Error message                                           |
| --------------------------------- | ------------------------ | ------------------------------------------------------- |
| Invalid namespace                 | `invalid-namespace`      | `Invalid plugin namespace: <JSON.stringify(namespace)>` |
| Invalid scope                     | `invalid-scope`          | `Invalid plugin state scope: <JSON.stringify(scope)>`   |
| Missing/relative workspace        | `invalid-workspace-root` | `Workspace root must be an absolute path`               |
| Key not a non-empty string        | `invalid-key`            | `State key must be a non-empty string`                  |
| Key length > 256                  | `invalid-key`            | `State key exceeds 256 characters`                      |
| Key contains `\0`                 | `invalid-key`            | `State key must not contain null characters`            |
| Value not a JSON-compatible value | `invalid-value`          | `State value must be a JSON-compatible value`           |
| Value size > 262,144 bytes        | `value-too-large`        | `State value exceeds 262144 bytes`                      |
| Store size > 5,242,880 bytes      | `store-too-large`        | `State store exceeds 5242880 bytes`                     |
| Unreadable store file             | `store-unreadable`       | `Plugin state store unreadable (<store>): <cause>`      |
| Corrupt store file                | `store-corrupt`          | `Plugin state store is corrupt (<store>): <reason>`     |
| Lock timeout                      | `lock-timeout`           | `Timed out waiting for plugin state lock (<store>)`     |

Operating system failures during write or directory creation (such as `EACCES` or `EROFS`) reject
or throw the host operating system `Error` with its native `code` rather than `PluginStateError`.

## 6. The `dent.state` binding {#dent-state}

- In every execution of a plugin script — both `Script` tool calls with `plugin` and `path`
  ([script-tool.md, validation](script-tool.md#validation)) and plugin UI calls
  ([plugin-ui.md, `run`](plugin-ui.md#run)) — `dent.state` MUST be a frozen object for the
  plugin's `workspace` scope (using the working directory of the session the call belongs to as
  `workspaceRoot` — the invoking session's for a `Script` call, that of the session that received
  the `/dent-ui run` for a plugin UI call — ignoring any `Script` `cwd` parameter or
  `process.chdir`) with a frozen `dent.state.user` property for the plugin's `user` scope.
- Outside a plugin script (inline `Script` calls with `code`), `dent.state` MUST be `undefined`.
- Both `dent.state` and `dent.state.user` MUST expose:
  - `get(key, defaultValue?)` -> `Promise<unknown>`
  - `set(key, value)` -> `Promise<void>`
  - `delete(key)` -> `Promise<void>`
  - `keys()` -> `Promise<string[]>` (lexicographic order)
  - `onChange(listener)` -> `() => void` (synchronous; throws a `TypeError` with the message `onChange listener must be a function` and the code `invalid-listener` when `listener` is not a function; takes no error callback; its watch failures are reported as the bullet after this list states)
  - `dir` (getter returning the absolute path of the scope's `data` directory, creating it lazily
    on first access).
- Active `onChange` watchers in a script MUST be closed automatically when the script settles and
  MUST NOT keep a finished script's worker alive.
- Each listener exception of an `onChange` watcher, and each run of failed watch reads reported as
  [watching](#watching) states, MUST be reported while the script is running, `<message>` being the
  error's message. A `Script` tool call writes the `stderr` line
  `pi-dent: state.onChange failed: <message>\n` through the channel
  [script-tool.md, execution model](script-tool.md#execution-model) gives script output; a plugin UI
  call reports the one `warning` diagnostic [plugin-ui.md, `run`](plugin-ui.md#run) states instead,
  its `stderr` carrying no such line.
- A failure after the script settles or calls `process.exit` is not reported.
- When a plugin UI call's run override ([plugin-ui.md, extension event seam](plugin-ui.md#extension-event-seam)) supplies a
  `stateDir`, `dent.state` MUST use `<stateDir>/workspace` as `workspaceRoot` and
  `dent.state.user` MUST use `<stateDir>/user` as `userStateRoot`, in the place of the session's
  working directory and of the user's state root.

## 7. Specification gaps {#gaps}

- The codes of this spec are upper case, not the lowercase kebab-case of [specs/AGENTS.md](AGENTS.md), and the `onChange` listener check carries none yet.
- Rapid cross-process writes faster than file-system watch delivery may coalesce intermediate
  values into the latest state on disk.
- No encryption or secret storage is provided; `state.json` is plain JSON on disk.
- `dent.state.onChange` provides no error callback for corrupt or unreadable store files met
  during watching; callers needing watch errors use `watchPluginState` ([module API (`lib/plugin-state.ts`) and error texts](#module-api)) or surface
  corruption on `get`/`set`/`delete`/`keys`.
