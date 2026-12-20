import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../../lib/config.ts";
import {
  readPluginInventory,
  type InventoryPlugin,
  type PluginInventory,
} from "../../lib/plugin-inventory.ts";
import { discoverPlugins, type PluginCatalog } from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";
import { must } from "../support/must.ts";

/**
 * Plugin dependencies per specs/plugin.md#plugin-dependencies and the admitted plugin's
 * `dependencies` member per specs/plugin.md#shape: the exact-version and program rules, the
 * order the checks fail in, the unknown-key diagnostics, and the member every admitted plugin
 * carries whether the manifest declares the key or not.
 */

const ENV_KEYS = [
  "HOME",
  "PI_DENT_BUNDLED_CONF",
  "PI_DENT_AGENT_IDLE_TIMEOUT_MS",
  "PI_DENT_AGENT_ABSOLUTE_TIMEOUT_MS",
  "PI_DENT_AGENT_RECOVERY_MAX_RETRIES",
  "PI_DENT_SESSION_TTL_DAYS",
];

interface Fixture {
  root: string;
  /** The `cwd` argument: the project layer directory is `<cwd>/.pi/pi-dent`. */
  cwd: string;
}

/** A private home and project directory, removed after the test. */
function withFixture<T>(fn: (fixture: Fixture) => T): T {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-dependencies-"));
  const cwd = join(root, "project");
  mkdirSync(join(root, "home", ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "pi-dent"), { recursive: true });
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = join(root, "home");
  for (const key of ENV_KEYS) {
    if (key !== "HOME") delete process.env[key];
  }
  try {
    return fn({ root, cwd });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/** Write one plugin directory in the project layer with its manifest, and register it there. */
function writePlugin(cwd: string, key: string, manifest: Record<string, unknown>): string {
  const layer = join(cwd, ".pi", "pi-dent");
  const dir = join(layer, "plugins", key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf8");
  writeFileSync(
    join(layer, "pi-dent.conf"),
    JSON.stringify({ plugins: { [key]: { path: `plugins/${key}` } } }),
    "utf8",
  );
  return join(dir, "plugin.json");
}

interface Inspected {
  catalog: PluginCatalog;
  /** The diagnostics of discovery, in production order. */
  diagnostics: Diagnostic[];
  inventory: PluginInventory;
}

function inspect(cwd: string): Inspected {
  const diagnostics: Diagnostic[] = [];
  const catalog = discoverPlugins(readConfig(cwd), diagnostics);
  return { catalog, diagnostics, inventory: readPluginInventory(cwd) };
}

/** The one admitted plugin of the inventory, read through its candidate. */
function admitted(inventory: PluginInventory): InventoryPlugin {
  const candidate = must(inventory.candidates[0]);
  assert.equal(candidate.skip, null);
  return must(candidate.plugin);
}

/** The single diagnostic message of an ignored declaration for `reason`. */
function ignoredMessage(manifestPath: string, reason: string): string {
  return `plugins: ${manifestPath}: invalid dependencies ignored: ${reason}`;
}

test("specs/plugin.md#shape & 2.1: an absent dependencies key is an empty member with no diagnostic", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "bare", { name: "bare" });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-manifest: dependencies is a known manifest key, so it draws no unknown-key diagnostic", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "known", { name: "known", dependencies: {} });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#shape & 2.1: packages sort by name and programs keep their defaults", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "full", {
      name: "full",
      dependencies: {
        packages: { zeta: "1.0.0", "@scope/pkg": "2.3.4", Zeta: "0.1.0-rc.1", alpha: "1.2.3" },
        programs: [
          {
            name: "git",
            purpose: "  Clones the repository  ",
            url: "https://git-scm.com/downloads",
          },
          { name: "rg" },
        ],
      },
    });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [
        { name: "@scope/pkg", version: "2.3.4" },
        { name: "Zeta", version: "0.1.0-rc.1" },
        { name: "alpha", version: "1.2.3" },
        { name: "zeta", version: "1.0.0" },
      ],
      programs: [
        { name: "git", purpose: "Clones the repository", url: "https://git-scm.com/downloads" },
        { name: "rg", purpose: null, url: null },
      ],
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#shape & 2.1: an empty programs array is an empty list, not an absent one", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "empty", {
      name: "empty",
      dependencies: { packages: { alpha: "1.2.3" }, programs: [] },
    });
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [{ name: "alpha", version: "1.2.3" }],
      programs: [],
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: scoped names are package names; node_modules is not", () => {
  withFixture((fixture) => {
    const accepted = [
      "@scope/pkg",
      "@s/n",
      "@A-Z_9/u.name~x",
      "node_modules-extra",
      "a.b-c_d~e",
      "a".repeat(214),
    ];
    for (const name of accepted) {
      writePlugin(fixture.cwd, "pkg", {
        name: "pkg",
        dependencies: { packages: { [name]: "1.2.3" } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(diagnostics, [], `accepted name ${name}`);
      assert.deepEqual(
        admitted(inventory).dependencies.packages,
        [{ name, version: "1.2.3" }],
        `accepted name ${name}`,
      );
    }
    const rejected = [
      "node_modules",
      "NODE_MODULES",
      "Node_Modules",
      "@s/NODE_MODULES",
      "@s/node_modules",
      "a/b",
      ".",
      "",
      "a".repeat(215),
    ];
    for (const name of rejected) {
      const manifestPath = writePlugin(fixture.cwd, "pkg", {
        name: "pkg",
        dependencies: { packages: { [name]: "1.2.3" } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      const reason = `packages: ${JSON.stringify(name)} is not a package name`;
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, reason)],
        `rejected name ${name}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: only an exact version is accepted", () => {
  withFixture((fixture) => {
    const suffix = "a".repeat(250);
    const accepted = [
      "1.2.3",
      "0.0.0",
      "10.20.30",
      "1.2.3-rc.1",
      "1.2.3-0.3.7",
      "1.0.0-x.7.z.92",
      `1.0.0-${suffix}`,
    ];
    for (const version of accepted) {
      writePlugin(fixture.cwd, "ver", {
        name: "ver",
        dependencies: { packages: { alpha: version } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(diagnostics, [], `accepted version ${version}`);
      assert.deepEqual(admitted(inventory).dependencies.packages, [{ name: "alpha", version }]);
    }
    const rejected = [
      "^1.2.3",
      "1.x",
      "*",
      "latest",
      "https://example.com/pkg-1.2.3.tgz",
      "1.2.3+build",
      "1.2",
      "1.2.3 ",
      "v1.2.3",
      "=1.2.3",
      "01.2.3",
      "1.2.3-",
      `1.0.0-${suffix}a`,
    ];
    for (const version of rejected) {
      const manifestPath = writePlugin(fixture.cwd, "ver", {
        name: "ver",
        dependencies: { packages: { alpha: version } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      const reason = `packages: "alpha" has the version ${JSON.stringify(version)}, which is not an exact version`;
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, reason)],
        `rejected version ${version}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: 200 packages and 50 programs are the limits", () => {
  withFixture((fixture) => {
    const packages = (count: number): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index): [string, string] => [`pkg${index}`, "1.2.3"]),
      );
    const programs = (count: number): Array<{ name: string }> =>
      Array.from({ length: count }, (_, index) => ({ name: `prog${index}` }));
    writePlugin(fixture.cwd, "limit", {
      name: "limit",
      dependencies: { packages: packages(200), programs: programs(50) },
    });
    const ok = inspect(fixture.cwd);
    assert.deepEqual(ok.diagnostics, []);
    assert.equal(admitted(ok.inventory).dependencies.packages.length, 200);
    assert.equal(admitted(ok.inventory).dependencies.programs?.length, 50);

    const tooManyPackagesPath = writePlugin(fixture.cwd, "limit", {
      name: "limit",
      dependencies: { packages: packages(201) },
    });
    const tooManyPackages = inspect(fixture.cwd);
    assert.deepEqual(
      tooManyPackages.diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(tooManyPackagesPath, "packages has more than 200 entries")],
    );

    const tooManyProgramsPath = writePlugin(fixture.cwd, "limit", {
      name: "limit",
      dependencies: { packages: packages(1), programs: programs(51) },
    });
    const tooManyPrograms = inspect(fixture.cwd);
    assert.deepEqual(
      tooManyPrograms.diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(tooManyProgramsPath, "programs has more than 50 entries")],
    );
  });
});

