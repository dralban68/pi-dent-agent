import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootSnapshot, ToolResult } from "../../lib/engine.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { PluginEntry, FreshPluginCatalog } from "../../lib/plugins.ts";
import { readFreshPluginCatalog } from "../../lib/plugins.ts";
import type { Diagnostic } from "../../lib/util.ts";
import type { SkillEntry } from "../../lib/catalogs.ts";
import { makePluginTool, makeSkillTool, pluginParameterSchema } from "../../lib/tools.ts";
import { withConfigHome, writeConfigLayer } from "../support/config-layer.ts";
import { countingRead, livePluginCatalog } from "../support/plugin-catalog.ts";
import { at, must } from "../support/must.ts";

/**
 * Plugin tool execution per specs/plugin-tool.md#parameter-schema, specs/plugin-tool.md#path-rules, and specs/plugin-tool.md#execution-contract:
 * integration tests through the public `execute` surface against a
 * boot-snapshot plugin catalog backed by real files.
 */

interface Fixture {
  tool: ReturnType<typeof makePluginTool>;
  root: string;
  entry: (name: string) => PluginEntry;
  cleanup: () => void;
}

function makeFixture(
  namespaces: string[],
  options?: {
    /** The late configuration read (specs/plugin.md#live-catalog); none by default. */
    read?: (cwd: string) => FreshPluginCatalog;
    reportDiagnostic?: (diagnostic: Diagnostic) => void;
  },
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-tool-"));
  const pluginIndex = new Map<string, PluginEntry>();
  for (const name of namespaces) {
    const pluginRoot = join(root, name);
    mkdirSync(pluginRoot);
    pluginIndex.set(name, { name, root: pluginRoot, commands: [] });
  }
  return {
    tool: makePluginTool(
      livePluginCatalog({
        pluginIndex,
        cwd: root,
        ...(options?.read === undefined ? {} : { read: options.read }),
        ...(options?.reportDiagnostic === undefined
          ? {}
          : { reportDiagnostic: options.reportDiagnostic }),
      }),
    ),
    root,
    entry: (name) => must(pluginIndex.get(name)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function textOf(result: ToolResult): string {
  assert.equal(result.content.length, 1, "one text content block");
  const first = at(result.content, 0);
  if (first.type !== "text") assert.fail(`expected text content, got ${first.type}`);
  return first.text;
}

/** The Plugin tool's execute ignores its ExtensionToolContext; the surface still requires one. */
const noCtx = undefined as unknown as ExtensionToolContext;

/** The root line after a successful file read (specs/plugin-tool.md#execution-contract). */
function rootLine(root: string): string {
  return `\n\nPlugin root: ${root} (scripts run with Script plugin + path)`;
}

async function call(
  fixture: Fixture,
  params: { plugin: string; path: string; args?: string },
): Promise<ToolResult> {
  return fixture.tool.execute("call-1", params, undefined, undefined, noCtx);
}

test("schema: object schema, plugin and path required, args optional, additional properties rejected", () => {
  const schema = pluginParameterSchema as unknown as {
    type: string;
    required: string[];
    additionalProperties: boolean;
    properties: Record<string, { type: string }>;
  };
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).toSorted(), ["args", "path", "plugin"]);
  assert.ok(schema.required.includes("plugin") && schema.required.includes("path"));
  assert.ok(!schema.required.includes("args"));
});

test("unknown plugin fails listing known namespaces sorted in ascending ASCII joined by ', '", async () => {
  const fixture = makeFixture(["charlie", "alpha", "bravo"]);
  try {
    const result = await call(fixture, { plugin: "zulu", path: "commands/a.md" });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'unknown plugin "zulu". Known namespaces: alpha, bravo, charlie');
  } finally {
    fixture.cleanup();
  }
});

test("unknown plugin with an empty catalog fails with (none)", async () => {
  const fixture = makeFixture([]);
  try {
    const result = await call(fixture, { plugin: "zulu", path: "commands/a.md" });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'unknown plugin "zulu". Known namespaces: (none)');
  } finally {
    fixture.cleanup();
  }
});

