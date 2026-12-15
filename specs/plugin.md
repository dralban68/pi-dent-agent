# Plugin specification

This document specifies the plugin resource: the plugin layout, plugin manifest, identity, discovery,
the plugin catalog, and the plugin inventory that another program reads. The resource reader tool is owned by [plugin-tool.md](plugin-tool.md);
the script execution tool is owned by [script-tool.md](script-tool.md).

## 1. Plugin layout {#plugin-layout}

A plugin is a directory containing a root `plugin.json` plugin manifest plus optional resource folders.
The plugin root is the plugin directory, the resolved `path` of its `plugins` entry.

| Path                                   | Contract                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `plugin.json`                          | Required. JSON object; the plugin manifest of [plugin manifest](#plugin-manifest).                  |
| `context.md`                           | Optional. Plugin context per [plugin context](#plugin-context); not a resource.                     |
| `README.md`                            | Optional. Plugin README per [plugin README](#plugin-readme); not a resource.                        |
| `commands/*.md`                        | Optional. Markdown resources, one file per resource, flat (no subdirectory traversal).              |
| `agents/*.md`                          | Optional. Markdown resources, one file per resource, flat (no subdirectory traversal).              |
| `skills/<name>/SKILL.md`               | Optional. Skill layout per [skill.md, skill files](skill.md#skill-files).                           |
| `skills/<name>/references/**/*.md`     | Optional. Skill references per [skill.md, skill files](skill.md#skill-files).                       |
| `scripts/**/*.{js,ts,mjs,mts,cjs,cts}` | Optional. JavaScript or TypeScript sources at any depth under `scripts/` (never part of a catalog). |

The resource folders are `commands/`, `agents/`, and `skills/`. `scripts/` holds plugin scripts,
which are not plugin resources.

- Every other entry MUST be ignored; discovery MUST NOT move, rename, or delete anything in a
  plugin directory. A `README.md` outside the root is not a plugin README; it is a resource only
  where a row above matches it.
- `context.md` is not a plugin resource: it enters no catalog, and no tool, `Plugin` included,
  serves it. Only [plugin context](#plugin-context) reads it.

## 2. Plugin manifest {#plugin-manifest}

| Field          | Contract                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`         | Required, string. The plugin's namespace: non-empty, no whitespace, `:`, or `/`.                                                                                         |
| `description`  | Optional, string; a non-string value is ignored.                                                                                                                         |
| `version`      | Optional, string; a non-string value is ignored.                                                                                                                         |
| `author`       | Optional, string or `{ "name"?: string, "email"?: string }`; other values are ignored.                                                                                   |
| `displayName`  | Optional, string: the human label, 1 to 60 code points after trimming, no control character or line terminator.                                                          |
| `icon`         | Optional, string: a text glyph, 1 to 16 code points, no white space or control character.                                                                                |
| `mcpServers`   | Optional, JSON object mapping a server name to an HTTPS MCP server declaration.                                                                                          |
| `dependencies` | Optional, JSON object: what the plugin needs beyond the plugin's own files and the host ([plugin dependencies](#plugin-dependencies)).                                   |
| `permissions`  | Optional, any JSON-compatible value: owned by the plugin's UI host, which reads and validates it. pi-dent-agent admits the key without diagnostic and ignores its value. |

- `plugin.json` is parsed as JSON ([RFC 8259]); a comment is a parse failure.
- A plugin manifest that fails to parse, or lacks a valid `name`, MUST cause the plugin to
  be skipped with one diagnostic naming the directory.
- A `displayName` or `icon` that is not valid MUST be ignored as if absent, with one
  diagnostic naming the plugin manifest and the key (`invalid displayName ignored` or `invalid icon ignored`); the plugin still loads. The namespace stays the plugin's identity.
- Unknown plugin manifest keys follow the unknown-key rule
  ([config-file.md, format](config-file.md#format)).
- An unknown key inside an `author` object follows the unknown-key rule
  ([config-file.md, format](config-file.md#format)) as well; its diagnostic names the plugin manifest.
- `mcpServers`, when present and not a plain JSON object, MUST be ignored with one
  diagnostic naming the plugin manifest. When it is a plain JSON object, its entries are checked
  in lexicographic order of their key `<name>`:
  - `<name>` MUST be non-empty with no whitespace, `:`, or `/`, and its value MUST be a plain
    JSON object; otherwise the entry MUST be skipped with one diagnostic naming the
    plugin manifest and `<name>`.
  - Unknown keys inside a server entry follow the unknown-key rule
    ([config-file.md, format](config-file.md#format)); their diagnostic names the plugin manifest.
  - `url` (required string) MUST contain no whitespace and MUST parse as an `https:` URL with a
    non-empty host (`http:`, `file:`, local commands, and sockets are forbidden); otherwise the
    entry MUST be skipped with one diagnostic.
  - `headers` (optional object), when present, MUST be a plain JSON object mapping non-empty
    header names to string values; any value starting with `!` (no local command execution) or
    containing `$` (the host expands `$NAME` and `${NAME}` in header values from the
    environment, so a manifest must not read it) MUST be rejected; otherwise the entry MUST be
    skipped with one diagnostic.
  - `auth` (optional string), when present, MUST be `"oauth"`; any other value MUST cause the
    entry to be skipped with one diagnostic.
  - `oauth` (optional object), when present, is valid only when `auth` is `"oauth"` and MUST be a
    plain JSON object with `clientId` (required non-blank string), optional `scope` (non-blank
    string), and optional `callbackUrl` (string parsing as an `https:` URL or an `http:`
    `localhost`/`127.0.0.1`/`[::1]` URL with no whitespace, credentials, or fragment); unknown
    keys inside `oauth` follow the unknown-key rule ([config-file.md, format](config-file.md#format))
    naming the plugin manifest; any other value or missing `auth: "oauth"` MUST cause the entry
    to be skipped with one diagnostic.
  - `description` (optional string): a non-string value is ignored.
- A plugin manifest declares no other capabilities: a plugin contributes only the [plugin layout](#plugin-layout)
  resources and [plugin MCP servers](#mcp-servers) MCP servers. Its `dependencies` declares
  needs, not capabilities ([plugin dependencies](#plugin-dependencies)).

### 2.1 Plugin dependencies {#plugin-dependencies}

The plugin dependencies are what a plugin needs beyond the plugin's own files and the host: npm
packages at exact versions, the programs its scripts start, and other plugins. The manifest key
`dependencies` declares them, and nothing else does: no `package.json` or lockfile of the plugin
is read for them, and a plugin with a UI uses the same declaration as one without.

The declaration is data, not a resolution step: pi-dent-agent MUST NOT act on it beyond reading
it and reporting it ([shape](#shape)). It MUST NOT install, download, enable, or upgrade a
declared package or plugin, look up a declared program, or start an app for a declaration; it MUST
NOT check whether a declared plugin is admitted, recurse through declarations, diagnose a cycle
between namespaces, or change admission or registration order because of one. A declaration gives
neither capabilities nor permission.

- `dependencies`, when present, is valid when it is a plain JSON object whose `packages`,
  `programs` and `plugins`, each optional, are valid as below.
- `packages` is a plain JSON object of at most 200 entries mapping a package name to an exact
  version.
  - A package name is a string of at most 214 characters matching
    `^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*/)?[A-Za-z0-9][A-Za-z0-9._~-]*$` whose part after its `/`,
    or the whole string when it has none, is not `node_modules` compared without regard to ASCII
    case.
  - An exact version is a string of at most 256 characters that is a version of [SemVer] with no
    build metadata: it matches the [SemVer] grammar's `<valid semver>` and contains no `+`. A
    range (`^1.2.3`, `1.x`, `*`), a tag (`latest`) and a URL are not exact versions.
- `programs` is an array of at most 50 entries listing the programs the plugin's scripts start, each found on the `PATH` by its file name; a program is declared by name, never by a path.
  An entry is a plain JSON object:

  | Key       | Contract                                                                                                                                                |
  | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `name`    | Required, string matching `^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`: the file name the script starts.                                                        |
  | `purpose` | Optional, string of 1 to 200 characters (UTF-16 code units) after trimming white space at both ends: what the plugin uses the program for.              |
  | `url`     | Optional, string of at most 2048 characters that contains no white space and parses as an `https:` URL with a non-empty host: where to get the program. |

  An entry is valid when it is such an object with every present key valid. No two entries have
  the same `name`. An empty `programs` is valid and is not an absent one: it states that the
  scripts start no program beyond the plugin's own files and what the host provides.

- `plugins` is a plain JSON object of at most 200 entries mapping a plugin namespace to the
  version the plugin requires: the string `"*"`, which declares no version constraint, or an exact
  version as `packages` defines it. A range, tag, path, or URL is not accepted.
  - A namespace is a plugin namespace as the manifest `name` defines it: non-empty, with no
    whitespace, `:`, or `/` ([plugin manifest](#plugin-manifest)). A key MUST NOT equal the
    declaring plugin's `name`. Every comparison uses the parsed strings, without normalization or
    case folding.
  - An empty `plugins` is valid and declares no plugin.

- Character counts in this section are in UTF-16 code units. The key order of an object is its
  parsed object's own-key order: keys that are array indices (`0` to `4294967294` in canonical
  decimal form) in ascending numeric order, then the other keys in order of first appearance in the manifest; a repeated key keeps its first
  position and takes its last value.
- An unknown key inside `dependencies`, or inside a `programs` entry, follows the unknown-key rule
  ([config-file.md, format](config-file.md#format)); its diagnostic names the plugin manifest,
  and the object is `dependencies` or `dependencies.programs[<n>]`, `<n>` counting from 1. Such a
  key does not make the declaration invalid. The unknown keys of one object are listed in its key
  order. A key of `plugins` is a namespace, so it is never an unknown key.
- A `dependencies` that is not valid MUST be ignored whole, as if absent, with one diagnostic
  `plugins: <manifest>: invalid dependencies ignored: <reason>`, `<manifest>` the plugin
  manifest's absolute path; the plugin still loads. The checks run in the order below, `packages`
  entries in key order, `programs` entries in array order and `plugins` entries in key order, and
  `<reason>` is the text of the first that fails:

  | Check fails                                            | `<reason>`                                                                                                           |
  | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
  | `dependencies` is not a plain object                   | `not an object`                                                                                                      |
  | `packages` is present and not a plain object           | `packages is not an object`                                                                                          |
  | `packages` has more than 200 entries                   | `packages has more than 200 entries`                                                                                 |
  | an entry's key is not a package name                   | `packages: <name> is not a package name`, `<name>` the key as a JSON string                                          |
  | an entry's value is not an exact version               | `packages: <name> has the version <version>, which is not an exact version`, both in their JSON form                 |
  | `programs` is present and not an array                 | `programs is not an array`                                                                                           |
  | `programs` has more than 50 entries                    | `programs has more than 50 entries`                                                                                  |
  | an entry is not valid                                  | `programs: entry <n> is not valid`, `<n>` counting from 1                                                            |
  | a `name` repeats an earlier entry's                    | `programs names <name> twice`, `<name>` as a JSON string                                                             |
  | `plugins` is present and not a plain object            | `plugins is not an object`                                                                                           |
  | `plugins` has more than 200 entries                    | `plugins has more than 200 entries`                                                                                  |
  | an entry's key is not a plugin namespace               | `plugins: <namespace> is not a plugin namespace`, `<namespace>` the key as a JSON string                             |
  | an entry's key is the declaring plugin's `name`        | `plugins: <namespace> names this plugin`, `<namespace>` the key as a JSON string                                     |
  | an entry's value is neither `"*"` nor an exact version | `plugins: <namespace> has the version <version>, which is neither an exact version nor "*"`, both in their JSON form |

  The `packages` entries are checked one at a time, in key order, each its name
  before its version. Every `programs` entry is checked for validity, in array order, before any
  `name` is checked for repeats. The `plugins` entries are checked one at a time, in key order,
  each its namespace before the comparison with the plugin's `name`, and then its version. The
  unknown-key diagnostics of a declaration that is not valid
  are not produced; those of a valid one come in this order: that of `dependencies`, then those of the `programs`
  entries in array order.

> Note (non-normative): exact versions only, because the manifest is the one place the author pins
> anything: a range would be resolved anew on every computer, unseen.

## 3. Identity and namespace {#identity-namespace}

- The namespace is the plugin identity. Paths and display fields never determine identity.
- A namespace MUST be admitted at most once per boot snapshot: a later candidate with an admitted
  namespace MUST be skipped with one diagnostic naming the namespace and both plugin roots.

## 4. Discovery {#discovery}

- Plugins are configured under the `plugins` root key of `pi-dent.conf`, which loads and merges per
  the [configuration file specification](config-file.md). The value of `plugins` is an object
  mapping an entry key to `{ "path": string }` (non-empty string naming a plugin directory on the
  local filesystem) or `null`. An entry whose merged value is `null` disables that key: it is not
  admitted and produces no diagnostic.
- Merged `plugins` entries are read in lexicographic key order. A relative `path` resolves
  against the directory containing the owning layer's configuration file
  ([config-file.md, layers](config-file.md#layers), [config-file.md, attribution](config-file.md#attribution));
  `~` is not expanded, so a `path` starting with it is relative.
- A non-object `plugins` value, malformed entry, or resolved `path` that does not exist or is not
  a directory MUST be skipped with one diagnostic; each directory without a valid plugin manifest
  is skipped per [plugin manifest](#plugin-manifest).
- Unknown keys in a `plugins` entry follow the unknown-key rule ([config-file.md, format](config-file.md#format)).
- Discovery MUST NOT follow a `path` outside the local filesystem (no remote or URL sources).
- Plugin admission order is the order of admitted candidates in this key order.

## 5. Slash commands {#slash-commands}

- A `commands/*.md` file defines one plugin command named by its basename without `.md`.
- Frontmatter carries an optional string `description`; a non-string value is ignored. Unknown
  frontmatter keys follow [config-file.md, format](config-file.md#format). Non-mapping frontmatter
  follows [skill.md, skill files](skill.md#skill-files).
- The command body is the text after the frontmatter ([skill.md, skill files](skill.md#skill-files)), with the
  leading byte-order mark, the line endings and the trimming of [skill.md, content rules](skill.md#content-rules).
- Commands are registered once per boot window from the boot snapshot. A basename that is not a
  valid name (per [agent.md, definition files](agent.md#definition-files)) is skipped without a diagnostic. A command
  file that cannot be read at boot, or whose frontmatter fails to parse, is still registered,
  without a `description` and without a diagnostic. A command file that cannot be resolved as a
  contained path of the plugin root ([contained paths](#contained-paths)) is skipped without a diagnostic. A `commands/`
  directory that cannot be read MUST produce one diagnostic naming the directory.
- Invocation argument splitting follows [slash-commands.md, registration](slash-commands.md#registration).
- The command body is read fresh at invocation and substituted per [argument substitution](#argument-substitution). If reading or
  parsing fails, the command MUST show an error notification
  `pi-dent: <namespace>:<command>: <message>` and send no message. Otherwise the substituted body
  MUST be sent as one user message to the current session with the host `deliverAs` option set
  to `"followUp"` ([fleet-tool.md, delivery modes](fleet-tool.md#delivery-modes)). The registered description is
  the frontmatter `description` when it is a string; otherwise the host default applies.

> Note (non-normative): naming the delivery is what lets the host queue the message while the agent
> is working; with no delivery named, the host refuses the prompt instead of delivering it.

- The command is reachable only under its `/<namespace>:<command>` spelling; it never shadows
  or collides with a bare host command. Command execution is prompt delivery only; it MUST NOT
  bypass session tool gating.

## 6. Argument substitution {#argument-substitution}

- The argument string—`args` of a `Plugin` call when present, or the argument string defined by
  [slash-commands.md, registration](slash-commands.md#registration)—is tokenized as maximal runs of non-whitespace
  characters, with no quoting and no escapes.
- Substitution is a single pass over the file text:

| Token        | Expansion                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `$ARGUMENTS` | The full argument string, whatever character follows the token.                                                                             |
| `$N`         | The Nth token, `N` being the longest run of decimal digits after `$` and starting with `1`–`9`; missing indices expand to the empty string. |

- Token positions are 1-based. `$0` and every other `$` sequence stay literal. Token values MUST be
  inserted verbatim: dollar sequences inside them MUST NOT be re-interpreted, and substituted
  text MUST NOT be re-scanned.

## 7. Contained paths {#contained-paths}

A contained path is relative to a stated root, has no leading `/`, drive prefix, or `..` segment
(with `\` treated as `/`), and resolves inside the root after symbolic links. The root is compared
by its real path. A path whose first missing segment lies inside the root is contained; the caller
reports it as missing. A symbolic link whose target is outside the root, dangling or not, is not
contained. A contained path naming something other than a regular file is not contained.
A path that is not contained MUST be rejected.

## 8. Plugin catalog {#plugin-catalog}

- The plugin catalog is the boot-snapshot index of admitted plugins by namespace. Namespace
  changes, admission, and removal MUST take effect only at the next boot and MUST NOT be observed
  mid-window, except that a namespace the catalog does not hold is resolved, for a plugin surface
  ([live catalog](#live-catalog) lists them), by a late read that leaves the catalog unchanged
  ([live catalog](#live-catalog), which states when).
- A `Plugin` or `Script` call naming a namespace the live catalog ([live catalog](#live-catalog))
  does not resolve MUST fail as a tool error whose message is
  `unknown plugin "<namespace>". Known namespaces: <list>`, `<list>`
  being the namespaces in the boot snapshot's plugin catalog, sorted in lexicographic order and
  joined by `", "` (`(none)` when that catalog is empty).
- Resource file contents and plugin scripts are read fresh at call time when accessed through
  [slash commands](#slash-commands), [plugin-tool.md](plugin-tool.md), or [script-tool.md](script-tool.md); a file reached
  through `Plugin` is read fresh even when `Skill` serves the same file from the boot snapshot;
  cataloged `agents/*.md` and `skills/<name>/SKILL.md` entries follow the boot-snapshot rules of
  [agent.md](agent.md) and [skill.md](skill.md) when used through `Agent` and `Skill`; skill
  references follow [skill-tool.md, execution contract](skill-tool.md#execution-contract).

## 9. Live catalog {#live-catalog}

A late read is the configuration read again from disk, from the working directory the boot read
used, and its plugins discovered as at boot ([config-file.md, snapshot](config-file.md#snapshot),
[discovery](#discovery)), whose catalog then resolves a namespace. The live catalog is the boot
snapshot's plugin catalog ([plugin catalog](#plugin-catalog)) plus the plugins a late read
resolves; it is not the plugin catalog.

- One live catalog per extension instance serves that instance's plugin surfaces — a plugin UI
  `run` request ([plugin-ui.md, plugin admission](plugin-ui.md#plugin-admission)), the
  `pi-dent:plugin-catalog:v1` extension event ([plugin-ui.md, extension event seam](plugin-ui.md#extension-event-seam)),
  the `Script` tool's `plugin`+`path` source ([script-tool.md, validation](script-tool.md#validation))
  and the `Plugin` tool ([plugin-tool.md, execution contract](plugin-tool.md#execution-contract)) —
  which all resolve a namespace from it. The sessions an instance serves share its live catalog.
- A namespace resolves in two tiers, in order: first the boot snapshot's plugin catalog
  ([plugin catalog](#plugin-catalog)) — a namespace it holds resolves to that entry, and the
  configuration MUST NOT be read again for it, even when the files changed since boot — then a
  late read, whose catalog resolves the namespace.
- A late read happens at most once per resolution, and at most once per catalog event
  ([plugin-ui.md, extension event seam](plugin-ui.md#extension-event-seam)); a `run` request reads
  at the place in its checks that [plugin-ui.md, plugin admission](plugin-ui.md#plugin-admission)
  states. It MUST leave the boot snapshot and the plugin catalog unchanged.
- A plugin a late read resolves is remembered for the life of the extension instance, in the live
  catalog apart from the plugin catalog, so a later resolution of that namespace through any of
  that instance's surfaces reads nothing. A new extension instance starts with nothing remembered,
  so it reads again. A `run` request MUST remember the plugin its read resolved for it, and MUST
  forget that entry when its `root` check fails ([plugin-ui.md, plugin admission](plugin-ui.md#plugin-admission)).
  A catalog event MUST remember every plugin its read resolves and MUST forget every remembered
  namespace that read no longer declares. A boot entry is never remembered and never re-read. A
  late read that resolves no plugin, or that throws, remembers nothing, so the next resolution of
  that namespace reads again.
- The late read is synchronous, so two resolutions of one namespace cannot overlap within one
  extension instance: a surface that resolves a namespace remembers it before it answers, and a
  second resolution of that namespace through that instance reads nothing.
- Every diagnostic of a late read — the configuration's and its plugin discovery's, in production
  order — MUST be reported once for that read, as a diagnostic produced after boot
  ([config-file.md, diagnostics](config-file.md#diagnostics)).
- When the host `notify` API throws while showing a plugin diagnostic of this section (a late read's, the
  catalog event's, or a plugin UI call's termination warning), no failure is reported and the surface MUST
  carry on as if the notification had been shown.
- When the late read of a `Plugin` or `Script` call throws, the call MUST report one
  diagnostic whose message is exactly
  `plugin: failed to read the configuration for the plugin lookup: <message>`, `<message>` being
  the thrown value's `message` when that is a string, else the thrown value converted to a string,
  and MUST then fail as an unknown namespace, with the message of
  [plugin catalog](#plugin-catalog). A `run` request's reply carries the failure text that
  [plugin-ui.md, plugin admission](plugin-ui.md#plugin-admission) states.
- A plugin a late read resolves MUST NOT gain plugin MCP servers ([plugin MCP servers](#mcp-servers)),
  slash commands ([slash commands](#slash-commands)), plugin context
  ([plugin context](#plugin-context)), agents, skills or a plugin inventory entry
  ([plugin inventory](#plugin-inventory)): it is never part of the boot snapshot or the plugin
  catalog. Its own files are readable through the `Plugin` tool
  ([plugin-tool.md, execution contract](plugin-tool.md#execution-contract)), and its scripts run
  through the `Script` tool's `plugin`+`path` ([script-tool.md, validation](script-tool.md#validation)),
  by the resolution rules above.

## 10. Catalog composition {#catalog-composition}

Plugin resources feed the agent and skill catalogs:

| Resource                 | File contract                                           | Catalog entry    |
| ------------------------ | ------------------------------------------------------- | ---------------- |
| `agents/*.md`            | [agent.md, definition files](agent.md#definition-files) | `namespace:name` |
| `skills/<name>/SKILL.md` | [skill.md, skill files](skill.md#skill-files)           | `namespace:name` |

- Plugin entries join both catalogs from the boot snapshot. Plugin agents and skills follow
  plugin admission order ([discovery](#discovery)), files in lexicographic order within a plugin; skill ordering
  otherwise follows [skill.md, skill files](skill.md#skill-files).
- Namespaced entries never shadow bare entries and vice versa; the key spaces are disjoint.
- A duplicate `namespace:name` is skipped as a duplicate `name` is ([agent.md, definition files](agent.md#definition-files)).
- Skill references are not catalog entries; they load through [skill-tool.md](skill-tool.md).

## 11. Plugin context {#plugin-context}

A plugin's context is the text of its root `context.md` file, read once into the boot snapshot.

- Only an admitted plugin ([plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace), [discovery](#discovery)) is read. A candidate that is skipped is not read and
  contributes no context and no diagnostic about `context.md`.
- The file is read as a contained path of the plugin root ([contained paths](#contained-paths)).
  The outcome is:

| Condition                                                                                | Plugin context      | Diagnostic           |
| ---------------------------------------------------------------------------------------- | ------------------- | -------------------- |
| `context.md` missing, or a dangling symbolic link whose target is inside the plugin root | none                | none                 |
| Not contained, not a regular file, or unreadable                                         | none                | one, naming the file |
| Bytes not valid UTF-8                                                                    | none                | one, naming the file |
| Empty after normalization (below)                                                        | none                | one, naming the file |
| Otherwise                                                                                | the normalized text | none                 |

- The normalized text is the decoded file with a leading byte-order mark removed, line endings
  normalized to `\n`, and surrounding whitespace trimmed, as [skill.md, content rules](skill.md#content-rules)
  defines for skill bodies. There is no size limit; the text is used whole.
- The plugin context is never substituted: no argument substitution applies to it.
- Rendering: the plugin contexts of admitted plugins with a plugin context, in plugin admission
  order ([discovery](#discovery)), are rendered as one block each; in a child session every block
  is preceded by a blank line (`\n\n`).
  A block is exactly:

  ```
  <plugin_context plugin="<namespace>">
  <text>
  </plugin_context>
  ```

  where `<namespace>` is the plugin's namespace verbatim and `<text>` its plugin context. No other
  text is added.

- Main session: on every run, the blocks are the content of the `plugins` prompt section
  ([session-tool.md, main-session prompt sections](session-tool.md#prompt-sections)), whether or not
  the main session binds `Skill`. With no blocks, the section is absent.
- Child session: the blocks' place in the child system prompt is owned by
  [agent-tool.md, child session](agent-tool.md#child-session). This holds for a `resume` dispatch
  too ([agent-tool.md, continuation (`resume`)](agent-tool.md#resume)).
- A plugin context changes no tool surface and no `noContextFiles` setting: a child still receives
  no context file of its own.
- A diagnostic of this section is reported per [config-file.md, diagnostics](config-file.md#diagnostics), as a
  plugin discovery diagnostic.

## 12. Plugin README {#plugin-readme}

A plugin README is the text of its root `README.md` file. It is documentation read on demand only:
no boot reads it, and it enters no boot snapshot, no system prompt and no catalog.

- Only an admitted plugin ([plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace), [discovery](#discovery)) has a README.
- The inventory reads the file as a contained path of the plugin root ([contained paths](#contained-paths)),
  as [plugin context](#plugin-context) reads `context.md`: the same decoding, the same
  normalization, and the same outcomes and diagnostics, except that an empty one has neither;
  each names `README.md` in place of `context.md`. There is no size limit.
- The README is not a plugin resource; the `Plugin` tool reads it at `README.md`
  ([plugin-tool.md, path rules](plugin-tool.md#path-rules)), fresh on every call, verbatim, with the
  substitution rule of
  [plugin-tool.md, execution contract](plugin-tool.md#execution-contract).
- A README is exposed only through the plugin inventory ([shape](#shape)) and the `Plugin` tool
  ([plugin-tool.md, execution contract](plugin-tool.md#execution-contract)).
- A README diagnostic is the inventory's own ([plugin inventory](#plugin-inventory)): no boot
  reports it, and no other surface produces one.

## 13. Plugin inventory {#plugin-inventory}

A plugin candidate is one entry of the merged `plugins` object ([discovery](#discovery)), named by its entry
key; discovery admits it as a plugin or skips it. The plugin inventory is the result of running
the rules of [plugin layout](#plugin-layout), [plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace), [discovery](#discovery), [slash commands](#slash-commands), [argument substitution](#argument-substitution), [contained paths](#contained-paths), [plugin catalog](#plugin-catalog), [catalog composition](#catalog-composition), [plugin context](#plugin-context), [plugin README](#plugin-readme) for one working directory at the moment of a call: the layers, every
plugin candidate with what it contributes or why it was skipped, and the diagnostics. It exists
for a program other than the extension, such as a user interface that lists the plugins; nothing
in the extension's own boot reads it.

- The file `lib/plugin-inventory.ts` of the package MUST export the function
  `readPluginInventory(cwd)`, which takes one string and returns the plugin inventory of
  [shape](#shape) as its value, not as a promise.
- `cwd` is the `<cwd>` of [config-file.md, layers](config-file.md#layers), and the expansion of
  `${project.root}` ([config-file.md, value substitution](config-file.md#value-substitution)); `env.<NAME>` reads the
  environment of the calling process at the call. The function MUST throw an `Error` with the
  message `readPluginInventory: cwd must be an absolute path` and the code `invalid-cwd` when
  `cwd` is not a string naming an absolute path, and MUST throw in no other case: every other
  failure is a diagnostic of the inventory.
- Every call MUST read the layers and the plugin directories anew. It MUST NOT read, create, or
  change a boot snapshot ([config-file.md, snapshot](config-file.md#snapshot)), and MUST NOT report a
  diagnostic through the host ([config-file.md, diagnostics](config-file.md#diagnostics)): its diagnostics
  are returned and nowhere else.
- A call MUST change nothing on disk, MUST register nothing with the host, and MUST NOT import
  or run a plugin's file.
- The inventory is a second view of the same rules, not a second set of rules. For one state of
  the file system and the environment, the admitted plugins, their order, namespaces, plugin
  roots, registered commands with their descriptions, plugin contexts, and agent and skill
  catalog entries MUST be those a boot with the same `<cwd>` holds; the inventory reads each
  admitted plugin's README itself ([plugin README](#plugin-readme)), because no boot holds one.
  Every diagnostic of that boot that [shape](#shape) assigns to the inventory or to a candidate
  MUST be in the inventory exactly once, with the same message, and the inventory MUST hold no
  other diagnostic except those of its own README read ([plugin README](#plugin-readme)) and those
  of [plugin script listing](#script-listing). The boot's diagnostics, their messages and their
  order MUST NOT change because the inventory exists.
- Strings are returned whole: the inventory cuts nothing.

### 13.1 Shape {#shape}

The plugin inventory is an object:

| Field         | Type             | Value                                                                                                                                                                  |
| ------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cwd`         | string           | The `cwd` argument, verbatim.                                                                                                                                          |
| `layers`      | array of layers  | The `bundled` layer when `PI_DENT_BUNDLED_CONF` names an absolute path, then the `global` layer, then the `project` layer (`global` and `project` are always present). |
| `diagnostics` | array of strings | The messages of the diagnostics that belong to no candidate, in production order.                                                                                      |
| `candidates`  | array            | One candidate per non-`null` entry of the merged `plugins` object, in the key order of [discovery](#discovery); empty when `plugins` is absent or not an object.       |

A layer is an object:

| Field   | Type   | Value                                                                                                                                                                                    |
| ------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layer` | string | `bundled`, `global`, or `project`.                                                                                                                                                       |
| `file`  | string | The absolute path of the layer's `pi-dent.conf` ([config-file.md, layers](config-file.md#layers)).                                                                                       |
| `state` | string | `missing` when the file is missing and contributes no layer; `dropped` when the layer was dropped with a diagnostic ([config-file.md, format](config-file.md#format)); `read` otherwise. |

A candidate is an object:

| Field         | Type             | Value                                                                                                                                                                                                                                            |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `key`         | string           | The entry key.                                                                                                                                                                                                                                   |
| `layer`       | string           | `bundled`, `global`, or `project`: the layer whose file [config-file.md, attribution](config-file.md#attribution) names for `plugins.<key>.path`, the owning layer when one declares it.                                                         |
| `configFile`  | string           | The `file` of that layer.                                                                                                                                                                                                                        |
| `root`        | string or `null` | The absolute path the entry's `path` resolves to per [discovery](#discovery), whether or not a directory is there; `null` when the entry is malformed or names a remote or URL source.                                                           |
| `plugin`      | object or `null` | The admitted plugin, per the next table; `null` when the candidate was skipped.                                                                                                                                                                  |
| `skip`        | string or `null` | `null` when admitted; otherwise the message of the diagnostic that skipped the candidate ([plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace), [discovery](#discovery)), which is also the last of `diagnostics`. |
| `diagnostics` | array of strings | The messages of the diagnostics that belong to this candidate, in the order below.                                                                                                                                                               |

An admitted plugin is an object:

| Field          | Type                     | Value                                                                                                                                                                                                            |
| -------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `namespace`    | string                   | The namespace ([identity and namespace](#identity-namespace)).                                                                                                                                                   |
| `description`  | string or `null`         | The plugin manifest's `description` when it is a string ([plugin manifest](#plugin-manifest)); `null` otherwise.                                                                                                 |
| `version`      | string or `null`         | The plugin manifest's `version` when it is a string; `null` otherwise.                                                                                                                                           |
| `author`       | string, object or `null` | The plugin manifest's `author` when it is a string. When it is an object, an object with exactly `name` and `email`, each that key's value when it is a string and `null` otherwise. `null` in every other case. |
| `displayName`  | string or `null`         | The plugin manifest's valid `displayName`, trimmed; `null` when absent or invalid.                                                                                                                               |
| `icon`         | string or `null`         | The plugin manifest's valid `icon`; `null` when absent or invalid.                                                                                                                                               |
| `context`      | boolean                  | `true` when the plugin has a plugin context ([plugin context](#plugin-context)).                                                                                                                                 |
| `readme`       | string or `null`         | The plugin README ([plugin README](#plugin-readme)); `null` when there is none.                                                                                                                                  |
| `commands`     | array of resources       | The commands [slash commands](#slash-commands) registers, in lexicographic order of file name. `name` is the command's name, `file` is `commands/<name>.md`.                                                     |
| `agents`       | array of resources       | The plugin's entries of the agent catalog ([catalog composition](#catalog-composition)), in catalog order. `name` is the definition's `name` without the namespace, `file` is `agents/<file name>`.              |
| `skills`       | array of resources       | The plugin's entries of the skill catalog ([catalog composition](#catalog-composition)), in catalog order. `name` is the skill's `name` without the namespace, `file` is `skills/<name>/SKILL.md`.               |
| `scripts`      | array of resources       | The plugin scripts [plugin script listing](#script-listing) lists. `name` equals `file`; `description` is `null`.                                                                                                |
| `mcpServers`   | array of MCP servers     | The valid `mcpServers` entries of [plugin manifest](#plugin-manifest), in lexicographic order of `name`.                                                                                                         |
| `dependencies` | object                   | The plugin dependencies ([plugin dependencies](#plugin-dependencies)), per the dependencies table below; present on every admitted plugin, also when the manifest has no `dependencies`.                         |

A resource is an object:

| Field         | Type             | Value                                                                                                                                            |
| ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`        | string           | Per the table above.                                                                                                                             |
| `description` | string or `null` | The description the command is registered with, or the catalog entry's description, verbatim; `null` when there is none.                         |
| `file`        | string           | The path relative to the plugin root of the file the resource was found at in its folder, its segments joined by `/`, no symbolic link resolved. |

The dependencies object:

| Field      | Type             | Value                                                                                                                                                                                                                                                                                                             |
| ---------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages` | array            | `{ name, version }` per entry of a valid `packages`, in ascending UTF-16 code-unit order of `name`; empty when `packages` is absent or `dependencies` is absent or not valid.                                                                                                                                     |
| `programs` | array or `null`  | `{ name, purpose, url }` per entry of a valid `programs`, in array order: `purpose` trimmed, or `null` when absent; `url` verbatim, or `null` when absent. `[]` for an empty `programs`. `null` when `programs` is absent or `dependencies` is absent or not valid.                                               |
| `plugins`  | array            | `{ namespace, version }` per entry of a valid `plugins`, in ascending UTF-16 code-unit order of `namespace`, both fields verbatim; empty when `plugins` is absent or `dependencies` is absent or not valid. Always present, so `[]` tells a plugin with no declared plugin from one whose declaration is ignored. |
| `problem`  | string or `null` | The `<reason>` of the diagnostic that ignored a `dependencies` that is not valid; `null` when `dependencies` is valid or absent.                                                                                                                                                                                  |

An MCP server is an object:

| Field         | Type                | Value                                                                                                 |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------- |
| `name`        | string              | The server's key in `mcpServers`.                                                                     |
| `url`         | string              | The server's `url` verbatim.                                                                          |
| `headerNames` | array of strings    | The keys of `headers` in lexicographic order (empty when absent); header values MUST NOT be included. |
| `auth`        | `"oauth"` or `null` | `"oauth"` when `auth` is `"oauth"`, else `null`.                                                      |
| `description` | string or `null`    | The server's `description` when it is a string, else `null`.                                          |

- A diagnostic belongs to a candidate when [plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace), [discovery](#discovery), [slash commands](#slash-commands),
  [catalog composition](#catalog-composition), [plugin context](#plugin-context) or
  [plugin README](#plugin-readme) produce it about that candidate's `plugins` entry, its
  directory, its plugin manifest, its `commands/`, `agents/` or `skills/` folder or a file in one,
  its `context.md` or its `README.md`. A candidate's `diagnostics` holds, in this order: those of
  discovery ([plugin manifest](#plugin-manifest), [identity and namespace](#identity-namespace),
  [discovery](#discovery), [slash commands](#slash-commands) and [plugin context](#plugin-context)),
  in the order discovery produces them; those of the README read the inventory performs itself
  ([plugin README](#plugin-readme)), immediately after those of plugin context; those of catalog
  composition ([catalog composition](#catalog-composition)), in the order composition produces
  them; those of [plugin script listing](#script-listing).
- The inventory's `diagnostics` holds the diagnostic of an invalid `PI_DENT_BUNDLED_CONF`
  ([config-file.md, layers](config-file.md#layers)), then the diagnostics of reading each layer in
  merge order ([config-file.md, format](config-file.md#format) and
  [config-file.md, value substitution](config-file.md#value-substitution): a failed read or parse,
  a root that is no object, unknown root keys, a failed substitution), then the diagnostic of a
  `plugins` value that is not an object ([discovery](#discovery)). It holds no diagnostic about
  another root key's value, about the layer directories' own agents and skills, about the `agents`
  override, or about any other environment value.
- A message is the diagnostic's message without the `pi-dent: ` of its host report
  ([config-file.md, diagnostics](config-file.md#diagnostics)).
- When two layers have the same `file` (for example, when `cwd` is the user's home directory, or
  `PI_DENT_BUNDLED_CONF` names the global or project file), `layer` is the highest-priority layer
  with that `file` (`project` over `global` over `bundled`).

### 13.2 Plugin script listing {#script-listing}

No catalog holds plugin scripts, and the `Script` tool lists none: it resolves the one path a
call names ([script-tool.md, validation](script-tool.md#validation)). The plugin inventory lists them, and
only it does.

- For an admitted plugin, `scripts` MUST hold exactly the files found by walking `scripts/` under the plugin root whose
  path relative to the plugin root matches the plugin script path pattern of [plugin layout](#plugin-layout) and is a
  contained path of the plugin root ([contained paths](#contained-paths)), in lexicographic order of `file`. A test file
  or any other file the pattern matches is listed like any other.
- The walk MUST NOT read a directory named `node_modules` and MUST NOT follow a symbolic link to
  a directory. When it leaves out `<n>` such directories, the candidate's `diagnostics` MUST end
  with `scripts: <root>/scripts: <n> directories not listed (node_modules and links)`, `<root>`
  being the plugin root, with `1 directory` when `<n>` is 1. A symbolic link to a file is judged
  by the contained-path rule like any file, and one that is not contained is left out without a
  diagnostic. The walk starts at `scripts/` wherever that resolves, so a `scripts` that is a
  symbolic link to a directory is walked, and the rule against following a symbolic link to a
  directory applies to the entries inside it.
- A directory of the walk whose entries cannot be read MUST add
  `scripts: <dir>: unreadable: <reason>` to the candidate's `diagnostics`, before the line above,
  `<dir>` being its absolute path and `<reason>` the failure's error code, or its message when it
  has no code; the walk continues with the rest. A missing `scripts/`, or one that is not a
  directory, adds nothing.
- A file the listing holds is one a `Script` call naming it would accept at that moment
  ([script-tool.md, validation](script-tool.md#validation)); the reverse does not hold for a file the walk
  left out. A dangling symbolic link, and an entry whose name contains `\`, which a `Script`
  call resolves as a `/` and therefore as a different file, are left out without a diagnostic.

> Note (non-normative): the two exclusions keep the walk bounded and free of cycles. A script
> under them still runs through `Script`; it is only not listed, and the diagnostic says so.

## 14. Plugin MCP servers {#mcp-servers}

Three kinds of session register the valid `mcpServers` entries of the admitted plugins
([plugin manifest](#plugin-manifest)): the main session, every `Agent` child session
([agent-tool.md, tools](agent-tool.md#tools)) and the plugin UI tool proxy session
([plugin-ui.md, tool proxy](plugin-ui.md#tool-proxy)). No other session registers one: a `Fleet`
query child session registers none ([fleet-tool.md, query](fleet-tool.md#query)).

- The registered server name is `<namespace>-<name>`, where `<namespace>` is the plugin's
  namespace ([identity and namespace](#identity-namespace)) and `<name>` is the server's key in
  `mcpServers`. The host allows only letters, digits, `_`, and `-` in a server name, so a
  namespace or server name with any other character cannot register and is reported like any
  failed registration.
- Registration runs in plugin admission order ([discovery](#discovery)), and within each plugin in
  lexicographic order of `<name>`.
- An `Agent` child session or the plugin UI tool proxy session that has at least one valid server
  to register, and whose settings do not name `-builtin:mcp`, MUST enable the host's MCP extension
  (`builtin:mcp`) in its loader even when its inherited sources do not name it yet: the built-in
  extension registers tools only once a server connects. The main session registers into the host
  it runs in and adds nothing to its own loader.
- When the host settings that apply to an `Agent` child session's or the plugin UI tool proxy
  session's working directory name `-builtin:mcp` in their `extensions` setting and at least one
  admitted plugin declares a valid server, that session MUST NOT register plugin servers and MUST
  report that once as one diagnostic naming `-builtin:mcp`. The main session reads no such setting: it registers its servers whatever that
  setting names.
- At `session_start`, a session that registers MUST register each server by calling the host's
  `registerMcpServer` with the registered name and a config of `{ url, headers?, oauth?,
  description? }` built from the manifest entry, omitting absent optional fields. `auth:
  "oauth"` adds no field: signing in over OAuth is the host's default for an HTTPS server. When
  `oauth` is present, its `clientId`, `scope`, and `callbackUrl` pass through unchanged.
- When two entries resolve to the same registered name in one session, the session MUST
  register only the first in registration order and report each later one as one
  diagnostic naming the registered name; the host would otherwise replace the earlier server
  without a report.
- A registration call that throws MUST be reported as one diagnostic naming the
  registered server name, and the remaining servers still register. A call that returns MUST NOT
  be reported: the host reports its own registration failures (a missing MCP handler included)
  as extension errors, and a server of the same name in `mcp.json` takes precedence over a
  plugin registration without an error.
- Ending the session (`session_shutdown`) MUST unregister every plugin MCP registration the
  extension made in that session, so its connections close and a subsequent session registers
  cleanly.
- An unregister call that throws MUST be reported as one diagnostic naming the
  registered server name; the remaining servers still unregister.

## 15. Normative references {#references}

- [RFC 8259] The JavaScript Object Notation (JSON) Data Interchange Format (STD 90),
  T. Bray, Ed., 2017: the `plugin.json` syntax of [plugin layout](#plugin-layout) and [plugin manifest](#plugin-manifest).
- [SemVer] Semantic Versioning 2.0.0, <https://semver.org/spec/v2.0.0.html>: the exact version
  of [plugin dependencies](#plugin-dependencies).

## 16. Specification gaps {#gaps}

- The `cwd` check of [plugin inventory](#plugin-inventory) carries no `code` yet ([specs/AGENTS.md](AGENTS.md)).
- A plugin command whose frontmatter fails to parse is registered without a description and
  without a diagnostic ([slash commands](#slash-commands)), so the plugin inventory cannot tell it from a command that
  declares no description.
- Whether `readPluginInventory` yields to the event loop is not specified: it returns its value
  directly, so a caller that must stay responsive runs it off its main thread.
- A plugin named `skill` registers `/skill:<command>`, which the host runs before it expands
  `/skill:<name>` for a skill of the skill catalog; the shadowing of the host's skill command is
  not specified.
- Whether a declared package is installed, whether a declared plugin is admitted, and what a
  call of a plugin whose declared packages are not installed or whose declared plugins are not
  admitted reports, are not specified yet ([plugin dependencies](#plugin-dependencies)).
- Two declared package names that differ only in letter case are both accepted, though on a
  case-insensitive file system they name one `node_modules` directory.
- A plugin command invoked while the session's compaction is in progress: the host refuses the
  prompt whatever the delivery, and reports the refusal as its own extension error rather than the
  notification of [slash commands](#slash-commands).