test("specs/plugin.md#plugin-dependencies: every reason row ignores the whole declaration and keeps the plugin", () => {
  withFixture((fixture) => {
    const tooManyPrograms = Array.from({ length: 51 }, (_, index) => ({ name: `prog${index}` }));
    const cases: Array<{ declaration: unknown; reason: string }> = [
      { declaration: [], reason: "not an object" },
      { declaration: "packages", reason: "not an object" },
      { declaration: null, reason: "not an object" },
      { declaration: { packages: [] }, reason: "packages is not an object" },
      { declaration: { packages: "alpha@1.2.3" }, reason: "packages is not an object" },
      {
        declaration: {
          packages: Object.fromEntries(
            Array.from({ length: 201 }, (_, index): [string, string] => [`pkg${index}`, "1.2.3"]),
          ),
        },
        reason: "packages has more than 200 entries",
      },
      {
        declaration: { packages: { "bad name": "1.2.3" } },
        reason: 'packages: "bad name" is not a package name',
      },
      {
        declaration: { packages: { alpha: "^1.2.3" } },
        reason: 'packages: "alpha" has the version "^1.2.3", which is not an exact version',
      },
      { declaration: { programs: {} }, reason: "programs is not an array" },
      { declaration: { programs: tooManyPrograms }, reason: "programs has more than 50 entries" },
      {
        declaration: { programs: [{ name: "git", purpose: "  " }] },
        reason: "programs: entry 1 is not valid",
      },
      {
        declaration: { programs: [{ name: "git" }, { name: "git" }] },
        reason: 'programs names "git" twice',
      },
    ];
    for (const { declaration, reason } of cases) {
      const manifestPath = writePlugin(fixture.cwd, "case", {
        name: "case",
        dependencies: declaration,
      });
      const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
      const message = ignoredMessage(manifestPath, reason);
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [message],
        `reason for ${JSON.stringify(declaration)}`,
      );
      assert.equal(catalog.plugins.length, 1, `plugin still loads: ${reason}`);
      assert.deepEqual(must(inventory.candidates[0]).diagnostics, [message]);
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: the checks fail in the table's order", () => {
  withFixture((fixture) => {
    const reasonOf = (dependencies: unknown): string => {
      writePlugin(fixture.cwd, "order", { name: "order", dependencies });
      const { diagnostics } = inspect(fixture.cwd);
      const message = must(diagnostics[0]).message;
      return must(message.split(": invalid dependencies ignored: ")[1]);
    };
    // One packages entry: its name is checked before its version.
    assert.equal(
      reasonOf({ packages: { "bad name": "^1.2.3" } }),
      'packages: "bad name" is not a package name',
    );
    // The count is checked before any entry.
    assert.equal(
      reasonOf({
        packages: Object.fromEntries(
          Array.from({ length: 201 }, (_, index): [string, string] => [
            `bad name ${index}`,
            "latest",
          ]),
        ),
      }),
      "packages has more than 200 entries",
    );
    // Every packages check precedes every programs check.
    assert.equal(
      reasonOf({ packages: { alpha: "latest" }, programs: "git" }),
      'packages: "alpha" has the version "latest", which is not an exact version',
    );
    assert.equal(reasonOf({ packages: ["alpha"], programs: "git" }), "packages is not an object");
    // Every entry's validity precedes the duplicate-name check.
    assert.equal(
      reasonOf({ programs: [{ name: "git" }, { name: "git" }, {}] }),
      "programs: entry 3 is not valid",
    );
    // programs entries are checked in array order.
    assert.equal(
      reasonOf({ programs: [{ name: "git" }, { name: "" }] }),
      "programs: entry 2 is not valid",
    );
  });
});

test("specs/plugin.md#plugin-dependencies: a programs entry's keys are checked one by one", () => {
  withFixture((fixture) => {
    const invalid: Array<Record<string, unknown>> = [
      {},
      { name: "" },
      { name: "git log" },
      { name: "a".repeat(65) },
      { name: 7 },
      { name: "git", purpose: "" },
      { name: "git", purpose: "   " },
      { name: "git", purpose: "x".repeat(201) },
      { name: "git", purpose: 7 },
      { name: "git", url: "http://git-scm.com" },
      { name: "git", url: "not a url" },
      { name: "git", url: `https://example.com/${"a".repeat(2048)}` },
    ];
    for (const entry of invalid) {
      const manifestPath = writePlugin(fixture.cwd, "program", {
        name: "program",
        dependencies: { programs: [entry] },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, "programs: entry 1 is not valid")],
        `invalid entry ${JSON.stringify(entry)}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: "programs: entry 1 is not valid",
      });
    }
    const valid: Array<Record<string, unknown>> = [
      { name: "a" },
      { name: "A-9._+" },
      { name: "git", purpose: "x".repeat(200) },
      { name: "git", purpose: "  padded  " },
      { name: "git", url: `https://example.com/${"a".repeat(2027)}` },
    ];
    for (const entry of valid) {
      writePlugin(fixture.cwd, "program", {
        name: "program",
        dependencies: { programs: [entry] },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(diagnostics, [], `valid entry ${JSON.stringify(entry)}`);
      assert.equal(admitted(inventory).dependencies.programs?.length, 1);
    }
  });
});

test("specs/plugin.md#plugin-dependencies: programs are declared by name, so dirs is an unknown key", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "dirs", {
      name: "dirs",
      dependencies: { programs: [{ name: "git", dirs: ["/usr/bin"] }, { name: "rg" }] },
    });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      [`plugins: ${manifestPath}: dependencies.programs[1]: unknown keys dirs ignored`],
    );
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: [
        { name: "git", purpose: null, url: null },
        { name: "rg", purpose: null, url: null },
      ],
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: unknown keys inside dependencies and a programs entry are reported, and the declaration stays valid", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "unknown", {
      name: "unknown",
      dependencies: {
        packages: { beta: "1.0.0", alpha: "2.0.0" },
        extras: true,
        programs: [{ name: "git", args: ["--version"], purpose: "Reads versions" }, { name: "rg" }],
      },
    });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      [
        `plugins: ${manifestPath}: dependencies: unknown keys extras ignored`,
        `plugins: ${manifestPath}: dependencies.programs[1]: unknown keys args ignored`,
      ],
    );
    assert.equal(catalog.plugins.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [
        { name: "alpha", version: "2.0.0" },
        { name: "beta", version: "1.0.0" },
      ],
      programs: [
        { name: "git", purpose: "Reads versions", url: null },
        { name: "rg", purpose: null, url: null },
      ],
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: an invalid declaration reports none of its unknown keys", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "both", {
      name: "both",
      dependencies: { extras: true, packages: { alpha: "latest" } },
    });
    const { diagnostics } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      [
        ignoredMessage(
          manifestPath,
          'packages: "alpha" has the version "latest", which is not an exact version',
        ),
      ],
    );
  });
});

