# pi-dent

A generic coding agent, built as a pi extension. Its consumer is the pi host, which loads `index.ts`.

This repository follows the dev repo standard.

## Read first

| Document                            | Holds, and when to read it                                                                                                                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/pi-extension-repo.md`         | Pi extension specifics: `file:` links into the pinned pi release, release-age exclusions, `pi.extensions`, jiti loading. Read before changing `package.json` dependencies or `pi.extensions`.                             |
| `docs/development.md`               | How UI extensions load, the UI surfaces they get, reference code, how releases publish. Read before touching extensions or widgets, or releasing.                                                                         |
| `docs/concepts.md`                  | Non-normative map of how the key terms relate. Read before renaming or relating key terms; the specs decide.                                                                                                              |
| `docs/search.md`                    | Non-normative notes on how `SessionSearch` is built, why, and what it costs. Read before changing search.                                                                                                                 |
| `docs/script-sandboxing.md`         | The sandboxing research for the `Script` tool: options ruled out, the QuickJS-in-WASM recommendation, the engine gaps to verify, the Deno fallback. Read before speccing or changing the `Script` tool's execution model. |
| pi-dent-markdown `docs/markdown.md` | The `Markdown` tool's parser, the micromark pin, and how to lift it. Read before changing `Markdown`.                                                                                                                     |

## Commands

```sh
pnpm check            # the done-set: typecheck, lint, fmt:check, then test
pnpm test             # node --import "$PWD/lib/strip-types-hook.mjs" --test --test-timeout=30000 test/
pnpm test:perf        # the time bounds in perf/, outside check: run when changing SessionSearch and before a release
pnpm typecheck        # tsc --noEmit
pnpm lint             # the anti-slop checks
pnpm clones:semantic  # advisory, outside lint: functions doing the same thing, written differently
pnpm fmt              # oxfmt . (rewrites files, Markdown included)
pnpm fmt:check        # oxfmt --check .
codegraph sync        # refresh the CodeGraph index; run after committing
pi -ne -e ./          # run the agent with this repository's extensions only
```

What each anti-slop check catches, and where its accepted debt lives:
[Anti-slop checks](docs/development.md#anti-slop-checks).

## Rules

- A comment in source is a spec citation, a `Why:` reason no spec states, or a tool directive
  (`dev:cite-specs`, Comments in code); `pnpm sg` enforces it. An ast-grep rule's message ends
  with the doc and section that hold its rule.
- pi-dent owns its identifiers ([specs/AGENTS.md](specs/AGENTS.md)).
- One host: the pi extension. No embedded-host concepts.
- The entry is `index.ts`, the first row of [package.md, entry list](specs/package.md#entry-list).
- Commit no absolute home path or user name: write `<absolute path of …>`. Only `package.json`'s
  publishing fields name the owner's account; `test/repo/no-personal-paths.test.ts` enforces it.
- pi-dent does not know who embeds or uses it. Name no application, product, project, person or
  machine that consumes it, nor where its requests came from, in code, comments, specs, docs,
  tests, terms, commit messages or branch names. Describe what a consumer needs as a generic
  contract ("a key owned by the host application", "an embedding host's bridge"); one that has
  no generic reading belongs in that consumer, not here.
- Published to npm, so package.json is not private: one of the two accepted dev audit findings.
- `scripts.test` loads `lib/strip-types-hook.mjs`: the other accepted dev audit finding. Tests load
  sibling packages' TypeScript from `node_modules`, where Node refuses to strip types
  ([package.md, installation](specs/package.md#installation)).