// specs/plugin-tool.md#execution-contract: one call reads one resource of a plugin a fresh read of
// the layers resolves, which a layer declared only after boot.
test("reads a resource of a plugin a configuration layer declares after boot", async () => {
  const reported: Diagnostic[] = [];
  const fixture = makeFixture(["alpha"], {
    read: readFreshPluginCatalog,
    reportDiagnostic: (diagnostic) => reported.push(diagnostic),
  });
  try {
    const { home } = writeConfigLayer(fixture.root, "late");
    const lateRoot = join(fixture.root, "late-plugin");
    mkdirSync(join(lateRoot, "commands"), { recursive: true });
    writeFileSync(join(lateRoot, "commands", "a.md"), "late command body");
    await withConfigHome(home, async () => {
      const read = await call(fixture, { plugin: "late", path: "commands/a.md" });
      assert.equal(read.isError, undefined, textOf(read));
      assert.equal(textOf(read), "late command body" + rootLine(lateRoot));
      assert.ok(
        reported.some((diagnostic) => diagnostic.message.includes("lateKey")),
        `the read's diagnostics are reported: ${JSON.stringify(reported)}`,
      );
      // A namespace in no layer fails with the boot catalog's namespaces, though the read happened.
      const plain = await call(fixture, { plugin: "ghost", path: "commands/a.md" });
      assert.equal(textOf(plain), 'unknown plugin "ghost". Known namespaces: alpha');
    });
  } finally {
    fixture.cleanup();
  }
});

// specs/plugin.md#live-catalog and specs/plugin.md#plugin-readme: a late read discovers its plugins
// as at boot, so it reads no README and reports no README diagnostic, while `Plugin` reads the
// README itself at call time.
test("a late read reads no plugin README; the tool reads it at call time", async () => {
  const fixture = makeFixture(["alpha"], { read: readFreshPluginCatalog });
  try {
    const { home, pluginRoot } = writeConfigLayer(fixture.root, "late");
    writeFileSync(join(pluginRoot, "README.md"), "# Late\n");
    await withConfigHome(home, async () => {
      const read = await call(fixture, { plugin: "late", path: "README.md" });
      assert.equal(read.isError, undefined, textOf(read));
      assert.equal(textOf(read), "# Late\n");
      // Bytes that are not valid UTF-8 are a README diagnostic to whoever decodes them, so a read
      // whose diagnostics name no README is proof that it read none.
      writeFileSync(join(pluginRoot, "README.md"), Buffer.from([0xff, 0xfe, 0xfd]));
      const fresh = readFreshPluginCatalog(fixture.root);
      assert.ok(
        fresh.diagnostics.some((diagnostic) => diagnostic.message.includes("lateKey")),
        `the read happened: ${JSON.stringify(fresh.diagnostics)}`,
      );
      assert.deepEqual(
        fresh.diagnostics.filter((diagnostic) => diagnostic.message.includes("README.md")),
        [],
      );
    });
  } finally {
    fixture.cleanup();
  }
});

// specs/plugin.md#live-catalog: a namespace the boot catalog holds never reads the layers.
test("reads a boot catalog plugin without a configuration read", async () => {
  const counter = countingRead();
  const fixture = makeFixture(["alpha"], { read: counter.read });
  try {
    writeFileSync(join(fixture.entry("alpha").root, "README.md"), "alpha readme");
    const result = await call(fixture, { plugin: "alpha", path: "README.md" });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(textOf(result), "alpha readme");
    assert.equal(counter.reads, 0);
  } finally {
    fixture.cleanup();
  }
});

// specs/plugin.md#live-catalog: a read that throws is reported as one warning and the
// failure carries no plugin.
test("unknown plugin: a failed configuration read reports one warning and no plugin", async () => {
  const reported: Diagnostic[] = [];
  const fixture = makeFixture(["alpha"], {
    read: () => {
      throw new Error("no configuration could be read");
    },
    reportDiagnostic: (diagnostic) => reported.push(diagnostic),
  });
  try {
    const result = await call(fixture, { plugin: "ghost", path: "commands/a.md" });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'unknown plugin "ghost". Known namespaces: alpha');
    assert.equal(reported.length, 1);
    const warning = must(reported[0]);
    assert.equal(warning.level, "warning");
    assert.equal(
      warning.message,
      "plugin: failed to read the configuration for the plugin lookup: no configuration could be read",
    );
  } finally {
    fixture.cleanup();
  }
});

test("empty or whitespace plugin fails as a tool error", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    for (const name of ["", "  "]) {
      const result = await call(fixture, { plugin: name, path: "commands/a.md" });
      assert.equal(result.isError, true, JSON.stringify(name));
      assert.equal(textOf(result), "plugin is required and must be non-empty");
    }
  } finally {
    fixture.cleanup();
  }
});

