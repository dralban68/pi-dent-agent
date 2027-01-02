# A sample `pi-dent.conf`

A sample touching every root key; read it when writing yours. The format and the table of root
keys are in [specs/config-file.md, format](../specs/config-file.md#format); the layer paths are in
[specs/config-file.md, layers](../specs/config-file.md#layers) (the global layer lies in the pi-dent
directory: `PI_DENT_DIR` when it contains a non-whitespace character, else `~/.pi/pi-dent`,
[specs/config-file.md, pi-dent directory](../specs/config-file.md#pi-dent-dir)), their merge order in
[specs/config-file.md, merge](../specs/config-file.md#merge), and the diagnostics and the `${…}`
substitution in [specs/config-file.md, diagnostics](../specs/config-file.md#diagnostics) and
[specs/config-file.md, value substitution](../specs/config-file.md#value-substitution).

```jsonc
// ~/.pi/pi-dent/pi-dent.conf ($PI_DENT_DIR/pi-dent.conf when it contains a non-whitespace character) — the global layer; machine-wide values.
// JSONC: comments and trailing commas allowed. The root must be an object.
{
  // Named classes usable inside any model string ("fast", "fast:high").
  // A value is a concrete provider-qualified model, never a class (no chaining).
  // "fallback" is a reserved class name (specs/model-string.md#fallback).
  "modelClasses": {
    "fast": "deepseek/deepseek-flash",
    "review": { "provider": "anthropic", "id": "claude-opus-5-5", "thinking": "high" },
  },

  // Which model to dispatch to when, and rules injected into matching sessions
  // (specs/model-guidance.md#configuration). Keys are concrete provider/id strings,
  // with an optional thinking level; a keyed level guides that level only.
  "modelGuidance": {
    "models": {
      "deepseek/deepseek-flash": { "when": "well-specified implementation and tests" },
      "anthropic/claude-opus-5-5:high": { "when": "design and code review" },
    },
    "rules": [{ "match": "flash|haiku", "rule": "verify its output before relying on it" }],
    // "billing": false disables usage billing (specs/billing.md).
  },

  // Liveness deadlines for an Agent dispatch, in milliseconds, 0–2147483647;
  // 0 disables. Environment PI_DENT_AGENT_IDLE_TIMEOUT_MS and
  // PI_DENT_AGENT_ABSOLUTE_TIMEOUT_MS override these (specs/agent-tool.md#child-session).
  "agentLiveness": { "idleTimeoutMs": 600000, "absoluteTimeoutMs": 3600000 },

  // Prompt overrides for entries of the agent catalog, by name or
  // "namespace:name" (specs/agent.md#agents-override).
  "agents": {
    "reviewer": { "prompt": "Review the change and report only real defects." },
  },

  // Plugin directories; a relative path resolves against the directory of the
  // layer file that declares it (specs/plugin.md#discovery).
  "plugins": {
    "site": { "path": "./tools/site" },
  },

  // The key that opens the task browser; default "shift+right"
  // (specs/task-browser.md#configuration).
  "taskBrowser": { "shortcut": "ctrl+t" },

  // Whether pi-dent draws the footer; default true (specs/footer.md#configuration).
  "footer": { "enabled": true },

  // The model /recap uses; a model string (specs/model-string.md#grammar, specs/model-string.md#components).
  "recapModel": "zai/glm-5.3-flash",

  // The Script tool's options; `tools.allow` lists the tools a script may call, default ["*"]
  // (specs/script-tool.md#configuration).
  "script": { "tools": { "allow": ["*"] } },

  // Tools pi-dent removes and blocks, by exact case-sensitive name: pi built-ins, pi-dent's tools,
  // other extensions' tools. A project list replaces the global one; [] clears it
  // (specs/config-file.md#disabled-tools).
  "tools": { "disabled": ["write"] },

  // Legacy key owned by the host application that embeds pi-dent; pi-dent accepts it and ignores
  // its contents (specs/config-file.md#format).
  "browser": {},

  // The host application's search settings, such as its embedding backend; pi-dent accepts the
  // key and ignores its contents (specs/config-file.md#format).
  "search": { "embedding": { "provider": "model2vec" } },

  // The terms extension's settings (pi-dent-terms, specs/terms-tool.md, Section 4.2).
  "terms": { "checkAfterEdit": true },

  // The web extension's settings (pi-dent-web-fetch, specs/web-fetch.md, Section 8).
  // `reformatModel` is the model a WebFetch `action: "reformat"` call uses; reformat runs only on
  // that explicit call, as an extension task. `cache` is "project" (default, <cwd>/.pi/web-cache),
  // "session" or a folder; PI_DENT_WEB_CACHE_DIR overrides it. `userAgents`, read only from this
  // global layer, replaces the whole User-Agent for a host and its subdomains, to declare a contact
  // to a site that asks for one.
  "web": {
    "reformatModel": "fast",
    "cache": ".cache",
    "userAgents": { "sec.gov": "example-research jane@example.com" },
  },

  // The search extension's settings (pi-dent-web-search, specs/web-search.md, Section 7). `exa`,
  // `perplexity`, `brave` and `google` each take one of `apiKey`, `apiKeyFile` and `apiKeyCommand`,
  // never two in one file. `apiKeyFile` is the absolute path of a file that holds only the key, read
  // on every call. `apiKeyCommand`, accepted only in this global layer, is the absolute path of a
  // program, then its arguments, run without a shell on every call; it prints only the key. Keys
  // fall back to EXA_API_KEY, PERPLEXITY_API_KEY, BRAVE_API_KEY and GEMINI_API_KEY. `custom` is an
  // Exa-compatible endpoint: an https `baseUrl` plus `bearerToken` or `bearerTokenFile` (read on every
  // call), set in the same file as `baseUrl`; `auto` skips it until it is configured.
  "webSearch": {
    "backend": "auto",
    "order": ["custom", "exa", "perplexity", "brave", "google", "duckduckgo"],
    "exa": { "apiKeyFile": "/etc/pi-dent/exa.key" },
    "brave": {
      "apiKeyCommand": ["/usr/bin/security", "find-generic-password", "-s", "brave", "-w"],
    },
    "custom": { "baseUrl": "https://search.example.com", "bearerToken": "${env.SEARCH_TOKEN}" },
  },

  // The office extension's settings; pi-dent accepts this key without validating it
  // (owned by the pi-dent-office package).
  "office": {},
}
```

A value can use `${env.NAME}` for an environment variable and `${project.root}` for the working
directory of the boot read; `$$` writes a literal `$`. An undefined variable produces a
diagnostic and the value is absent, so a lower layer's value can stand in
([config-file.md, value substitution](../specs/config-file.md#value-substitution)).

`<repo>/.pi/pi-dent/pi-dent.conf` is the project layer and wins every conflict; put what only one
repository needs there, and keep the rest here. The layer directories also hold `agents/` and
`skills/` folders. The boot's diagnostics appear once, at boot, as `pi-dent: …` notifications; a
late read — the one behind a plugin a surface resolves after boot — reports its own
diagnostics as well ([config-file.md, diagnostics](../specs/config-file.md#diagnostics),
[plugin.md, live catalog](../specs/plugin.md#live-catalog)). Configuration changes
take effect at the next boot, or on reload (`/reload`), never mid-window ([config-file.md, snapshot](../specs/config-file.md#snapshot)).

One plugin path needs no reload: a plugin a layer declares after the agent started runs when the
agent view sends `/dent-ui run` for it, runs when `Script` names it in `plugin` and `path`, is
readable through `Plugin`, and is listed by the `pi-dent:plugin-catalog:v1` extension event
([plugin.md, live catalog](../specs/plugin.md#live-catalog)). Everything else the
plugin offers — MCP servers, slash commands, context, agents, skills — arrives at the next boot or
reload, and a plugin README never does: it is documentation read on request through `Plugin` or
the plugin inventory ([plugin.md, plugin README](../specs/plugin.md#plugin-readme)).

## An excerpt from a developed configuration

Two keys from a developer's global layer, illustrative rather than a copy of any file: the values
of `models` change with the models in use. A repository's own layer lives in its
`.pi/pi-dent/pi-dent.conf` and wins every conflict; the global layer carries what every project on
the machine shares.

```jsonc
{
  // Plugins: shared skills, commands, scripts (specs/plugin.md#discovery).
  "plugins": {
    // An absolute path: plugin paths do not expand `~` (specs/plugin.md#discovery).
    "dev": { "path": "<absolute path of the dev plugin checkout>" },
  },
  // Model guidance: which models an Agent call may name, and when to pick each
  // (specs/model-guidance.md#configuration). The dispatcher sees these sorted by
  // model id, so each `when` must stand alone.
  "modelGuidance": {
    "models": {
      "zai/glm-5.4": { "when": "deep multi-step debugging with the whole codebase in view" },
      "opencode-go/deepseek-v4.1-flash": {
        "when": "implementation, tests and doc edits of a well-specified task",
      },
    },
    "rules": [{ "match": "flash", "rule": "verify its output before relying on it" }],
  },
}
```

A plugin declared here is loaded only from this file, never also as a pi package in pi's
`packages`: its skills would then be listed twice, once without its namespace.
