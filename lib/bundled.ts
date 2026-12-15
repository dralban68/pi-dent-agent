import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { readFileSync, statSync } from "node:fs";

/**
 * The fixed implementation-defined set of bundled packages importable by name
 * from Script (specs/script-tool.md#execution-model). They are declared as
 * dependencies (specs/package.md#package-manifest) so scripts can `import` them by
 * name in an install that omits development dependencies; jiti resolves each
 * name to its installed package directory via the `alias` option.
 */
const BUNDLED = [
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
];

// Why: the spec's bundled list is bare names only; these documented subpaths are aliased in addition.
const BUNDLED_SUBPATHS = ["csv-parse/sync", "csv-stringify/sync"];

// Why: resolving `<name>/package.json` is not enough — packages whose `exports` map does not
// export `./package.json` reject that subpath, so the root is the nearest ancestor directory
// holding a package.json with a matching name.
function packageRootOf(name: string, entry: string): string | undefined {
  let dir = dirname(entry);
  while (true) {
    try {
      const pkg: { name?: string } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === name) return dir;
      // ast-grep-ignore: no-empty-catch -- probe: no package.json at this level
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
}

const PACKAGE_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;

/** The host packages of `PI_DENT_SCRIPT_PACKAGES` (specs/script-tool.md#execution-model). */
export interface HostPackages {
  aliases: Record<string, string>;
  /** specs/script-tool.md#execution-model. */
  notes: Record<string, string>;
  /** specs/script-tool.md#execution-model. */
  problems: string[];
}

const ENV = "PI_DENT_SCRIPT_PACKAGES";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a path that cannot be examined is no file
  } catch {
    return false;
  }
}

/** specs/script-tool.md#execution-model. */
function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0] ?? "";
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CONDITIONS = ["node", "import", "default", "require"];

/** specs/script-tool.md#execution-model. */
function rootExport(exports: unknown): string | undefined {
  if (typeof exports === "string") return exports;
  if (Array.isArray(exports)) {
    for (const item of exports) {
      const target = rootExport(item);
      if (target !== undefined) return target;
    }
    return undefined;
  }
  if (typeof exports !== "object" || exports === null) return undefined;
  const entries = Object.entries(exports);
  if (entries.some(([key]) => key.startsWith(".")))
    return rootExport(entries.find(([key]) => key === ".")?.[1]);
  for (const [condition, value] of entries) {
    if (!CONDITIONS.includes(condition)) continue;
    const target = rootExport(value);
    if (target !== undefined) return target;
  }
  return undefined;
}

/** Whether `target`, an `exports` target, is a `./`-relative path inside `dir` (specs/script-tool.md#execution-model). */
function isInsidePackage(dir: string, target: string): boolean {
  if (!target.startsWith("./") || target.split("/").includes("..")) return false;
  const root = resolve(dir);
  const path = resolve(root, target);
  return path === root || path.startsWith(root + sep);
}