test("missing resource fails naming its absolute path", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const result = await call(fixture, { plugin: "alpha", path: "commands/absent.md" });
    assert.equal(result.isError, true);
    assert.equal(
      textOf(result),
      `plugin "alpha": missing resource ${join(fixture.entry("alpha").root, "commands", "absent.md")}`,
    );
  } finally {
    fixture.cleanup();
  }
});

test("the file is read fresh on every call: edits between calls are visible", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    const file = join(root, "commands", "note.md");
    writeFileSync(file, "v1");
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/note.md" })),
      "v1" + rootLine(root),
    );
    writeFileSync(file, "v2 written after the first call");
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/note.md" })),
      "v2 written after the first call" + rootLine(root),
    );
  } finally {
    fixture.cleanup();
  }
});

test("reads succeed under each of commands/, agents/, and skills/", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    for (const dir of [join(root, "commands"), join(root, "agents"), join(root, "skills", "s")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(root, "commands", "c.md"), "command body");
    writeFileSync(join(root, "agents", "a.md"), "agent body");
    writeFileSync(join(root, "skills", "s", "SKILL.md"), "skill body");
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/c.md" })),
      "command body" + rootLine(root),
    );
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "agents/a.md" })),
      "agent body" + rootLine(root),
    );
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "skills/s/SKILL.md" })),
      "skill body" + rootLine(root),
    );
  } finally {
    fixture.cleanup();
  }
});

test("omitted args return the file text verbatim, frontmatter included, with no substitution", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    const file = join(root, "commands", "raw.md");
    const text =
      "---\ndescription: frontmatter stays\nunknown: key\n---\n\nBody $1 $2 $@ $ARGUMENTS ${@:1} ${@:2:1} $5\n";
    writeFileSync(file, text);
    const result = await call(fixture, { plugin: "alpha", path: "commands/raw.md" });
    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), text + rootLine(root));
  } finally {
    fixture.cleanup();
  }
});

test("present args substitute per the token table; empty args substitute empties", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    writeFileSync(join(root, "commands", "sub.md"), "Hello $1 and $ARGUMENTS");
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/sub.md", args: "a b" })),
      "Hello a and a b" + rootLine(root),
    );
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/sub.md", args: "" })),
      "Hello  and " + rootLine(root),
    );
  } finally {
    fixture.cleanup();
  }
});

test("present args: only $ARGUMENTS and $N substitute; $0, $@ and ${@:...} stay literal", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    writeFileSync(
      join(root, "commands", "forms.md"),
      "a=$1 b=$@ c=${@:1} d=${@:2:1} e=$0 f=$ARGUMENTSX g=$5\n",
    );
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/forms.md", args: "x y" })),
      "a=x b=$@ c=${@:1} d=${@:2:1} e=$0 f=x yX g=\n" + rootLine(root),
    );
  } finally {
    fixture.cleanup();
  }
});

test("a plugin skill file is served from the boot snapshot by Skill and read fresh by Plugin", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    const dir = join(root, "skills", "s");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "---\nname: s\ndescription: d\n---\n\nsnapshot body\n");
    const snapshot: SkillEntry = {
      name: "alpha:s",
      description: "d",
      body: "snapshot body\n",
      source: file,
      pluginRoot: root,
    };
    const boot = {
      pluginIndex: new Map([["alpha", fixture.entry("alpha")]]),
      skills: [snapshot],
      skillIndex: new Map([[snapshot.name, snapshot]]),
    } as unknown as BootSnapshot;
    const skillTool = makeSkillTool(boot);
    const pluginTool = makePluginTool(
      livePluginCatalog({ pluginIndex: new Map([["alpha", fixture.entry("alpha")]]) }),
    );
    writeFileSync(file, "---\nname: s\ndescription: d\n---\n\nfresh body\n");
    assert.equal(
      textOf(await skillTool.execute("c", { name: "alpha:s" }, undefined, undefined, noCtx)),
      "snapshot body\n" + rootLine(root),
      "Skill serves the boot snapshot",
    );
    assert.equal(
      textOf(
        await pluginTool.execute(
          "c",
          { plugin: "alpha", path: "skills/s/SKILL.md" },
          undefined,
          undefined,
          noCtx,
        ),
      ),
      "---\nname: s\ndescription: d\n---\n\nfresh body\n" + rootLine(root),
      "Plugin reads the file fresh (specs/plugin.md#plugin-catalog)",
    );
  } finally {
    fixture.cleanup();
  }
});

