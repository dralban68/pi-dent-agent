import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "../../lib/engine.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { HostSession } from "../../lib/host.ts";
import { TaskRegistry } from "../../lib/registry.ts";
import { makeScriptTool, scriptDescription } from "../../lib/script-tool.ts";
import { hostPackages } from "../../lib/bundled.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";

/** Host packages of PI_DENT_SCRIPT_PACKAGES (specs/script-tool.md#execution-model). */

const ENV = "PI_DENT_SCRIPT_PACKAGES";

/** A temp root with host packages: `hostpkg` (main), `esm-only` (exports only), a stray file. */
function makePackages(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-host-packages-"));
  const main = join(root, "hostpkg");
  mkdirSync(main);
  writeFileSync(join(main, "package.json"), JSON.stringify({ name: "hostpkg", main: "lib.cjs" }));
  writeFileSync(join(main, "lib.cjs"), "exports.answer = 42;");
  writeFileSync(join(main, "extra.cjs"), "exports.extra = 'sub';");
  const esm = join(root, "esm-only");
  mkdirSync(esm);
  writeFileSync(
    join(esm, "package.json"),
    JSON.stringify({ name: "esm-only", type: "module", exports: { ".": "./entry.js" } }),
  );
  writeFileSync(join(esm, "entry.js"), "export const kind = 'esm';");
  // A file under the directory of a package that has `exports`, which no subpath entry exports.
  writeFileSync(join(esm, "other.js"), "export const other = 'esm-subpath';");
  // `exports` wins over `main`; an import-only conditional export resolves.
  const both = join(root, "both");
  mkdirSync(both);
  writeFileSync(
    join(both, "package.json"),
    JSON.stringify({
      name: "both",
      main: "legacy.cjs",
      exports: { ".": { import: "./modern.js" } },
    }),
  );
  writeFileSync(join(both, "legacy.cjs"), "exports.which = 'legacy';");
  writeFileSync(join(both, "modern.js"), "export const which = 'modern';");
  const scoped = join(root, "@sc", "pk");
  mkdirSync(scoped, { recursive: true });
  writeFileSync(join(scoped, "package.json"), JSON.stringify({ name: "@sc/pk" }));
  writeFileSync(join(scoped, "index.js"), "exports.scoped = 1;");
  writeFileSync(join(scoped, "other.js"), "exports.other = 2;");
  const fakeFs = join(root, "fs");
  mkdirSync(fakeFs);
  writeFileSync(join(fakeFs, "package.json"), JSON.stringify({ name: "fs" }));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("hostPackages: unset or empty means none, with no problem", () => {
  assert.deepEqual(hostPackages({}), { aliases: {}, notes: {}, problems: [] });
  assert.deepEqual(hostPackages({ [ENV]: "" }), { aliases: {}, notes: {}, problems: [] });
});

// specs/script-tool.md#execution-model: a value that parses to anything but a JSON object is one
// problem, exactly its own line.
test("hostPackages: a value that is not a JSON object is one problem", () => {
  for (const raw of ["[]", "42", "null", '"hostpkg"']) {
    const r = hostPackages({ [ENV]: raw });
    assert.deepEqual(r.aliases, {}, raw);
    assert.deepEqual(r.problems, [`${ENV}: not a JSON object`], raw);
  }
});

test("hostPackages: resolves names and subpaths, refuses bad entries, keeps the rest", () => {
  const p = makePackages();
  try {
    const r = hostPackages({
      [ENV]: JSON.stringify({
        hostpkg: join(p.root, "hostpkg"),
        "esm-only": join(p.root, "esm-only"),
        "hostpkg/extra": join(p.root, "hostpkg", "extra.cjs"),
        wrongname: join(p.root, "hostpkg"),
        missing: join(p.root, "nope"),
        relative: "hostpkg",
        "hostpkg/gone": join(p.root, "hostpkg", "gone.cjs"),
        glob: join(p.root, "hostpkg"),
        "csv-parse/sync": join(p.root, "hostpkg", "extra.cjs"),
        "../evil": join(p.root, "hostpkg"),
        fs: join(p.root, "fs"),
        "hostpkg/": join(p.root, "hostpkg", "extra.cjs"),
        "hostpkg/../x": join(p.root, "hostpkg", "extra.cjs"),
        numeric: 42,
        both: join(p.root, "both"),
        "@sc/pk": join(p.root, "@sc", "pk"),
        "@sc/pk/other": join(p.root, "@sc", "pk", "other.js"),
      }),
    });
    assert.deepEqual(r.aliases, {
      hostpkg: join(p.root, "hostpkg"),
      "esm-only": join(p.root, "esm-only", "entry.js"),
      "hostpkg/extra": join(p.root, "hostpkg", "extra.cjs"),
      both: join(p.root, "both", "modern.js"),
      "@sc/pk": join(p.root, "@sc", "pk"),
      "@sc/pk/other": join(p.root, "@sc", "pk", "other.js"),
    });
    const refused = [
      "wrongname",
      "missing",
      "relative",
      "hostpkg/gone",
      "glob",
      "csv-parse/sync",
      "../evil",
      "fs",
      "hostpkg/",
      "hostpkg/../x",
      "numeric",
    ];
    assert.equal(r.problems.length, refused.length, r.problems.join("\n"));
    for (const [i, key] of refused.entries())
      assert.ok(r.problems[i]?.includes(key), `${key}: ${r.problems[i]}`);
  } finally {
    p.cleanup();
  }
});

test("scriptDescription names the host packages next to the bundled ones", () => {
  assert.match(scriptDescription([]), /smol-toml; any other package/);
  assert.match(
    scriptDescription(["xlsx", "xlsx/sub"]),
    /smol-toml; the host packages xlsx, xlsx\/sub; any other/,
  );
  assert.match(
    scriptDescription(["xlsx", "xlsx/sub"], { xlsx: "use buffers" }),
    /smol-toml; the host packages xlsx \(use buffers\), xlsx\/sub; any other/,
  );
});

test("specs/script-tool.md#model-texts: the description states how a script delivers its result", () => {
  assert.ok(
    scriptDescription([]).includes(
      "Inline `code` is an ES module whose top level also accepts `return`: deliver the result with `return <expr>`, `export default <expr>`, or a final top-level expression (not in a body with a top-level `await` or `return`).",
    ),
  );
});

test("hostPackages: an object entry carries path and an optional note; other shapes are refused", () => {
  const p = makePackages();
  try {
    const dir = join(p.root, "hostpkg");
    const r = hostPackages({
      [ENV]: JSON.stringify({
        hostpkg: { path: dir, note: "  answers 42  " },
        "hostpkg/extra": { path: join(dir, "extra.cjs"), note: " " },
        "esm-only": { path: join(p.root, "esm-only"), extra: 1 },
        "@sc/pk": { path: join(p.root, "@sc", "pk"), note: 5 },
        both: { note: "no path" },
      }),
    });
    assert.deepEqual(r.aliases, { hostpkg: dir, "hostpkg/extra": join(dir, "extra.cjs") });
    assert.deepEqual(r.notes, { hostpkg: "answers 42" });
    assert.deepEqual(r.problems, [
      `${ENV}: esm-only: unknown field "extra"`,
      `${ENV}: @sc/pk: note is not a string`,
      `${ENV}: both: undefined is not an absolute path`,
    ]);
  } finally {
    p.cleanup();
  }
});

// A manifest that parses to anything but a JSON object (null, an array, a number) is refused as
// the cannot-read case, its message saying so; the other entries of the same value still resolve
// (specs/script-tool.md#execution-model).
test("hostPackages: a manifest that is not a JSON object refuses its entry and keeps the rest", () => {
  const p = makePackages();
  try {
    const broken: Array<[string, string]> = [
      ["broken-null", "null"],
      ["broken-array", "[1, 2]"],
      ["broken-number", "42"],
    ];
    for (const [dir, manifest] of broken) {
      mkdirSync(join(p.root, dir));
      writeFileSync(join(p.root, dir, "package.json"), manifest);
    }
    const r = hostPackages({
      [ENV]: JSON.stringify({
        "broken-null": join(p.root, "broken-null"),
        "broken-array": join(p.root, "broken-array"),
        "broken-number": join(p.root, "broken-number"),
        hostpkg: join(p.root, "hostpkg"),
      }),
    });
    assert.deepEqual(r.aliases, { hostpkg: join(p.root, "hostpkg") });
    assert.deepEqual(r.notes, {});
    assert.deepEqual(r.problems, [
      `${ENV}: broken-null: cannot read ${join(p.root, "broken-null", "package.json")}: not a JSON object`,
      `${ENV}: broken-array: cannot read ${join(p.root, "broken-array", "package.json")}: not a JSON object`,
      `${ENV}: broken-number: cannot read ${join(p.root, "broken-number", "package.json")}: not a JSON object`,
    ]);
  } finally {
    p.cleanup();
  }
});

// specs/script-tool.md#execution-model: the description follows an accepted specifier with its own
// note; a package named after an `Object.prototype` key has none, and inherits none.
test("Script: a host package named constructor or toString gets no inherited note", () => {
  const p = makePackages();
  const saved = process.env[ENV];
  const names = ["constructor", "toString"];
  for (const name of names) {
    mkdirSync(join(p.root, name));
    writeFileSync(join(p.root, name, "package.json"), JSON.stringify({ name }));
    writeFileSync(join(p.root, name, "index.js"), "exports.value = 1;");
  }
  process.env[ENV] = JSON.stringify(
    Object.fromEntries(names.map((name) => [name, join(p.root, name)])),
  );
  try {
    const tool = makeTool(p.root);
    assert.match(tool.description, /the host packages constructor, toString; any other package/);
    assert.doesNotMatch(tool.description, /native code/);
  } finally {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    p.cleanup();
  }
});

// specs/script-tool.md#execution-model: a `.` export target Node would refuse — one that is not a
// `./` path, has a `..` segment, or resolves outside the package directory — refuses the entry,
// even when a file is at the path it names.
test("hostPackages: a `.` export target that leaves the package is refused", () => {
  const p = makePackages();
  try {
    mkdirSync(join(p.root, "outside"));
    writeFileSync(join(p.root, "outside", "evil.js"), "exports.evil = 1;");
    const escapes: Array<[string, string]> = [
      ["escape-parent", "../outside/evil.js"],
      ["escape-dotdot", "./lib/../../outside/evil.js"],
      ["no-dot-slash", "entry.js"],
    ];
    for (const [dir, target] of escapes) {
      mkdirSync(join(p.root, dir));
      writeFileSync(
        join(p.root, dir, "package.json"),
        JSON.stringify({ name: dir, exports: { ".": target } }),
      );
      // The file the target names exists too, so only the shape of the target decides.
      writeFileSync(join(p.root, dir, "entry.js"), "export const entry = 1;");
    }
    const r = hostPackages({
      [ENV]: JSON.stringify({
        "escape-parent": join(p.root, "escape-parent"),
        "escape-dotdot": join(p.root, "escape-dotdot"),
        "no-dot-slash": join(p.root, "no-dot-slash"),
        hostpkg: join(p.root, "hostpkg"),
      }),
    });
    assert.deepEqual(r.aliases, { hostpkg: join(p.root, "hostpkg") });
    assert.deepEqual(r.problems, [
      `${ENV}: escape-parent: its "." export "../outside/evil.js" is not a relative path inside the package`,
      `${ENV}: escape-dotdot: its "." export "./lib/../../outside/evil.js" is not a relative path inside the package`,
      `${ENV}: no-dot-slash: its "." export "entry.js" is not a relative path inside the package`,
    ]);
  } finally {
    p.cleanup();
  }
});

// specs/script-tool.md#execution-model: one problem line per refused entry, with the text its row
// of the problem table states.
test("hostPackages: each refusal reports its problem-table line", () => {
  const p = makePackages();
  try {
    mkdirSync(join(p.root, "noname"));
    writeFileSync(join(p.root, "noname", "package.json"), JSON.stringify({ main: "x.cjs" }));
    mkdirSync(join(p.root, "noroot"));
    writeFileSync(
      join(p.root, "noroot", "package.json"),
      JSON.stringify({ name: "noroot", exports: { "./other.js": "./other.js" } }),
    );
    mkdirSync(join(p.root, "missingdot"));
    writeFileSync(
      join(p.root, "missingdot", "package.json"),
      JSON.stringify({ name: "missingdot", exports: { ".": "./absent.js" } }),
    );
    const r = hostPackages({
      [ENV]: JSON.stringify({
        fs: join(p.root, "fs"),
        glob: join(p.root, "hostpkg"),
        "../evil": join(p.root, "hostpkg"),
        noname: join(p.root, "noname"),
        noroot: join(p.root, "noroot"),
        missingdot: join(p.root, "missingdot"),
        "hostpkg/gone": join(p.root, "hostpkg", "gone.cjs"),
        relative: "hostpkg",
        hostpkg: join(p.root, "hostpkg"),
      }),
    });
    assert.deepEqual(r.aliases, { hostpkg: join(p.root, "hostpkg") });
    assert.deepEqual(r.problems, [
      `${ENV}: fs: a Node builtin; the builtin stays`,
      `${ENV}: glob: a bundled package; the bundled one stays`,
      `${ENV}: "../evil": not a package name or subpath`,
      `${ENV}: noname: ${join(p.root, "noname", "package.json")} names undefined`,
      `${ENV}: noroot: ${join(p.root, "noroot", "package.json")} exports no "." entry`,
      `${ENV}: missingdot: its "." export ${join(p.root, "missingdot", "absent.js")} is not a file`,
      `${ENV}: hostpkg/gone: ${join(p.root, "hostpkg", "gone.cjs")} is not a file`,
      `${ENV}: relative: "hostpkg" is not an absolute path`,
    ]);
  } finally {
    p.cleanup();
  }
});

/** The first line of the error `JSON.parse(raw)` raises, the spec's `<message>` of `not JSON`. */
function parseErrorLine(raw: string): string {
  try {
    JSON.parse(raw);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return text.split("\n")[0] ?? "";
  }
  return "";
}

// specs/script-tool.md#execution-model: a value that does not parse as JSON is a problem of its own,
// never a value that parses to anything but a JSON object.
test('hostPackages: unparsable JSON is "not JSON", never "not a JSON object"', () => {
  const raw = '{"hostpkg": }';
  const r = hostPackages({ [ENV]: raw });
  assert.deepEqual(r.aliases, {});
  assert.deepEqual(r.problems, [`${ENV}: not JSON: ${parseErrorLine(raw)}`]);
  assert.doesNotMatch(r.problems[0] ?? "", /not a JSON object/);
});

// specs/script-tool.md#execution-model: an unkeyed subpath of a package that has `exports` does not
// resolve, even when the file is under its directory.
test("Script: an unkeyed subpath of a package with exports does not resolve", async () => {
  const p = makePackages();
  const saved = process.env[ENV];
  process.env[ENV] = JSON.stringify({ "esm-only": join(p.root, "esm-only") });
  try {
    const tool = makeTool(p.root);
    const r: ToolResult = await tool.execute(
      "call-1",
      {
        cwd: p.root,
        code: `
          let outcome: string;
          try {
            await import("esm-only/other.js");
            outcome = "resolved";
          } catch {
            outcome = "refused";
          }
          export default outcome;
        `,
      } as never,
      undefined,
      undefined,
      undefined as unknown as ExtensionToolContext,
    );
    assert.equal(r.details.exitReason, "ok", JSON.stringify(r.content));
    assert.equal(r.details.returnValue, "refused", String(r.details.stderr));
  } finally {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    p.cleanup();
  }
});

function makeTool(root: string): ReturnType<typeof makeScriptTool> {
  const host = {
    cwd: () => root,
    sessionId: () => "sess-test",
    sessionFile: () => undefined,
    sessionDir: () => root,
    activeTools: () => ["Script"],
    notify: () => {},
  } as unknown as HostSession;
  const registry = new TaskRegistry(() => host);
  return makeScriptTool({
    catalog: livePluginCatalog(),
    registry: () => registry,
    hostProvider: () => host,
    cohortFor: (id) => `cohort-${id}`,
    agentDir: () => join(root, "agent"),
  });
}

test("Script imports host packages and reports refused entries on stderr", async () => {
  const p = makePackages();
  const saved = process.env[ENV];
  process.env[ENV] = JSON.stringify({
    hostpkg: join(p.root, "hostpkg"),
    "esm-only": join(p.root, "esm-only"),
    "hostpkg/extra": join(p.root, "hostpkg", "extra.cjs"),
    missing: join(p.root, "nope"),
    both: join(p.root, "both"),
    "@sc/pk": join(p.root, "@sc", "pk"),
  });
  try {
    const tool = makeTool(p.root);
    assert.match(
      tool.description,
      /the host packages hostpkg, esm-only, hostpkg\/extra, both, @sc\/pk;/,
    );
    const r: ToolResult = await tool.execute(
      "call-1",
      {
        cwd: p.root,
        code: `
          import { answer } from "hostpkg";
          import { kind } from "esm-only";
          import { extra } from "hostpkg/extra";
          import { which } from "both";
          import { scoped } from "@sc/pk";
          // An unkeyed subpath of a package without exports: the path under its directory.
          const { other } = await import("@sc/pk/other.js");
          export default { answer, kind, extra, which, scoped, other };
        `,
      } as never,
      undefined,
      undefined,
      undefined as unknown as ExtensionToolContext,
    );
    assert.equal(r.details.exitReason, "ok", JSON.stringify(r.content));
    assert.deepEqual(r.details.returnValue, {
      answer: 42,
      kind: "esm",
      extra: "sub",
      which: "modern",
      scoped: 1,
      other: 2,
    });
    assert.match(String(r.details.stderr), /^PI_DENT_SCRIPT_PACKAGES: missing: /);
  } finally {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    p.cleanup();
  }
});

// specs/script-tool.md#execution-model: a Script call writes its problems on every call.
test("Script writes a host-package problem to stderr on every call", async () => {
  const p = makePackages();
  const saved = process.env[ENV];
  process.env[ENV] = JSON.stringify({ relative: "hostpkg" });
  try {
    const tool = makeTool(p.root);
    for (const id of ["call-1", "call-2"]) {
      const r: ToolResult = await tool.execute(
        id,
        { cwd: p.root, code: "export default 1;" } as never,
        undefined,
        undefined,
        undefined as unknown as ExtensionToolContext,
      );
      assert.equal(r.details.exitReason, "ok", JSON.stringify(r.content));
      assert.match(
        String(r.details.stderr),
        /^PI_DENT_SCRIPT_PACKAGES: relative: "hostpkg" is not an absolute path/,
      );
    }
  } finally {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    p.cleanup();
  }
});

// specs/script-tool.md#execution-model and specs/package.md#worker-execargv: the host-package
// problem still leads stderr when the worker's start fails before any worker exists.
test("Script writes a host-package problem even when the worker execArgv is invalid", async () => {
  const p = makePackages();
  const saved = process.env[ENV];
  const savedArgv = process.env.PI_DENT_WORKER_EXECARGV;
  process.env[ENV] = "{";
  process.env.PI_DENT_WORKER_EXECARGV = "[1]";
  try {
    const r: ToolResult = await makeTool(p.root).execute(
      "call-1",
      { cwd: p.root, code: "export default 1;" } as never,
      undefined,
      undefined,
      undefined as unknown as ExtensionToolContext,
    );
    assert.equal(r.details.exitReason, "threw", JSON.stringify(r.content));
    const stderr = String(r.details.stderr);
    assert.match(stderr, /^PI_DENT_SCRIPT_PACKAGES: /);
    assert.match(stderr, /PI_DENT_WORKER_EXECARGV must be a JSON array of strings: /);
  } finally {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    if (savedArgv === undefined) delete process.env.PI_DENT_WORKER_EXECARGV;
    else process.env.PI_DENT_WORKER_EXECARGV = savedArgv;
    p.cleanup();
  }
});
