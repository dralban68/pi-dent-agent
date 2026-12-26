# `Session` tool specification

This document specifies the `Session` tool: a read-only report on the invoking session — its
identity, session kind and user-input availability, session file, model, the configured models,
model guidance, billing, and usage — together with the session kind classification, environment
variable, system prompt mode line, and the main session's prompt sections. Model strings and the inventory are owned by
[model-string.md](model-string.md); the billing report by [billing.md](billing.md); the usage
figures by [task-ledger.md](task-ledger.md).

## 1. Registration surface {#registration}

| Field        | Value                                                             |
| ------------ | ----------------------------------------------------------------- |
| `name`       | `"Session"`                                                       |
| `label`      | `"Session"`                                                       |
| `parameters` | `{ type: "object", properties: {}, additionalProperties: false }` |

Any supplied parameter MUST be rejected by the schema, before the tool runs ([task.md, task kinds](task.md#task-kinds)).

## 2. Result {#result}

The report describes the invoking session: the main session, or the child session whose tool
call invoked it — never its dispatching session. If the call has no session ID, it MUST
immediately fail as a tool error with the text `no session ID for Session`, before
gathering other report data. A call MUST NOT change session state; its report query
([billing.md, report query](billing.md#report-query)) updates held billing only.

`details` MUST carry:

| Field                   | Type                   | Contract                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`             | string                 | The session's UUID.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sessionKind`           | `"user" \| "agent"`    | `"user"` for a user session, `"agent"` for an agent session ([session kind](#session-kind)).                                                                                                                                                                                                                                                                                                                                |
| `userInput`             | boolean                | `true` for a user session, `false` for an agent session ([session kind](#session-kind)).                                                                                                                                                                                                                                                                                                                                    |
| `sessionFile`           | string \| `null`       | Absolute path of the session file; `null` when the session has no persisted session file.                                                                                                                                                                                                                                                                                                                                   |
| `cwd`                   | string                 | The session's working directory.                                                                                                                                                                                                                                                                                                                                                                                            |
| `model`                 | string \| `null`       | Canonical serialization ([model-string.md, canonical serialization](model-string.md#serialization)) of the session's current model and thinking level; `null` when none is selected.                                                                                                                                                                                                                                        |
| `models`                | string[]               | The `provider/id` of each guided model of the configured models ([model-guidance.md, guided models](model-guidance.md#guided-models)), in that section's order when guidance is active; otherwise every configured model in lexicographic order. Deduplicate identifiers. `[]` without a model runtime. It is not the set an `Agent` call can dispatch ([agent-tool.md, model and thinking](agent-tool.md#model-thinking)). |
| `enabledModels`         | string[] \| `null`     | The models the host's `enabledModels` setting enables ([enabled models](#enabled-models)); `null` when it sets no scope.                                                                                                                                                                                                                                                                                                    |
| `unconfiguredProviders` | string[]               | Distinct provider IDs with missing credentials as determined below, in lexicographic order. `[]` when none are known.                                                                                                                                                                                                                                                                                                       |
| `modelClasses`          | Record<string, string> | The active `modelClasses` mapping ([model-string.md, model classes](model-string.md#model-classes)), each value in canonical serialization; `{}` when none is configured.                                                                                                                                                                                                                                                   |
| `modelGuidance`         | object[] \| `null`     | One `{ model, when }` per guided model of the configured models, in the order of [model-guidance.md, guided models](model-guidance.md#guided-models): `model` its identifier, `when` its model entry's `when`; `null` when model guidance is not active for the configured models.                                                                                                                                          |
| `billing`               | object \| `null`       | The billing report ([billing.md, billing report](billing.md#billing-report)).                                                                                                                                                                                                                                                                                                                                               |
| `ledger`                | string                 | `"ok"`; `"unavailable"` while the task ledger is unusable ([task-ledger.md, failures](task-ledger.md#failures)); `"busy"` when the read was abandoned at the read deadline ([task-ledger.md, concurrent access](task-ledger.md#concurrent-access)); `"missing"` when the ledger holds no row for the session (below).                                                                                                       |
| `usage`                 | object \| `null`       | `{ own, tasks: { count, usage }, total }` (below) when `ledger` is `"ok"`; else `null`.                                                                                                                                                                                                                                                                                                                                     |

The result's `structuredContent` MUST be `{ models, enabledModels, model, billing }`, each field equal to the
`details` field of that name; a script reads it as `structured`
([script-tool.md, calling a tool](script-tool.md#calling-tool)). The `no session ID for Session`
failure carries no `structuredContent`.

The text content MUST render the same data, one `<field>: <value>` line for each of `sessionId`,
`sessionKind`, `userInput`, `sessionFile`, `cwd`, `model`, and `ledger`, in that order
(`sessionFile: (none)` and `model: (none)` for `null`), then a
`models:` line followed by one model per line, then, when `enabledModels` is not `null`, an
`enabledModels:` line followed by one of its models per line, then the provider credential lines
below, then the settings warnings of [enabled models](#enabled-models), then a
`modelClasses:` line followed by one
`<class> → <model>` line per class in lexicographic order of class name, then, when the model
catalog of the configured models ([model-guidance.md, model catalog](model-guidance.md#model-catalog)) is
non-empty, a `Model guidance:` line followed by that model catalog, then, when `billing` is not
`null`, a `billing (local zone <timeZone>):` line followed by the billing report's text
([billing.md, billing report](billing.md#billing-report)), then the usage lines.

On each call, `Session` MUST check only the providers of the invoking session's current model,
resolved `modelClasses` targets, and resolved agent definition models, plus the providers of the
[guided models](model-guidance.md#guided-models) when guidance is active for the inventory.
Selectors that do not resolve to an inventory model contribute no provider. `Session` MUST apply
[the pre-prompt auth check](agent-tool.md#model-thinking) to the invoking session's runtime only.
A known missing provider is
listed once as `<provider> (provider-not-configured)` under `unconfiguredProviders:`; this
heading is omitted when the list is empty. An unknown result is not marked. A failed check's
warning MUST follow the provider credential lines, or the lines before them when no provider is
marked; warnings are ordered by provider ID. The credential check MUST NOT change the set of
configured models used for `models`, model guidance, or billing.

The usage figures are read from the task ledger once per call, after the session ID check above.
For a main session they come from its ledger session row and its ledger session ID; for a child
session, from the ledger row of the dispatch whose child session it is
([task-ledger.md, ledger row](task-ledger.md#ledger-row)). `ledger` is `"missing"` when that ledger session
row or ledger row does not exist. Each usage sum is the object
`{ input, output, cacheRead, cacheWrite, cost, turns }`; the figures are those of
[task-ledger.md, derived figures](task-ledger.md#derived-figures):

| Field         | Main session                                       | Child session                                   |
| ------------- | -------------------------------------------------- | ----------------------------------------------- |
| `own`         | The own usage of its ledger session row.           | The own usage of the dispatch's ledger row.     |
| `tasks.count` | The count of the agent figures of the session.     | The count of the agent figures of that row.     |
| `tasks.usage` | The usage sum of the agent figures of the session. | The usage sum of the agent figures of that row. |
| `total`       | The session usage.                                 | The cumulative usage of that row.               |

The usage lines are, when `ledger` is `"ok"`:

```text
usage:
own: <own>
tasks: <count> <noun> · <tasks>
total: <total>
```

`<own>`, `<tasks>`, and `<total>` being `<usage>` of [agent-tool.md, usage](agent-tool.md#usage),
of `own`, `tasks.usage`, and `total`; `<count>` being `tasks.count`, and `<noun>` `agent` when
it is 1, else `agents`. Otherwise they are the single line `usage: ledger unavailable`,
`usage: ledger busy`, or `usage: no ledger row`, for `ledger` `"unavailable"`, `"busy"`, and
`"missing"`.

### 2.1 Enabled models {#enabled-models}

The host's `enabledModels` setting is a list of model patterns that limits the models the host
offers for selection. On each call, `Session` MUST read it from the host's settings files for the
session's working directory, the project's file only when the session's project is trusted, a value
in the project's file replacing the global one. A scope set by the host's command line or changed
in the running session without being saved is not reported.

- When the setting is absent or an empty list, `enabledModels` MUST be `null`: every model is
  enabled.
- Otherwise it MUST be the `provider/id` of each configured model the host's own pattern resolution
  selects, without a thinking level, deduplicated, in that resolution's order: by pattern, then in
  inventory order within a pattern. A pattern that matches no model contributes none; when none
  matches, the list is `[]`, for which the host itself applies no scope.
- It is independent of model guidance: it can hold models that `models` omits.

A settings file that cannot be read or parsed contributes no value. When the value left after the
project's replaces the global one is not a list of strings, or the host's pattern resolution fails,
`enabledModels` MUST be `null`. `Session` MUST report each of these in the text content, one line
each, the unreadable files first, every run of white space in a line written as one space:

```text
enabledModels: settings not read: <file>: <error>
enabledModels: ignored: not a list of strings
enabledModels: not resolved: <error>
```

## 3. Session kind {#session-kind}

Every session is either a user session or an agent session:

- A **user session** is a main session for which the host reports a user interface (terminal mode
  or RPC mode). Its `sessionKind` is `"user"` and its `userInput` is `true`.
- An **agent session** is a child session ([agent-tool.md, child session](agent-tool.md#child-session), including a
  `Fleet` query child per [fleet-tool.md, action `query`](fleet-tool.md#query)), or a main session for which
  the host reports no user interface (print mode or JSON mode). Its `sessionKind` is `"agent"` and
  its `userInput` is `false`.

### 3.1 Environment variable {#environment-variable}

pi-dent MUST expose the invoking session's kind as `PI_DENT_SESSION_KIND`, with value `"user"` for
a user session and `"agent"` for an agent session:

- At a main session's `session_start`, pi-dent MUST set `PI_DENT_SESSION_KIND` in the process
  environment its tools inherit to the session's kind; at `session_shutdown`, pi-dent MUST unset
  it when it still holds that session's value.
- A child session's `PI_DENT_SESSION_KIND` MUST be `"agent"`, visible to the child's tools only,
  without mutating shared `process.env`; a child's tools MUST NOT see the dispatching session's
  value.

### 3.2 System prompt mode line {#prompt-mode}

Every session's system prompt MUST include its session mode line:

| Session kind  | Mode line                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user session  | `Session mode: user session (user input is available; run long-running or substantial tools with background: true and end your turn with no tool calls so you do not block user input — never call Task wait when you can simply end your turn, as notifications arrive automatically).`                                                                                                                |
| agent session | `Session mode: agent session (no user input is available; do not ask the user questions or wait for user confirmation — complete the task autonomously or report blockers in your final response; never call Task wait when you can simply end your turn, as ending your turn with no tool calls pauses the session until background tasks finish and delivers their notifications in your next turn).` |

For a main session, the mode line is the content of the `session_mode` prompt section
([main-session prompt sections](#prompt-sections)). For a child session, the mode line is the final
part of the child's system prompt, joined to any preceding text by `"\n\n"`
([agent-tool.md, child session](agent-tool.md#child-session)).

### 3.3 Main-session prompt sections {#prompt-sections}

The host builds a session's system prompt from prompt options that every `before_agent_start`
handler can change in place; among them is a map of custom sections, from a section name to its
content. The host renders each custom section with non-empty content as `<name>\n<content>\n</name>`,
after its own sections, and patches only the sections that changed since the previous request. A
handler that instead returns a replacement system prompt makes that text the whole prompt for the
rest of the run, and the host then renders no section, its own or another extension's.

On every `before_agent_start` of a main session, pi-dent MUST:

- write its contributions into the event's custom sections in place, removing each of the names below
  and then setting, in the order listed, each whose content is non-empty;
- return no replacement system prompt.

| Section name       | Content                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `available_skills` | The skill catalog lines, when the active tools include `Skill` ([skill-tool.md, binding and catalog injection](skill-tool.md#binding)); otherwise none.   |
| `plugins`          | The plugin context blocks ([plugin.md, plugin context](plugin.md#plugin-context)), joined by `"\n\n"`; none when no admitted plugin has a plugin context. |
| `session_mode`     | The mode line of the session's kind ([system prompt mode line](#prompt-mode)); none when the kind is not yet known.                                       |

The contents are computed once per run, at `before_agent_start`, and hold for every turn of that
run: a change to the active tools or the session kind during a run takes effect at the next run.
A section with no content is absent from the prompt. The position of these sections relative to
the host's own sections and to other extensions' sections is the host's.

## 4. Specification gaps {#gaps}

- Another extension that returns a replacement system prompt from `before_agent_start` discards
  the sections of [main-session prompt sections](#prompt-sections) for that run unless its
  replacement text includes them; pi-dent neither detects nor reports it.