test("path: absolute paths fail as a tool error", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    for (const path of [
      "/etc/passwd",
      "C:/commands/x.md",
      "C:\\commands\\x.md",
      "\\foo",
      "\\\\server\\share",
    ]) {
      const result = await call(fixture, { plugin: "alpha", path });
      assert.equal(result.isError, true, path);
      assert.match(textOf(result), /path must be relative/);
    }
  } finally {
    fixture.cleanup();
  }
});

test("path: .. segments fail, with backslash treated as a separator", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    for (const path of [
      "commands/../secret.md",
      "commands\\..\\secret.md",
      "skills/s/../../escape.md",
    ]) {
      const result = await call(fixture, { plugin: "alpha", path });
      assert.equal(result.isError, true, path);
      assert.match(textOf(result), /path must not contain a "\.\." segment/);
    }
  } finally {
    fixture.cleanup();
  }
});

test("path: a first segment other than commands, agents, or skills fails", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    for (const path of ["docs/x.md", "commands.md/x", "package.json", "commandsx/y.md"]) {
      const result = await call(fixture, { plugin: "alpha", path });
      assert.equal(result.isError, true, path);
      assert.match(textOf(result), /path must start with commands, agents, or skills/);
    }
  } finally {
    fixture.cleanup();
  }
});

test("path: an empty path fails", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const result = await call(fixture, { plugin: "alpha", path: "" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /path is required/);
  } finally {
    fixture.cleanup();
  }
});

test("path: whitespace-only plugin or path, and non-resource skills shapes, fail as tool errors", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    mkdirSync(join(fixture.entry("alpha").root, "skills", "sk"), { recursive: true });
    writeFileSync(join(fixture.entry("alpha").root, "skills", "sk", "other.md"), "not SKILL.md");
    for (const [params, pattern] of [
      [{ plugin: "   ", path: "commands/x.md" }, /plugin is required/],
      [{ plugin: "alpha", path: "  " }, /path is required/],
      [{ plugin: "alpha", path: "skills/sk/other.md" }, /skills\/<name>\/SKILL\.md/],
      [{ plugin: "alpha", path: "commands/sub/x.md" }, /commands\/\*\.md/],
    ] as const) {
      const result = await call(fixture, { ...params });
      assert.equal(result.isError, true, JSON.stringify(params));
      assert.match(textOf(result), pattern);
    }
  } finally {
    fixture.cleanup();
  }
});

test("path: references/ resources must be Markdown; non-.md shapes fail like other invalid shapes", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "skills", "s", "references"), { recursive: true });
    writeFileSync(join(root, "skills", "s", "references", "a.txt"), "not markdown");
    writeFileSync(join(root, "skills", "s", "references", "b.md"), "markdown reference");
    for (const path of ["skills/s/references/a.txt", "skills/s/references/.md"]) {
      const result = await call(fixture, { plugin: "alpha", path });
      assert.equal(result.isError, true, path);
      assert.match(
        textOf(result),
        /path must match commands\/\*\.md, agents\/\*\.md, skills\/<name>\/SKILL\.md, or skills\/<name>\/references\/\*\*\/\*\.md/,
      );
    }
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "skills/s/references/b.md" })),
      "markdown reference" + rootLine(root),
      "a .md reference is a valid resource",
    );
    const absent = await call(fixture, { plugin: "alpha", path: "skills/s/references/absent.md" });
    assert.equal(absent.isError, true);
    assert.match(textOf(absent), /missing resource/);
  } finally {
    fixture.cleanup();
  }
});

test("path: a symlink that escapes its root is rejected before any read", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    const outside = mkdtempSync(join(tmpdir(), "pi-dent-outside-"));
    try {
      writeFileSync(join(outside, "secret.md"), "secret outside the plugin root");
      symlinkSync(join(outside, "secret.md"), join(root, "commands", "escape.md"));
      const result = await call(fixture, { plugin: "alpha", path: "commands/escape.md" });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /escapes its root/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
});

test("path: a dangling link that escapes through a directory link is rejected before any read", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    mkdirSync(join(root, "commands"));
    const outside = mkdtempSync(join(tmpdir(), "pi-dent-outside-"));
    try {
      mkdirSync(join(outside, "dir"));
      // The link's text stays under the root; only the directory link leaves it.
      symlinkSync(join(outside, "dir"), join(root, "commands", "link"));
      symlinkSync("link/missing.md", join(root, "commands", "escape.md"));
      const result = await call(fixture, { plugin: "alpha", path: "commands/escape.md" });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /escapes its root/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
});

