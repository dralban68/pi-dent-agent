# Plugin tool specification

This document specifies the `Plugin` tool: the surface through which a session reads one file of a
plugin, a resource file or the plugin README. The plugin resource itself — layout, manifest,
identity, discovery, and the plugin catalog — is owned by [plugin.md](plugin.md).

## 1. Parameter schema {#parameter-schema}

The extension MUST register `Plugin` through the host `registerTool` API with label `Plugin` and
this parameter schema. The parameter schema is a JSON object schema with `type: "object"` and
`additionalProperties: false`:

| Field    | Type              | Contract                                                                                                   |
| -------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `plugin` | string (required) | A plugin namespace.                                                                                        |
| `path`   | string (required) | Relative path inside the plugin root; see [path rules](#path-rules).                                       |
| `args`   | string (optional) | Argument string for substitution; see [plugin.md, argument substitution](plugin.md#argument-substitution). |

The schema requires `plugin` and `path` as strings and admits no other property. Tool checks
MUST reject, in order, as a tool error: empty or whitespace-only `plugin`; unknown `plugin`;
empty or whitespace-only `path`; then invalid path per [path rules](#path-rules).

## 2. Path rules {#path-rules}

The root is the plugin root. A readable path is exactly `README.md`
([plugin.md, plugin README](plugin.md#plugin-readme)) or one of the resource files of
[plugin.md, plugin layout](plugin.md#plugin-layout): `commands/*.md`, `agents/*.md`,
`skills/<name>/SKILL.md`, or `skills/<name>/references/**/*.md`. Execution-time validation MUST
reject, as a tool error, a `path` that:

- is not a contained path of the plugin root ([plugin.md, contained paths](plugin.md#contained-paths)),
- is not a readable path.

## 3. Execution contract {#execution-contract}

- One call reads one file at a readable path of the named namespace from the live catalog
  ([plugin.md, live catalog](plugin.md#live-catalog)).
- After parameter validation, a `plugin` the live catalog does not resolve MUST fail as a tool
  error, with the unknown-plugin message of [plugin.md, plugin catalog](plugin.md#plugin-catalog).
  A namespace the live catalog resolves from a late read is used, with `path` resolved against the
  resolved plugin's root; a late read that throws reports its one diagnostic and fails the
  same way, as [plugin.md, live catalog](plugin.md#live-catalog) states.
- A path MUST be contained and readable before it is read. A missing readable path MUST fail as a
  tool error whose message is
  `plugin "<plugin>": missing resource <absolute path>`, `<plugin>` the `plugin` argument verbatim
  and `<absolute path>` the resolved path. The text says `resource` for every readable path, the
  plugin `README.md` included.
- A readable path that cannot be read MUST fail as a tool error whose message is
  `plugin "<plugin>": failed to read <absolute path>: <reason>`, `<reason>` the failure's error
  code, or its message when it has no code.
- The file MUST be read fresh on every call ([plugin.md, plugin catalog](plugin.md#plugin-catalog)).
- Bytes that are not valid UTF-8 are decoded with `U+FFFD` in place of each invalid sequence,
  without a diagnostic.
- Any readable path of a plugin the live catalog resolves is served; namespace membership is the
  only authorization.
- The whole file, including frontmatter, is returned as `content[0].text`; when `args` is
  omitted, it is verbatim, otherwise substitution follows [plugin.md, argument substitution](plugin.md#argument-substitution),
  except that no substitution applies to `README.md`, whatever `args` is.
- A successful read of a command, agent, or skill file (`commands/*.md`, `agents/*.md`,
  `skills/<name>/SKILL.md`, or `skills/<name>/references/**/*.md`) ends `content[0].text` with one
  line after the text: a blank line, then `Plugin root: <absolute path of the plugin root> (scripts run with Script plugin + path)`,
  `<absolute path of the plugin root>` the resolved plugin's root. The `README.md` read gets no such
  line; error results are unchanged.
  A read has no side effects.
- The tool returns text only; further tool calls are gated by session tools and never executed
  by this tool.

## 4. Specification gaps {#gaps}

None.
