# Task browser specification

This document specifies the task browser: the full-screen terminal UI listing the task tree of
the main session and showing one task's details. The task row is owned by
[task-registry.md](task-registry.md); the task tree by [task.md, task tree](task.md#task-tree).

## 1. Activation {#activation}

- The extension MUST register the task browser shortcut through the host `registerShortcut` API.
  The shortcut is the `taskBrowser.shortcut` configuration value ([configuration](#configuration)).
- The shortcut MUST open the task browser only when the session has an interactive terminal UI;
  otherwise it is a no-op. The shortcut toggles the task browser per
  [browser-navigation.md, browser stack](browser-navigation.md#browser-stack).
- The command `tasks` is specified in [slash-commands.md, `tasks`](slash-commands.md#tasks).
- The task browser MUST be shown through the host custom UI surface as an overlay covering the
  full terminal width and height. Its navigation keys are those of
  [browser-navigation.md, navigation keys](browser-navigation.md#navigation-keys), in addition to the keys of its pages.
- It opens on the list page ([list page](#list-page)) with the last row selected.
- Closing and reload behavior follows [browser-navigation.md, browser stack](browser-navigation.md#browser-stack).
- Execution MUST NOT depend on the task browser. Except for the kill key of [kill key](#kill-key), the
  browser MUST NOT `consume`, `cancel`, or otherwise mutate a task row.
- A failure of the browser's own refresh or tick MUST be shown once per opened browser through the
  host `notify` API at level `error`, with the text `pi-dent: task browser: <message>`.

### 1.1 Configuration {#configuration}

The root key `taskBrowser` of the configuration file ([config-file.md](config-file.md)) is an
object:

| Key        | Type    | Contract                                                                 |
| ---------- | ------- | ------------------------------------------------------------------------ |
| `shortcut` | string? | Host key identifier of the task browser shortcut. Default `shift+right`. |

A host key identifier is one key name, optionally preceded by modifier names joined by `+`. The
modifiers are `ctrl`, `shift`, `alt`, and `super`, each used at most once, in any order. A key name
is one of:

- a letter `a`–`z` or a digit `0`–`9`;
- a symbol key `` ` `` `-` `=` `[` `]` `\` `;` `'` `,` `.` `/` `!` `@` `#` `$` `%` `^` `&` `*`
  `(` `)` `_` `+` `|` `~` `{` `}` `:` `<` `>` `?`;
- a named key: `escape`, `esc`, `enter`, `return`, `tab`, `space`, `backspace`, `delete`, `insert`,
  `clear`, `home`, `end`, `pageUp`, `pageDown`, `up`, `down`, `left`, `right`, `f1` to `f12`.

Every name is compared exactly, including its letter case. Examples: `shift+right` (the default),
`ctrl+t`, `pageUp`, `+`, `ctrl+shift+p`.

A `taskBrowser` value that is not an object, or a `shortcut` that is not a non-empty string, MUST
produce one diagnostic and the default applies. A `shortcut` that is a non-empty string but not a
host key identifier MUST produce one diagnostic naming its layer file ([config-file.md, attribution](config-file.md#attribution)) and the default applies; its text is
`config: <file>: taskBrowser.shortcut must be a host key identifier; ignored`.

## 2. Common rendering {#common-rendering}

- Every page renders exactly the terminal height: one title line, the body, one key-hint line.
  A body shorter than its area is padded with empty lines; a longer one scrolls.
- Every line MUST be plain text colored only through the host theme, truncated to the render
  width, never wrapped, except the `Error` and `Task` lines of [`agent`](#agent-details), the `Command` lines of
  [`script`, `bash`, and `extension`](#script-bash), and the expanded content lines of [session events](#session-events), which are wrapped to the render
  width. ANSI escape sequences and control characters MUST be removed from every task-row and
  session-file value before rendering.
- `<time>` is a wall-clock time `HH:MM:SS` in the local zone ([billing.md, billing text](billing.md#billing-text)); `<datetime>` is `YYYY-MM-DD HH:MM:SS` in that zone.
- `<elapsed>` is the duration from `startedAt` to `settledAt` for a settled row, or to now
  while the row is `running`, in the format of [task.md, task tree widget](task.md#task-tree-widget).
- `<status>` color: `running` `accent`; `completed` `success`; `failed` `error`; `cancelled`
  `warning`; `interrupted` `warning`. `<time>` and `<elapsed>`: `muted`. `orphan`: `warning`.
- An open page MUST follow the refresh rule of [task-registry.md, registry changes](task-registry.md#registry-changes),
  and MUST NOT run a refresh timer while the task browser is closed.

## 3. List page {#list-page}

- The list page has a filter, `all` or `running`. It is `running` whenever the task browser opens,
  and it is kept while the details page is shown.
- Title line: `Tasks · <running> running · <total> total<filter>`, counting the members of the
  task tree under either filter; `<filter>` is empty under `all` and ` · running only` under
  `running`.
- Content: under `all`, every member of the task tree; under `running`, every member whose
  `status` is `running`. One row per task, depth-first, siblings in registration order; no
  settled result text is shown. With an empty content the body is the single line `(no tasks)`
  under `all` and `(no running tasks)` under `running`.
- Row format:
  `<prefix><time> · <elapsed> · <taskId> · <kind> · <delivery> · <status> · <label>`, with
  `orphan · ` inserted after `<delivery>` for an adopted task row and `<detail> · ` inserted
  before `<label>` when `<detail>` is non-empty, where `<time>` is `startedAt` and `<prefix>`,
  `<delivery>`, `<label>`, and `<detail>` are those of [task.md, task tree widget](task.md#task-tree-widget).
- Exactly one row is selected while the content is non-empty; the selected row MUST be rendered
  with the host theme's selection background. The selection follows its `taskId` across registry
  changes; when that row leaves the content, the row now at its index, else the last row, is selected; when the content becomes non-empty, the last row. The body MUST scroll to keep the selected row visible.

| Key                  | Action                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `up`, `k`            | Select the previous row.                                                                               |
| `down`, `j`          | Select the next row.                                                                                   |
| `pageUp`, `pageDown` | Move the selection by one body height.                                                                 |
| `home`, `end`        | Select the first, the last row.                                                                        |
| `g`, `G`             | The same as `home`, `end` ([browser-navigation.md, `g` and `G`](browser-navigation.md#home-end-keys)). |
| `enter`              | Open the details page ([details page](#details-page)) of the selected row.                             |
| `f`                  | Switch the filter between `all` and `running`.                                                         |
| `escape`, `q`        | Close the task browser.                                                                                |

`left`, `right`, `g`, and `G` are the navigation keys of
[browser-navigation.md, navigation keys](browser-navigation.md#navigation-keys) and [browser-navigation.md, `g` and `G`](browser-navigation.md#home-end-keys); on the list page `right` and
`enter` open the details page of the selected row.

A filter switch changes the content, and the selection follows it by the rule above: a selected
row that stays in the content stays selected.

Key-hint line: `↑↓ select · g/G top/bottom · f running/all · enter details · esc close`.

## 4. Details page {#details-page}

The details page renders one task row. It MUST keep rendering that row after the row leaves the
task tree.

- Title line: `Task <taskId> · <kind> · <status> · <elapsed>`.
- Body: the sections of the row's task kind ([`agent`](#agent-details), [`script`, `bash`, and `extension`](#script-bash)), in order, each headed by its
  name on a line of its own and separated from the next by one empty line. A field whose value
  is absent is omitted; a section with no line renders `(none)`.
- `escape`, `backspace`, and `q` return to the list page; its selection is the one [list page](#list-page)'s rule gives after the registry changes made while the details page was shown.

### 4.1 `agent` {#agent-details}

| Section  | Lines                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Agent`  | One `<name>: <value>` line per field, in the order of the table below.                                                                            |
| `Error`  | Only for a `failed` row with a `result`: the row's `result`, one line per text line, each wrapped to the render width.                            |
| `Task`   | The row's `task`: every line of its text, each wrapped to the render width; a tab is rendered as 2 spaces. No line is dropped and none is capped. |
| `Events` | The session events of the row's `sessionPath` ([session events](#session-events)).                                                                |

| `<name>`   | `<value>`                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `agent`    | The row's `agent`.                                                                              |
| `model`    | The row's `model`.                                                                              |
| `delivery` | `<delivery>`, followed by ` · orphan` for an adopted task row.                                  |
| `started`  | `<datetime>` of `startedAt`.                                                                    |
| `settled`  | `<datetime>` of `settledAt`.                                                                    |
| `usage`    | `<usage>` of the row's `usage` ([agent-tool.md, usage](agent-tool.md#usage)).                   |
| `session`  | The row's `sessionPath`, shown per [agent-tool.md, child session](agent-tool.md#child-session). |
| `result`   | The row's `resultPath`, shown the same way.                                                     |

The `Error` and `Task` lines are shown per [agent-tool.md, child session](agent-tool.md#child-session).

Exactly one session event is selected while there is any; its line MUST be rendered with the
host theme's selection background. Whenever the selection or the expansion of a session event
changes, the body MUST scroll the least needed to make the selected session event's line visible
and, below it, as many of its expanded content lines as fit the body area; the scroll position
MUST NOT move except through the keys below. With no session event, the scroll keys of [`script`, `bash`, and `extension`](#script-bash) apply, `left` and the kill key keep their
behaviour and the key-hint line is the one of the table below, and `enter`, `space`, `right`, `e`, and `c` do
nothing.
The page opens with the last session event selected; while the last one is selected, an appended
session event becomes the selected one, otherwise the selection MUST NOT move.

| Key                  | Action                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `up`, `k`            | Scroll the body up one line while the selected session event's line is above the body area; otherwise select the previous session event; on the first, scroll the body up one line. |
| `down`, `j`          | Scroll the body down one line while the selected session event's last expanded content line is below the body area; otherwise select the next session event.                        |
| `pageUp`, `pageDown` | Move the selection by one page, per the paging rule below.                                                                                                                          |
| `home`, `end`        | Scroll the body to its first line and select the first session event; select the last.                                                                                              |
| `g`, `G`             | The same as `home`, `end`.                                                                                                                                                          |
| `enter`, `space`     | Toggle the selected session event between collapsed and expanded.                                                                                                                   |
| `right`              | Expand the selected session event.                                                                                                                                                  |
| `left`               | Return to the list page, equal to `escape`.                                                                                                                                         |
| `e`, `c`             | Expand, collapse every session event.                                                                                                                                               |
| `ctrl+k`             | Kill the shown task, per [kill key](#kill-key).                                                                                                                                     |

Paging rule: the page size P is the number of body lines shown, the page height less the
title and key-hint lines, and at least 1. Let `h` be the body line of the selected event's
collapsed line, counted from the first body line over all sections (the wrapped `Task` lines included),
and `T` be `h - P` for `pageUp` and `h + P` for
`pageDown`; the body scroll position does not enter `T`. The selected event becomes the last event
whose collapsed line is at or before `T`; when no event's line is at or before `T`, the first event
becomes selected. Paging never selects past either end. The body then scrolls as [`agent`](#agent-details) requires
for a changed selection.

Key-hint line, per the state of the kill key ([kill key](#kill-key)):

| State                     | Key-hint line                                                                  |
| ------------------------- | ------------------------------------------------------------------------------ |
| kill key applies, unarmed | `↑↓ select · g/G top/bottom · enter expand · e/c all · ctrl+k kill · esc back` |
| kill key armed            | `↑↓ select · enter expand · e/c all · ctrl+k again to confirm kill · esc back` |
| otherwise                 | `↑↓ select · g/G top/bottom · enter expand · e/c all · esc back`               |

The armed line has no `g/G top/bottom` segment, so that every key-hint line of the task browser
fits 80 columns.

### 4.2 `script`, `bash`, and `extension` {#script-bash}

| Section                                                               | Lines                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Script`; `Bash` for a `bash` row; `Extension` for an `extension` row | `label: <label>`, `<label>` being the row's display label ([task-registry.md, task row](task-registry.md#task-row)); for an `extension` row, then `extension: <extension>`, `key: <key>`, and `counts: <counts>`, from the row's fields of those names, `<counts>` being each count as `<name> <value>` in the counts' key order, separated by a space, `·`, and a space, `<value>` the number's ECMAScript string form, the `key` and `counts` lines absent while the row has no such field; then the `delivery`, `started`, `settled`, and `result` lines of [`agent`](#agent-details). |
| `Command`                                                             | Only for a `bash` row: the row's `command`, one line per text line, each wrapped to the render width; a tab is rendered as 2 spaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Code`                                                                | Only for a `script` row whose `code` is not empty: the row's `code`, one line per text line, each wrapped to the render width; a tab is rendered as 2 spaces. Each line is syntax-highlighted as TypeScript through the highlighter the extension instance passes to the browser; where it provides none, the lines are plain.                                                                                                                                                                                                                                                            |
| `Output`                                                              | The task's output as it arrives: the `line` of each progress projection entry, in append order ([script-tool.md, timeout and delivery](script-tool.md#timeout-delivery); [bash-tool.md, output capture](bash-tool.md#output-capture); [extension-task-api.md, progress](extension-task-api.md#progress)).                                                                                                                                                                                                                                                                                 |

The `Command` lines are shown per [agent-tool.md, child session](agent-tool.md#child-session). The `Code` lines
are shown the same way.

| Key                    | Action                                          |
| ---------------------- | ----------------------------------------------- |
| `up`, `k`, `down`, `j` | Scroll the body by one line.                    |
| `pageUp`, `pageDown`   | Scroll the body by one body height.             |
| `home`, `end`          | Scroll to the top, the bottom.                  |
| `g`, `G`               | The same as `home`, `end`.                      |
| `ctrl+k`               | Kill the shown task, per [kill key](#kill-key). |
| `left`                 | Return to the list page, equal to `escape`.     |

While the body is scrolled to the bottom, appended lines MUST keep it at the bottom; otherwise
the scroll position MUST NOT move. The page opens scrolled to the bottom.

Key-hint line, per the state of the kill key ([kill key](#kill-key)):

| State                     | Key-hint line                                                          |
| ------------------------- | ---------------------------------------------------------------------- |
| kill key applies, unarmed | `↑↓ scroll · g/G top/bottom · ctrl+k kill · esc back`                  |
| kill key armed            | `↑↓ scroll · g/G top/bottom · ctrl+k again to confirm kill · esc back` |
| otherwise                 | `↑↓ scroll · g/G top/bottom · esc back`                                |

### 4.3 Session events {#session-events}

The session events of a session file are derived from its lines in file order. A line is a
session entry ([session-transcript.md, reading](session-transcript.md#reading)) when it is a JSON object with a
string `type`; a line that is not, an entry of `type` `session`, and an entry whose `timestamp` is
not a date-time ([schedule-tool.md, time values](schedule-tool.md#time-values)) yield no session event, and no
failure is reported for any of them. Each remaining entry yields:

| Entry                                         | Session events                   | `<kind>`            | `<summary>`                        | Expanded content                         |
| --------------------------------------------- | -------------------------------- | ------------------- | ---------------------------------- | ---------------------------------------- |
| `type` `message`, `message.role` `assistant`  | One per `message.content` block: |                     |                                    |                                          |
| — block `type` `text`                         |                                  | `assistant`         | First non-empty line of `text`     | `text`                                   |
| — block `type` `thinking`                     |                                  | `thinking`          | First non-empty line of `thinking` | `thinking`                               |
| — block `type` `toolCall`                     |                                  | `call <name>`       | `arguments` as single-line JSON    | `arguments` as JSON indented by 2 spaces |
| — any other block                             |                                  | `<block type>`      | Empty                              | The block as JSON indented by 2 spaces   |
| `type` `message`, `message.role` `toolResult` | One                              | `result <toolName>` | First non-empty line of the text   | The text                                 |
| `type` `message`, any other `message.role`    | One                              | `<role>`            | First non-empty line of the text   | The text                                 |
| Any other `type`                              | One                              | `<type>`            | Empty                              | The entry as JSON indented by 2 spaces   |

- An assistant `message.content` that is a string is one `text` block; a `message` without a
  string `role` has `<kind>` `message`.
- A `text` or `thinking` block whose `text` or `thinking` is empty or only whitespace yields no
  session event; the block index of the other blocks is unchanged.
- The text of a message is its `content` when a string, else its `text` blocks joined by line
  breaks, every other block contributing the line `[<block type>]`. Unlike the content text
  ([session-transcript.md, transcript items](session-transcript.md#transcript-items)), which gives an image its
  placeholder and leaves every other element out, it keeps every block in place.
- A collapsed session event is one line: `<mark> <time> <kind> · <summary>`, `<time>` the
  entry's `time` ([session-transcript.md, transcript items](session-transcript.md#transcript-items)) in the `<time>`
  format of [common rendering](#common-rendering), ` · <summary>` omitted when `<summary>` is empty;
  `<mark>` is `▸` collapsed, `▾` expanded. `<kind>`: `accent`; `error` for a `toolResult` with `isError` `true`.
- An expanded session event is its collapsed line followed by its expanded content, each line
  indented by 2 columns and wrapped to the render width;
  a tab is rendered as 2 spaces; empty content renders `(empty)`. At most 200 wrapped content lines are rendered, followed by
  `… <n> more lines` when lines are dropped.
- Session events are collapsed when first read. Expansion state belongs to the open details
  page and is keyed by entry position and block index.
- The session file MUST be read when the details page opens and re-read, while the row is `running`, once per 1000 ms and on no other occasion, and once at its settlement. A read failure or an
  absent `sessionPath` yields no session events, and no failure is reported for it. The task
  browser MUST NOT write a session file.

### 4.4 Kill key {#kill-key}

The kill key of every details page is `ctrl+k`.

- At the time of a press, the key applies to the shown row exactly while the row is `running`
  and a task registry that holds it is reachable from the main session's task registry through the task
  tree ([task.md, task tree](task.md#task-tree)): the session's own registry, or the registry of a child
  session at any depth, through the attached `children` registries
  ([task-registry.md, nesting](task-registry.md#nesting)).
- A task the browser cannot reach MUST NOT be killed from it: a `Fleet` query dispatch's row
  ([task-registry.md, ownership](task-registry.md#ownership)) is in no task tree ([task.md, task tree](task.md#task-tree)),
  so no page shows it and the key never applies to it.
- For a row the key does not apply to, a press MUST do nothing, and the key-hint line MUST NOT
  carry the segment ([`agent`](#agent-details) and [`script`, `bash`, and `extension`](#script-bash)).
- The first press on a row the key applies to MUST arm the key without cancelling anything; the
  key-hint line then carries the confirming segment. The next press MUST cancel the row in the
  registry that holds it, as a browser kill ([task-registry.md, operations](task-registry.md#operations)), and
  disarm the key. A browser kill is the cancel
  performed by the kill key's confirming press. A browser kill MUST NOT `consume` the row
  ([task-registry.md, cohorts and completion notification](task-registry.md#cohorts)): the settlement is delivered as any other
  settled task of the row's delivery mode is — a completion notification for a background row,
  the tool result of the call for a foreground row. For a `bash` or `script` row the result text
  names the browser kill ([bash-tool.md, result contract](bash-tool.md#result-contract);
  [script-tool.md, result contract](script-tool.md#result-contract)); an `agent` row's result text is the cancellation
  result of [agent-tool.md, result contract](agent-tool.md#result-contract), unchanged; an `extension`
  row's is its extension job's, whose abort reason names the first cancel of the job
  ([extension-task-api.md, cancellation and stop grace](extension-task-api.md#cancellation)). Any other key MUST disarm it
  and be handled per its own rule. Arming also ends when the page is left and when the shown row
  settles.
- After the cancelling press, the page MUST show the row's new status through the refresh rule
  of [common rendering](#common-rendering), with no further key press.

## 5. Specification gaps {#gaps}

- The marker, if any, and the handling of wide characters when a line is truncated to the render
  width are the terminal toolkit's.
- The session file entry and message schemas beyond the fields named in [session events](#session-events) are the
  host's and unspecified.
- A `shortcut` that is a host key identifier but collides with a host key binding, or names a key
  the terminal never sends, is unspecified.
- A terminal that reports `ctrl+k` as `ctrl+shift+k`, or does not report it, leaves the kill key
  unreachable; the host input layer decides what a page receives.