test("specs/plugin.md#plugin-dependencies: a programs failure also empties packages", () => {
  withFixture((fixture) => {
    const manifest = writePlugin(fixture.cwd, "half", {
      name: "half",
      dependencies: { packages: { telegram: "2.26.22" }, programs: "ffmpeg" },
    });
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((d) => d.message),
      [ignoredMessage(manifest, "programs is not an array")],
    );
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: "programs is not an array",
    });
  });
});

test("specs/plugin.md#plugin-dependencies: packages entries are checked one at a time, name before version", () => {
  withFixture((fixture) => {
    const manifest = writePlugin(fixture.cwd, "order", {
      name: "order",
      dependencies: { packages: { good: "latest", "bad name": "1.0.0" } },
    });
    const { diagnostics } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((d) => d.message),
      [
        ignoredMessage(
          manifest,
          'packages: "good" has the version "latest", which is not an exact version',
        ),
      ],
    );
  });
});

test("specs/plugin.md#plugin-dependencies: key order puts array-index keys first, ascending", () => {
  withFixture((fixture) => {
    const manifest = writePlugin(fixture.cwd, "idx", { name: "idx" });
    writeFileSync(
      manifest,
      '{"name":"idx","dependencies":{"zz":1,"7":2,"packages":{"zz":"latest","123":"latest"}}}',
      "utf8",
    );
    const { diagnostics } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((d) => d.message),
      [
        ignoredMessage(
          manifest,
          'packages: "123" has the version "latest", which is not an exact version',
        ),
      ],
    );
    writeFileSync(manifest, '{"name":"idx","dependencies":{"zz":1,"7":2}}', "utf8");
    assert.deepEqual(
      inspect(fixture.cwd).diagnostics.map((d) => d.message),
      [`plugins: ${manifest}: dependencies: unknown keys 7, zz ignored`],
    );
  });
});

