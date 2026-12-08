# Codemode default activation specification

This document specifies when pi-dent activates the host's `codemode` tool in a session it
loads in. The `codemode` tool itself, its modes, and the `codemode` and `defaultTools`
settings are the host's; pi-dent only turns the tool on when the host left it off by default.
Child sessions inherit `codemode` through the tool cap
([agent-tool.md, tools](agent-tool.md#tools)); this document adds no child-session rule.

## 1. Default activation {#default-activation}

The effective settings are the host's merged settings as its `getSettings()` returns them; the
extension reads them once at the `session_start` and reads no settings file itself. A key
counts as set when its value is not `undefined`; a host without `getSettings` sets neither
key.

At each `session_start` of the main session, the extension MUST add `codemode` to the
session's active tools (`setActiveTools`, preserving the order of the current active tools and
appending `codemode` last) when all of the following hold:

- The host has the `codemode` tool registered (`pi.getAllTools()` names it).
- `codemode` is not already active.
- The effective settings set no `defaultTools`.
- The effective settings set no `codemode.mode`.

When any condition fails, the extension MUST NOT change the active tools.

> Note (non-normative): a `defaultTools` or `codemode.mode` setting is the user's explicit
> choice; the host applies it, and pi-dent steps out of the way. Without either, the host
> registers `codemode` inactive, and pi-dent's default turns it on.

## 2. Specification gaps {#gaps}

- A tool selection made only on the command line (`--tools`, `--exclude-tools`, `--no-tools`)
  is invisible to the extension, so pi-dent cannot honor it here when the settings leave
  `codemode` to the default. Whether the host registers a `codemode` that such a selection leaves
  out is the host's, as it is for every extension tool ([bash-tool.md, suppression of the built-in tool](bash-tool.md#builtin-suppression));
  when it registers none, the first condition of [default activation](#default-activation) fails
  and no name is added. A user who selects tools on the command line and wants `codemode` off
  sets `defaultTools` or `codemode.mode`.
- Which settings files the host merges into what `getSettings()` returns — in particular
  whether it applies a project settings file whatever its project trust — is the host's
  decision, outside this specification; pi-dent applies whatever comes back.
- What a host settings file that fails to parse contributes to the merged settings, and
  whether the host reports the failure, is likewise the host's decision, outside this
  specification.
