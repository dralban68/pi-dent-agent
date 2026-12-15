# Development: extensions and widgets

How UI extensions load and get built in this repo. Reference pi docs live under
`~/.pi/agent/install/releases/<ver>/node_modules/@earendil-works/pi-coding-agent/docs/`
(`extensions.md`, `tui.md`).

## How extensions load

pi is launched as `pi -ne -e ./`:

- `-ne` (`--no-extensions`) disables all discovery — `~/.pi/agent/extensions/`
  and project-local `.pi/extensions/` are **not** scanned automatically.
- `-e ./` loads the extensions of `package.json` → `pi.extensions`: the entry list of
  [specs/package.md, entry list](../specs/package.md#entry-list). The manifest MUST declare exactly
  those entries, in listed order ([specs/package.md, package manifest](../specs/package.md#package-manifest)).

To add an extension: change [specs/package.md, entry list](../specs/package.md#entry-list) first,
then create the file and add its path to `pi.extensions` in the listed order; restart pi. Verify
with `pnpm typecheck`.

## UI surfaces (via `ctx.ui`)

| Surface                  | Call                                                 | Placement                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sticky widget            | `setWidget(id, string[] \| undefined)`               | Above the editor — renders **above the working row**; pass `undefined` to clear                                                                                                                         |
| Widget, custom placement | `setWidget(id, lines, { placement: "belowEditor" })` | Below the editor                                                                                                                                                                                        |
| Overlay screen           | `custom(factory, { overlay: true, overlayOptions })` | Fullscreen/anchored overlay; factory `(tui, theme, keybindings, done)` returns a pi-tui component; `done()` closes                                                                                      |
| Command                  | `pi.registerCommand(name, { description, handler })` | Shows in `/` command list                                                                                                                                                                               |
| Notification             | `notify(message, "info" \| "warning" \| "error")`    | Toast above editor                                                                                                                                                                                      |
| Footer status            | `setStatus(id, text)`                                | Bottom-most footer line, below the model line — avoid; use a widget instead, except the schedule status line ([schedule-tool.md, schedule status line](../specs/schedule-tool.md#schedule-status-line)) |

Component contract (pi-tui): `render(width): string[]` (cache by width),
`invalidate()` (drop cache), `handleInput(data)` (consume keys), optional
`Focusable`. Live UI = `setInterval` → mutate state → `invalidate()` +
`tui.requestRender()`; clear the interval before `done()`. Guard the above with
`ctx.hasUI`; check `ctx.mode` per the surface's spec, since several surfaces are required in `rpc`
mode too ([specs/slash-commands.md, `recap`](../specs/slash-commands.md#recap),
[specs/plugin-ui.md, registration and gating](../specs/plugin-ui.md#registration-gating),
[specs/ask-user-question-tool.md, dialog sequence](../specs/ask-user-question-tool.md#dialog-sequence)).

## Reference example

A live tree of background/nested agents (one file demonstrating every surface
above) is a good template: scan `<session>.agents/` for session files, show a
sticky widget while agents run, add a `/`-command overlay browser, and start /
clear on `session_start` / `session_shutdown`.

## Conventions

- TypeScript ESM, same imports as the host: `@earendil-works/pi-coding-agent`
  for types/API, `@earendil-works/pi-tui` for components (`truncateToWidth`,
  `matchesKey`, ...).
- One concern per extension file; keep code the host does not load out of `lib/`
  unless it is spec'd pi-dent behavior (spec change first).

## Anti-slop checks

`pnpm lint` runs the checks that keep machine-written code from rotting. Read this before adding a
suppression or a baseline entry. `wt merge` runs `pnpm lint && pnpm fmt:check` first and refuses a
branch that fails them.

| Check                   | Catches                                                                                                                                                                                                                                                                                                              | Accepted debt                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oxlint --type-aware .` | `any`, `as`, `!`, an unused name, a floating promise, an unhandled `switch` case, a file or function past its cap                                                                                                                                                                                                    | a per-file `max-lines` cap in `.oxlintrc.json` at the file's current size, and `// oxlint-disable-next-line <rule> -- <reason>` on the line before the finding |
| `pnpm check:decoration` | emoji in source and docs                                                                                                                                                                                                                                                                                             | `ALLOWED` in `scripts/check-decoration.ts`                                                                                                                     |
| `pnpm knip:gate`        | an unused file, export or dependency                                                                                                                                                                                                                                                                                 | `.knip-suppressions.json`                                                                                                                                      |
| `pnpm clones`           | a copy-paste clone in `lib/`, `scripts/` or `index.ts`                                                                                                                                                                                                                                                               | `.jscpd-baseline.json`                                                                                                                                         |
| `pnpm sg`               | a swallowed failure: an empty `catch`, a `catch` whose only statement is a bare or literal `return` or a `continue`, an empty rejection handler; a comment that is no spec citation, `Why:` reason or tool directive; a rule message naming no doc; an uncoded `Error` in a module whose failures a program receives | `// ast-grep-ignore: <rule> -- <reason>` comments                                                                                                              |
| `pnpm sg:test`          | the ast-grep rules themselves                                                                                                                                                                                                                                                                                        | `rules/ast-grep-tests/`                                                                                                                                        |

`pnpm clones:semantic` pairs functions that do the same thing written differently. It is advisory,
outside `pnpm lint`, and fails on nothing.

Accepted debt only shrinks: an entry that no longer matches anything fails the check that holds it
(`pnpm check:decoration`, `knip --check-suppressions`, `scripts/check-clones.ts`, ast-grep's
unused-suppression report, oxlint's unused-directive report). Two kinds of debt do not shrink by
themselves: a per-file `max-lines` cap, which a shrinking file keeps, so lower it by hand; and a
function under an `oxlint-disable-next-line max-lines-per-function` directive, which has no size
limit at all, so split it rather than add to it. Accept debt only after
reading what it would hold: `pnpm exec knip --suppress-all` rewrites `.knip-suppressions.json`,
`pnpm exec jscpd --config .jscpd.json --update-baseline` rewrites `.jscpd-baseline.json`. A comment
added inside a baselined clone changes its fingerprint; rebaseline that pair in the same commit.

A suppression reason names the spec section that says outright that no failure is reported, or the
concrete reason none is needed. `unreported failure: to fix` marks a known silent failure:
`rg 'unreported failure: to fix' index.ts lib` lists them.

The silent-failure rules do not see: a lone `return void 0`, `return -1` or `return (null)`; a
non-empty `return [x]` or `return { a: 1 }`; any interpolated template, even one without the error; a lone `break`; a silent `return` nested in an `if` or
`switch` inside the `catch`; `async` handlers, handlers returning other literals, named no-op
handlers such as `.catch(noop)`, paren-less `.then` handlers and `.finally`. Review catches what
they miss.

## Releasing

- npm is published by pushing to `main`: `.github/workflows/publish.yml` runs `pnpm check`, then
  publishes with provenance. Never run `npm publish` or `pnpm publish` by hand, and never
  bump `package.json`'s version in a commit.
- When the `package.json` version is already on npm, the workflow bumps the patch version
  itself, publishes, and pushes a `release: pi-dent-agent@<version>` commit to `main`. `git pull`
  before the next commit to pick it up.
- Watch the run with `gh run watch`; the registry can take a few minutes to show the version
  (`npm view pi-dent-agent version --prefer-online`).
- Watch it in one background `Bash` task that does all three waits in order, so a slow step or a
  failure is reported instead of stalling the session:
  1. `gh run watch <run-id> --exit-status` — the run itself. It takes about 5 minutes.
  2. `npm view pi-dent-agent version --prefer-online`, in a loop of up to 20 minutes, 30 s apart,
     until the version changes. npm lags behind the run: past releases took 20–30 minutes.
     The stale registry is not a failure; keep waiting.
  3. `git pull --rebase`, then report the new version and the `release:` commit.
  - Never conclude "staged" or "vanished" from a missing version alone: check the run's log
    (`gh run view <run-id> --log | rg "staged|npm notice"`) first. "Your package is being
    processed" means keep waiting; `is staged on npm and waits for approval` means the owner
    approves (`npm stage list pi-dent-agent`).
- `pnpm check` inside the run can fail on a machine-timeout: a test hitting its 30 s limit while
  the same suite passes locally. Rerun the run (`gh run rerun <run-id>`) once before treating the
  failure as real; when the same test times out again, fix it in a new worktree. A test that is
  slow only on CI often depends on `PI_DENT_SESSION_DIR`, which a pi session sets and CI does
  not: reproduce by running the test file under `env -u PI_DENT_SESSION_DIR`.
- npm may stage the publish instead of releasing it: the run then ends with the warning
  `<name>@<version> is staged on npm and waits for approval`. The owner approves it
  (`npm stage list pi-dent-agent`, logged in as the package owner); only then does `npm view`
  show it. Staging only happens to token-authenticated publishes: npm restricts tokens that
  bypass 2FA.
- A staged version can also vanish: `npm stage list` then says there are none, and `npm view`
  never shows the version. Re-run the publish (`gh workflow run publish`); the fresh attempt
  usually releases directly.
- The publish step passes no npm token on purpose: with none configured, npm authenticates the
  publish through trusted publishing (OIDC), configured on npmjs.com for this repo and workflow,
  and releases directly. Passing `NODE_AUTH_TOKEN` again would put publishes back on the
  restricted-token path.