function hostPackageTarget(name: string, dir: string): string | { problem: string } {
  const manifest = join(dir, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch (error) {
    return { problem: `${name}: cannot read ${manifest}: ${firstLine(error)}` };
  }
  // specs/script-tool.md#execution-model: a manifest that parses to anything but a JSON object is
  // refused as the cannot-read case.
  if (!isJsonObject(parsed))
    return { problem: `${name}: cannot read ${manifest}: not a JSON object` };
  const pkg: Record<string, unknown> = parsed;
  if (pkg.name !== name)
    return { problem: `${name}: ${manifest} names ${JSON.stringify(pkg.name)}` };
  // specs/script-tool.md#execution-model: with `exports`, jiti would not read an alias to the
  // directory, so the alias targets the `.` export's file.
  if (pkg.exports === undefined) return dir;
  const entry = rootExport(pkg.exports);
  if (entry === undefined) return { problem: `${name}: ${manifest} exports no "." entry` };
  if (!isInsidePackage(dir, entry))
    return {
      problem: `${name}: its "." export ${JSON.stringify(entry)} is not a relative path inside the package`,
    };
  const target = join(dir, entry);
  return isFile(target) ? target : { problem: `${name}: its "." export ${target} is not a file` };
}

/** specs/script-tool.md#execution-model. */
function isSubpath(rest: string): boolean {
  return rest.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** specs/script-tool.md#execution-model. */
function entryValue(value: unknown): { path: unknown; note?: string } | { problem: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { path: value };
  const extra = Object.keys(value).filter((field) => field !== "path" && field !== "note");
  if (extra.length > 0)
    return { problem: `unknown field ${extra.map((f) => JSON.stringify(f)).join(", ")}` };
  const note: unknown = Reflect.get(value, "note");
  if (note !== undefined && typeof note !== "string") return { problem: "note is not a string" };
  const path: unknown = Reflect.get(value, "path");
  return note === undefined || note.trim() === "" ? { path } : { path, note: note.trim() };
}

/**
 * Reads `PI_DENT_SCRIPT_PACKAGES` from `env` (specs/script-tool.md#execution-model). Entries for
 * a bundled specifier, a bad key or a bad path are refused and reported; the others are kept.
 */
export function hostPackages(env: NodeJS.ProcessEnv = process.env): HostPackages {
  const result: HostPackages = { aliases: {}, notes: {}, problems: [] };
  const raw = env[ENV];
  if (raw === undefined || raw === "") return result;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    result.problems.push(`${ENV}: not JSON: ${firstLine(error)}`);
    return result;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    result.problems.push(`${ENV}: not a JSON object`);
    return result;
  }
  for (const [key, entryRaw] of Object.entries(value)) {
    const refuse = (why: string): void => void result.problems.push(`${ENV}: ${why}`);
    const entry = entryValue(entryRaw);
    if ("problem" in entry) {
      refuse(`${key}: ${entry.problem}`);
      continue;
    }
    const { path } = entry;
    const accept = (target: string): void => {
      result.aliases[key] = target;
      if (entry.note !== undefined) result.notes[key] = entry.note;
    };
    const name = packageNameOf(key);
    if (!PACKAGE_NAME.test(name) || (key !== name && !isSubpath(key.slice(name.length + 1)))) {
      refuse(`${JSON.stringify(key)}: not a package name or subpath`);
      continue;
    }
    if (isBuiltin(name)) {
      refuse(`${key}: a Node builtin; the builtin stays`);
      continue;
    }
    if (BUNDLED.includes(name)) {
      refuse(`${key}: a bundled package; the bundled one stays`);
      continue;
    }
    if (typeof path !== "string" || !isAbsolute(path)) {
      refuse(`${key}: ${JSON.stringify(path)} is not an absolute path`);
      continue;
    }
    if (key !== name) {
      if (isFile(path)) accept(path);
      else refuse(`${key}: ${path} is not a file`);
      continue;
    }
    const target = hostPackageTarget(name, path);
    if (typeof target === "string") accept(target);
    else refuse(target.problem);
  }
  return result;
}

export function scriptImports(env: NodeJS.ProcessEnv = process.env): HostPackages {
  const host = hostPackages(env);
  return { ...host, aliases: { ...bundledAliases(), ...host.aliases } };
}

export function bundledAliases(): Record<string, string> {
  const require = createRequire(import.meta.url);
  const aliases: Record<string, string> = {};
  for (const name of BUNDLED) {
    let entry: string;
    try {
      entry = require.resolve(name);
      // ast-grep-ignore: no-catch-return-silently -- a bundled package missing from this install adds no alias, which is the empty answer
    } catch {
      continue;
    }
    const root = packageRootOf(name, entry);
    if (root === undefined) continue;
    const pkg: { main?: string } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    // specs/script-tool.md#execution-model: a package without `main` does not resolve as a
    // directory, so the alias is the entry file require.resolve found.
    aliases[name] = pkg.main === undefined ? entry : root;
  }
  // Why: jiti replaces only the bare-name prefix, so a root alias cannot map subpaths; each
  // documented subpath needs its own alias.
  for (const subpath of BUNDLED_SUBPATHS) {
    try {
      aliases[subpath] = require.resolve(subpath);
      // ast-grep-ignore: no-empty-catch -- probe: a subpath that does not resolve is not importable
    } catch {}
  }
  return aliases;
}