test("specs/plugin.md#plugin-dependencies: a url with white space or no host makes the entry invalid", () => {
  withFixture((fixture) => {
    for (const url of [
      " https://a.example",
      "https://a.\texample",
      "http://a.example",
      "https://",
    ]) {
      const manifest = writePlugin(fixture.cwd, "url", {
        name: "url",
        dependencies: { programs: [{ name: "ffmpeg", url }] },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(
        diagnostics.map((d) => d.message),
        [ignoredMessage(manifest, "programs: entry 1 is not valid")],
        url,
      );
      assert.equal(admitted(inventory).dependencies.problem, "programs: entry 1 is not valid");
    }
  });
});

test("specs/plugin.md#shape & 2.1: plugins entries are reported by namespace, `*` verbatim, and none is looked up", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "blog", {
      name: "blog",
      dependencies: {
        plugins: { zeta: "1.0.0", Alpha: "*", beta: "2.3.4-rc.1", "a.b": "0.0.1" },
      },
    });
    const { catalog, diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.equal(catalog.plugins.length, 1);
    // A declared plugin need not be configured anywhere: no candidate appears for it.
    assert.equal(inventory.candidates.length, 1);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [
        { namespace: "Alpha", version: "*" },
        { namespace: "a.b", version: "0.0.1" },
        { namespace: "beta", version: "2.3.4-rc.1" },
        { namespace: "zeta", version: "1.0.0" },
      ],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: an empty plugins declares no plugin and is not an unknown key", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "none", { name: "none", dependencies: { plugins: {} } });
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: a plugin namespace is non-empty, with no whitespace, `:` or `/`", () => {
  withFixture((fixture) => {
    const accepted = ["a", "A-9._+~", "blog2", "ab", "a".repeat(200)];
    for (const namespace of accepted) {
      writePlugin(fixture.cwd, "app", {
        name: "app",
        dependencies: { plugins: { [namespace]: "1.2.3" } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(diagnostics, [], `accepted namespace ${namespace}`);
      assert.deepEqual(admitted(inventory).dependencies.plugins, [{ namespace, version: "1.2.3" }]);
    }
    const rejected = ["", " ", "a b", "a\tb", "a\nb", "a:b", "a/b", " a", "a "];
    for (const namespace of rejected) {
      const manifestPath = writePlugin(fixture.cwd, "app", {
        name: "app",
        dependencies: { plugins: { [namespace]: "1.2.3" } },
      });
      const reason = `plugins: ${JSON.stringify(namespace)} is not a plugin namespace`;
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, reason)],
        `rejected namespace ${namespace}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: a plugin cannot declare itself, and names compare without case folding", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "self", {
      name: "self",
      dependencies: { plugins: { self: "*" } },
    });
    const refused = inspect(fixture.cwd);
    const reason = 'plugins: "self" names this plugin';
    assert.deepEqual(
      refused.diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(manifestPath, reason)],
    );
    assert.equal(refused.catalog.plugins.length, 1, "the plugin still loads");
    assert.deepEqual(admitted(refused.inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: reason,
    });
    writePlugin(fixture.cwd, "self", {
      name: "self",
      dependencies: { plugins: { Self: "*" } },
    });
    const accepted = inspect(fixture.cwd);
    assert.deepEqual(accepted.diagnostics, []);
    assert.deepEqual(admitted(accepted.inventory).dependencies.plugins, [
      { namespace: "Self", version: "*" },
    ]);
  });
});

test("specs/plugin.md#plugin-dependencies: a plugin version is an exact version or `*`", () => {
  withFixture((fixture) => {
    for (const version of ["*", "1.2.3", "0.0.0", "10.20.30", "1.2.3-rc.1", "1.0.0-x.7.z.92"]) {
      writePlugin(fixture.cwd, "app", {
        name: "app",
        dependencies: { plugins: { docs: version } },
      });
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(diagnostics, [], `accepted version ${version}`);
      assert.deepEqual(admitted(inventory).dependencies.plugins, [{ namespace: "docs", version }]);
    }
    const rejected = [
      "",
      "^1.2.3",
      "~1.2.3",
      "1.x",
      "latest",
      "v1.2.3",
      "1.2",
      "1.2.3+build",
      "https://example.com/docs-1.0.0.tgz",
      "file:../docs",
      "1.2.3 ",
      " 1.2.3",
    ];
    for (const version of rejected) {
      const manifestPath = writePlugin(fixture.cwd, "app", {
        name: "app",
        dependencies: { plugins: { docs: version } },
      });
      const reason = `plugins: "docs" has the version ${JSON.stringify(version)}, which is neither an exact version nor "*"`;
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, reason)],
        `rejected version ${version}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: 200 plugins are the limit", () => {
  withFixture((fixture) => {
    const plugins = (count: number): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index): [string, string] => [`p${index}`, "1.2.3"]),
      );
    writePlugin(fixture.cwd, "app", { name: "app", dependencies: { plugins: plugins(200) } });
    const atLimit = inspect(fixture.cwd);
    assert.deepEqual(atLimit.diagnostics, []);
    assert.equal(admitted(atLimit.inventory).dependencies.plugins.length, 200);
    const manifestPath = writePlugin(fixture.cwd, "app", {
      name: "app",
      dependencies: { plugins: plugins(201) },
    });
    const overLimit = inspect(fixture.cwd);
    assert.deepEqual(
      overLimit.diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(manifestPath, "plugins has more than 200 entries")],
    );
    assert.deepEqual(admitted(overLimit.inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: "plugins has more than 200 entries",
    });
  });
});

test("specs/plugin.md#plugin-dependencies: plugins is checked after packages and programs, its entries in key order", () => {
  withFixture((fixture) => {
    const reasonOf = (dependencies: unknown, name = "order"): string => {
      writePlugin(fixture.cwd, "order", { name, dependencies });
      const { diagnostics } = inspect(fixture.cwd);
      const message = must(diagnostics[0]).message;
      return must(message.split(": invalid dependencies ignored: ")[1]);
    };
    // The member checks come before any entry check.
    assert.equal(reasonOf({ plugins: [] }), "plugins is not an object");
    assert.equal(reasonOf({ plugins: "blog" }), "plugins is not an object");
    // Every packages and programs check precedes every plugins check.
    assert.equal(
      reasonOf({ packages: { alpha: "latest" }, plugins: "blog" }),
      'packages: "alpha" has the version "latest", which is not an exact version',
    );
    assert.equal(reasonOf({ programs: "git", plugins: "blog" }), "programs is not an array");
    // The count is checked before any entry.
    assert.equal(
      reasonOf({
        plugins: Object.fromEntries(
          Array.from({ length: 201 }, (_, index): [string, string] => [
            `bad name ${index}`,
            "latest",
          ]),
        ),
      }),
      "plugins has more than 200 entries",
    );
    // Entries are checked in key order, each its namespace before its version.
    assert.equal(
      reasonOf({ plugins: { good: "latest", "bad name": "1.0.0" } }),
      'plugins: "good" has the version "latest", which is neither an exact version nor "*"',
    );
    assert.equal(
      reasonOf({ plugins: { "bad name": "latest" } }),
      'plugins: "bad name" is not a plugin namespace',
    );
    // The self-name check precedes the version check.
    assert.equal(reasonOf({ plugins: { order: "latest" } }), 'plugins: "order" names this plugin');
    // A plugins failure also empties packages and programs.
    assert.equal(
      reasonOf({ packages: { alpha: "1.2.3" }, plugins: 7 }),
      "plugins is not an object",
    );
  });
});

test("specs/plugin.md#shape: an invalid plugins empties the whole dependencies member", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "half", {
      name: "half",
      dependencies: {
        packages: { telegram: "2.26.22" },
        programs: [{ name: "ffmpeg" }],
        plugins: { "docs api": "*" },
      },
    });
    const reason = 'plugins: "docs api" is not a plugin namespace';
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(manifestPath, reason)],
    );
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: reason,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: a plugin version that is not a string is refused in its JSON form", () => {
  withFixture((fixture) => {
    for (const version of [7, null, { v: 1 }, ["1.0.0"]]) {
      const manifestPath = writePlugin(fixture.cwd, "app", {
        name: "app",
        dependencies: { plugins: { docs: version } },
      });
      const reason = `plugins: "docs" has the version ${JSON.stringify(version)}, which is neither an exact version nor "*"`;
      const { diagnostics, inventory } = inspect(fixture.cwd);
      assert.deepEqual(
        diagnostics.map((diagnostic) => diagnostic.message),
        [ignoredMessage(manifestPath, reason)],
        `rejected version ${JSON.stringify(version)}`,
      );
      assert.deepEqual(admitted(inventory).dependencies, {
        packages: [],
        programs: null,
        plugins: [],
        problem: reason,
      });
    }
  });
});