test("the plugin README is a readable path: read fresh, verbatim, never substituted (specs/plugin-tool.md#path-rules)", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    writeFileSync(join(root, "README.md"), "# Alpha $1 $ARGUMENTS\n\nUse me.\n");
    const result = await call(fixture, { plugin: "alpha", path: "README.md" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(textOf(result), "# Alpha $1 $ARGUMENTS\n\nUse me.\n");
    // args are ignored for README.md, whatever they are.
    const withArgs = await call(fixture, { plugin: "alpha", path: "README.md", args: "x y" });
    assert.equal(textOf(withArgs), "# Alpha $1 $ARGUMENTS\n\nUse me.\n");
    // Fresh on every call.
    writeFileSync(join(root, "README.md"), "second\n");
    assert.equal(textOf(await call(fixture, { plugin: "alpha", path: "README.md" })), "second\n");
    // Only the exact root path is the resource.
    for (const path of ["readme.md", "README", "docs/README.md"]) {
      const bad = await call(fixture, { plugin: "alpha", path });
      assert.equal(bad.isError, true, path);
    }
    // A `commands/*.md` file named README.md is that command, not the plugin README.
    mkdirSync(join(root, "commands"));
    writeFileSync(join(root, "commands", "README.md"), "command body\n");
    assert.equal(
      textOf(await call(fixture, { plugin: "alpha", path: "commands/README.md" })),
      "command body\n" + rootLine(root),
    );
    rmSync(join(root, "README.md"));
    assert.equal((await call(fixture, { plugin: "alpha", path: "README.md" })).isError, true);
    assert.match(
      textOf(await call(fixture, { plugin: "alpha", path: "README.md" })),
      /^plugin "alpha": missing resource .*README\.md$/,
    );
  } finally {
    fixture.cleanup();
  }
});

// specs/plugin-tool.md#path-rules and specs/plugin.md#plugin-readme: the plugin `README.md` is a
// readable path only as a contained path of the plugin root, so one that links outside the root is
// refused before any read.
test("path: a README.md symlinked outside the plugin root escapes its root", async () => {
  const fixture = makeFixture(["alpha"]);
  const outside = mkdtempSync(join(tmpdir(), "pi-dent-outside-"));
  try {
    const root = fixture.entry("alpha").root;
    writeFileSync(join(outside, "README.md"), "outside readme\n");
    symlinkSync(join(outside, "README.md"), join(root, "README.md"));
    const result = await call(fixture, { plugin: "alpha", path: "README.md" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /escapes its root/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    fixture.cleanup();
  }
});

// specs/skill-tool.md#execution-contract: a plugin skill's reference names the plugin root; a
// standalone skill names none.
test("Skill: a plugin skill's reference names the plugin root; a standalone skill names none", async () => {
  const fixture = makeFixture(["alpha"]);
  try {
    const root = fixture.entry("alpha").root;
    const refDir = join(root, "skills", "s", "references");
    mkdirSync(refDir, { recursive: true });
    writeFileSync(join(refDir, "ref.md"), "reference text\n");
    const plugged: SkillEntry = {
      name: "alpha:s",
      description: "d",
      body: "body\n",
      source: join(root, "skills", "s", "SKILL.md"),
      referencesDir: refDir,
      pluginRoot: root,
    };
    const standalone: SkillEntry = {
      name: "solo",
      description: "d",
      body: "solo body\n",
      source: join(fixture.root, "solo", "SKILL.md"),
    };
    const boot = {
      pluginIndex: new Map([["alpha", fixture.entry("alpha")]]),
      skills: [plugged, standalone],
      skillIndex: new Map([
        [plugged.name, plugged],
        [standalone.name, standalone],
      ]),
    } as unknown as BootSnapshot;
    const skillTool = makeSkillTool(boot);
    assert.equal(
      textOf(
        await skillTool.execute(
          "c",
          { name: "alpha:s", reference: "ref" },
          undefined,
          undefined,
          noCtx,
        ),
      ),
      "reference text\n" + rootLine(root),
    );
    assert.equal(
      textOf(await skillTool.execute("c", { name: "solo" }, undefined, undefined, noCtx)),
      "solo body\n",
    );
  } finally {
    fixture.cleanup();
  }
});
