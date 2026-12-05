import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

/**
 * Package manifest of specs/package.md#package-manifest and specs/package.md#entry-list: the declared entry
 * list resolves to existing files, and each bundled extension is a dependency.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  name: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  pi: { extensions: string[] };
};

const HOST_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

/** specs/package.md#entry-list: the entry list, in order. */
const SECTION_2_ENTRIES = [
  "./index.ts",
  "./node_modules/pi-dent-purse/index.ts",
  "./node_modules/pi-dent-terms/index.ts",
  "./node_modules/pi-dent-web-fetch/index.ts",
  "./node_modules/pi-dent-web-search/index.ts",
  "./node_modules/pi-anthropic-oauth/src/index.ts",
];

test("the package is pi-dent and declares exactly the specs/package.md#entry-list entries, in order, each resolving on disk", () => {
  assert.equal(manifest.name, "pi-dent-agent");
  assert.deepEqual(manifest.pi.extensions, SECTION_2_ENTRIES);
  for (const entry of manifest.pi.extensions) {
    assert.ok(existsSync(join(root, entry)), `${entry} does not resolve`);
  }
});

test("every bundled extension is a dependency reached under node_modules", () => {
  const bundled = manifest.pi.extensions.filter((entry) => entry !== "./index.ts");
  assert.ok(bundled.length > 0);
  for (const entry of bundled) {
    const name = dependencyName(entry);
    assert.ok(name in manifest.dependencies, `${name} is not a dependency`);
    assert.ok(entry.startsWith(`./node_modules/${name}/`), `${entry} is not under ${name}`);
  }
});

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

test("each bundled extension dependency is an exact version", () => {
  const bundled = manifest.pi.extensions.filter((entry) => entry !== "./index.ts");
  assert.ok(bundled.length > 0);
  for (const entry of bundled) {
    const name = dependencyName(entry);
    const spec = manifest.dependencies[name];
    assert.equal(typeof spec, "string", `${name} has a dependency spec`);
    const value = String(spec);
    assert.ok(EXACT_VERSION.test(value), `${name}: "${value}" is not an exact version`);
  }
});

test("a bundled library is a dependency with no pi.extensions entry", () => {
  assert.equal(typeof manifest.dependencies["pi-dent-markdown"], "string");
  assert.equal(
    manifest.pi.extensions.some((entry) => entry.includes("pi-dent-markdown")),
    false,
    "pi-dent-markdown has a pi.extensions entry",
  );
});

test("host packages are peers, never dependencies", () => {
  for (const name of HOST_PACKAGES) {
    assert.equal(manifest.dependencies[name], undefined, `${name} is a dependency`);
    assert.equal(manifest.peerDependencies[name], "*", `${name} is not a peer`);
  }
});

/** The packages Script imports by name (specs/script-tool.md#execution-model), plus its loader. */
const SCRIPT_PACKAGES = [
  "cheerio",
  "csv-parse",
  "csv-stringify",
  "fast-xml-parser",
  "file-type",
  "glob",
  "gray-matter",
  "ini",
  "js-yaml",
  "jsonc-parser",
  "jszip",
  "semver",
  "smol-toml",
  "jiti",
];

test("Script's bundled packages and jiti are dependencies, never development dependencies", () => {
  // The host installs the package with its development dependencies omitted
  // (specs/package.md#package-manifest), so each of these must survive an install.
  for (const name of SCRIPT_PACKAGES) {
    assert.equal(typeof manifest.dependencies[name], "string", `${name} is not a dependency`);
    assert.equal(manifest.devDependencies[name], undefined, `${name} is a devDependency`);
  }
});

test("entry module loads through pi without development dependencies installed", async (t) => {
  // specs/package.md#package-manifest: the host installs the package with devDependencies omitted
  // and supplies host peer packages itself; every import in index.ts and lib/ must resolve under
  // that layout.
  const stage = mkdtempSync(join(tmpdir(), "pi-dent-load-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  cpSync(join(root, "package.json"), join(stage, "package.json"));
  cpSync(join(root, "index.ts"), join(stage, "index.ts"));
  cpSync(join(root, "lib"), join(stage, "lib"), { recursive: true });
  const stageModules = join(stage, "node_modules");
  mkdirSync(stageModules);
  for (const name of Object.keys(manifest.dependencies)) {
    const target = join(stageModules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, "node_modules", name), target, "dir");
  }
  // The stage is also the agent directory, so the machine's global extensions stay out.
  const result = await discoverAndLoadExtensions([join(stage, "index.ts")], stage, stage);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
});

const RUNTIME_IMPORT =
  /(?:^|[\s;])(?:import|export)\s+(?!type\b)(?:[^"'`]*?\s+from\s+)?["']([^"'`]+)["']|\bimport\(\s*["']([^"'`]+)["']\s*\)/gm;

test("every bare runtime import in index.ts and lib/ is a dependency or peer dependency", () => {
  // specs/package.md#package-manifest: jiti's bare-specifier fallback can resolve a devDependency
  // that happens to sit on the host's closure during the staged load test above, so check every
  // runtime specifier directly against dependencies and peerDependencies.
  const declared = new Set([
    ...Object.keys(manifest.dependencies),
    ...Object.keys(manifest.peerDependencies),
  ]);
  const files = [join(root, "index.ts"), ...sourceFilesUnder(join(root, "lib"))];
  const undeclared: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(RUNTIME_IMPORT)) {
      const specifier = match[1] ?? match[2] ?? "";
      if (specifier === "" || specifier.startsWith(".") || specifier.startsWith("node:")) continue;
      const pkg = packageNameOf(specifier);
      if (!declared.has(pkg)) undeclared.push(`${file.slice(root.length + 1)}: ${specifier}`);
    }
  }
  assert.deepEqual(undeclared, []);
});

function sourceFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFilesUnder(full));
    else if (/\.(?:ts|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : (parts[0] ?? "");
}

/** The package name an entry path under node_modules belongs to. */
function dependencyName(entry: string): string {
  const segments = entry.split("/");
  assert.equal(segments[1], "node_modules");
  const [first = "", second = ""] = segments.slice(2);
  return first.startsWith("@") ? `${first}/${second}` : first;
}