test("specs/plugin.md#plugin-dependencies: plugins that is null is not an object", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "nul", {
      name: "nul",
      dependencies: { plugins: null },
    });
    const reason = "plugins is not an object";
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(manifestPath, reason)],
    );
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: reason,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: a repeated plugins key keeps its first position and takes its last value", () => {
  withFixture((fixture) => {
    const manifest = writePlugin(fixture.cwd, "dup", { name: "dup" });
    writeFileSync(
      manifest,
      '{"name":"dup","dependencies":{"plugins":{"a":"latest","a":"*"}}}',
      "utf8",
    );
    const accepted = inspect(fixture.cwd);
    assert.deepEqual(accepted.diagnostics, []);
    assert.deepEqual(admitted(accepted.inventory).dependencies.plugins, [
      { namespace: "a", version: "*" },
    ]);
    writeFileSync(
      manifest,
      '{"name":"dup","dependencies":{"plugins":{"a":"*","a":"latest"}}}',
      "utf8",
    );
    const reason =
      'plugins: "a" has the version "latest", which is neither an exact version nor "*"';
    const refused = inspect(fixture.cwd);
    assert.deepEqual(
      refused.diagnostics.map((diagnostic) => diagnostic.message),
      [ignoredMessage(manifest, reason)],
    );
    assert.deepEqual(admitted(refused.inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [],
      problem: reason,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: a __proto__ namespace with `*` is a valid entry listed in the inventory", () => {
  withFixture((fixture) => {
    const manifest = writePlugin(fixture.cwd, "proto", { name: "proto" });
    writeFileSync(
      manifest,
      '{"name":"proto","dependencies":{"plugins":{"__proto__":"*"}}}',
      "utf8",
    );
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(admitted(inventory).dependencies, {
      packages: [],
      programs: null,
      plugins: [{ namespace: "__proto__", version: "*" }],
      problem: null,
    });
  });
});

test("specs/plugin.md#plugin-dependencies: plugins entries are listed in UTF-16 code unit order", () => {
  withFixture((fixture) => {
    writePlugin(fixture.cwd, "sorted", {
      name: "sorted",
      dependencies: {
        plugins: { "\uFFFF": "*", "\u{1F600}": "*", z: "*", "\u00E9": "*" },
      },
    });
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(
      admitted(inventory).dependencies.plugins.map((entry) => entry.namespace),
      ["z", "\u00E9", "\u{1F600}", "\uFFFF"],
    );
  });
});

test("specs/plugin.md#plugin-dependencies: a namespace in a diagnostic is its JSON string, quotes escaped", () => {
  withFixture((fixture) => {
    const manifestPath = writePlugin(fixture.cwd, "quote", {
      name: "quote",
      dependencies: { plugins: { 'q"x': "latest" } },
    });
    const { diagnostics, inventory } = inspect(fixture.cwd);
    assert.equal(diagnostics.length, 1);
    const message = must(diagnostics[0]).message;
    assert.ok(
      message.startsWith(
        `plugins: ${manifestPath}: invalid dependencies ignored: plugins: "q\\"x" has the version`,
      ),
      message,
    );
    assert.equal(
      admitted(inventory).dependencies.problem,
      'plugins: "q\\"x" has the version "latest", which is neither an exact version nor "*"',
    );
  });
});
