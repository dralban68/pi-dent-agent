# pi-dent specifications

Write and review specs per the `dev:writing-specs` skill. An implementation conforms when it
satisfies every MUST and MUST NOT. This file holds pi-dent's spec list and differences.

## Specs

Each file is `<name>.md`; a tool spec (`<name>-tool.md`) links its resource spec for the shape.

- Dispatch: `agent`, `agent-tool`
- Tasks: `task`, `task-record`, `task-registry`, `task-ledger`, `task-browser`, `task-tool`,
  `extension-task-api`
- Sessions: `session-store`, `session-index`, `session-transcript`, `session-tool`
- Skills and plugins: `skill`, `skill-tool`, `plugin`, `plugin-tool`, `plugin-ui`, `plugin-state`, `package`
- Tools: `bash-tool`, `codemode`, `script-tool`, `search-tool`, `fleet-tool`, `schedule-tool`,
  `ask-user-question-tool`, `tool-name-repair`
- Other: `tool-card`, `footer`, `slash-commands`, `browser-navigation`, `model-string`, `model-guidance`, `billing`
- Configuration: `config-file`

## Differences

- Identifiers are pi-dent's own: `pi-dent.conf`, the pi-dent directory (`~/.pi/pi-dent/` by default,
  [config-file.md, pi-dent directory](config-file.md#pi-dent-dir)), `PI_DENT_*`.
- Every root configuration key is listed in [config-file.md, format](config-file.md#format), which
  also owns the unknown-key policy; the spec the key's row names defines its value.
- A length in characters counts UTF-16 code units unless the spec names another unit; a duration
  in whole seconds rounds down.
- Whitespace is every character the ECMAScript pattern `\s` matches.
- A failure pi-dent makes that a program receives (a rejected promise, a thrown `Error`, an error
  object in an API answer) carries a `code`, a lowercase kebab-case string its spec lists; its
  `message` is for people. An error pi-dent passes on from another party (the operating system, a
  tool, a model provider) keeps the `code` it has, or none. Text that only a person or a model
  reads (a notification, a diagnostic, a tool result's text) carries none; a tool result carries a
  `details.code` only where its tool spec lists one. A failure a spec has not yet coded this way
  is listed in that spec's gaps.
- Lexicographic order compares strings by UTF-16 code unit, and an order a spec states without a
  collation is lexicographic, unless the spec names another collation.
- A tool spec also registers `renderShell` where set.
- Nothing-silent exemption: a spec may leave a skip or failure unreported when its text says so
  outright ("no failure is reported", "without a diagnostic") and the case is: a malformed or
  unreadable line, record or file met while scanning stored data (session files, task records, the
  session index); a failed side write that does not carry the result (task record, output file,
  session temporary folder, agent directory); a failed widget update, host `notify` call, or
  periodic feed, sweep or prune; a host `setStatus` call that throws at a schedule check; a billing
  query outcome; a wrong-typed optional manifest or frontmatter field; a plugin command whose
  frontmatter fails to parse, registered without a description, and a plugin file decoded with
  `U+FFFD` in place of an invalid UTF-8 sequence; a plugin `scripts` listing that leaves out a
  dangling symbolic link or a name containing `\`; a plugin state watch read that fails with no
  `onError` given; a plugin state watch listener's exception with no `onError` given
  ([plugin-state.md, watching](plugin-state.md#watching)); a dangling symbolic link, an invalid basename, or an unreadable or uncontained
  plugin command file in discovery; a bounded buffer dropping its oldest entries; a request field
  of the extension task API that its spec does not name
  ([extension-task-api.md, channel](extension-task-api.md#channel)); text that reaches a job
  worker's standard streams past the bootstrap's capture
  ([extension-task-api.md, job worker](extension-task-api.md#worker)).
- `../docs/concepts.md` is non-normative; a change to a key term or its relationships updates it.

## Terms

The term registry is `../.pi/pi-dent/terms.yaml`, kept with the `Terms` tool.
