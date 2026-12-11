import { isValidName } from "./catalogs.ts";
import { type Diagnostic, isPlainObject } from "./util.ts";

/**
 * The plugin dependencies of one manifest (specs/plugin.md#plugin-dependencies): npm packages at
 * exact versions, the programs a plugin's scripts start, and other plugins, read from the
 * manifest's `dependencies` key and reported by the plugin inventory (specs/plugin.md#shape).
 * Nothing here installs, downloads, or looks up a declared package or program, and nothing checks
 * whether a declared plugin is admitted: the declaration is data, not a resolution step.
 */

/** One `packages` entry of a valid declaration (specs/plugin.md#plugin-dependencies). */
interface PluginDependencyPackage {
  name: string;
  version: string;
}

/** One `programs` entry of a valid declaration, `purpose` trimmed and absent optional keys nulled. */
interface PluginProgram {
  name: string;
  purpose: string | null;
  url: string | null;
}

/** One `plugins` entry of a valid declaration (specs/plugin.md#plugin-dependencies). */
interface DependencyPlugin {
  namespace: string;
  version: string;
}

/** A manifest's plugin dependencies, valid or not (specs/plugin.md#shape). */
export interface PluginDependencies {
  packages: PluginDependencyPackage[];
  programs: PluginProgram[] | null;
  /** Empty when `plugins` is absent, or `dependencies` is absent or not valid; always present. */
  plugins: DependencyPlugin[];
  /** The reason an invalid `dependencies` was ignored; null when it is valid or absent. */
  problem: string | null;
}

const DEPENDENCIES_KEYS = ["packages", "programs", "plugins"];
const PROGRAM_KEYS = ["name", "purpose", "url"];
const PACKAGES_MAX = 200;
const PROGRAMS_MAX = 50;
const PLUGINS_MAX = 200;
const PACKAGE_NAME_MAX = 214;
const PACKAGE_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const VERSION_MAX = 256;
/** The [SemVer] grammar's `<valid semver>` without build metadata: no range, tag, or URL. */
const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const PURPOSE_MAX = 200;
const URL_MAX = 2048;

/** Whether `name` is a package name (specs/plugin.md#plugin-dependencies). */
function isPackageName(name: string): boolean {
  if (name.length > PACKAGE_NAME_MAX || !PACKAGE_NAME.test(name)) return false;
  const slash = name.lastIndexOf("/");
  const base = slash === -1 ? name : name.slice(slash + 1);
  return base.toLowerCase() !== "node_modules";
}

/** Whether `value` is an exact version: `<valid semver>` of at most 256 characters, no build metadata. */
function isExactVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= VERSION_MAX &&
    !value.includes("+") &&
    EXACT_VERSION.test(value)
  );
}

/** Whether `value` is a plugin version: an exact version, or `"*"` for no version constraint. */
function isPluginVersion(value: unknown): value is string {
  return value === "*" || isExactVersion(value);
}

/**
 * The entries of one `plugins` object, or the `<reason>` it is not valid (specs/plugin.md#plugin-dependencies):
 * each key a plugin namespace that is not the declaring plugin's own, each value an exact version
 * or `"*"`, checked in key order. A declared plugin need not be admitted anywhere.
 */
function parsePlugins(
  raw: unknown,
  pluginName: string,
): { plugins: DependencyPlugin[] } | { reason: string } {
  if (!isPlainObject(raw)) return { reason: "plugins is not an object" };
  const namespaces = Object.keys(raw);
  if (namespaces.length > PLUGINS_MAX) return { reason: "plugins has more than 200 entries" };
  const plugins: DependencyPlugin[] = [];
  for (const namespace of namespaces) {
    if (!isValidName(namespace)) {
      return { reason: `plugins: ${JSON.stringify(namespace)} is not a plugin namespace` };
    }
    if (namespace === pluginName) {
      return { reason: `plugins: ${JSON.stringify(namespace)} names this plugin` };
    }
    const version = raw[namespace];
    if (!isPluginVersion(version)) {
      return {
        reason: `plugins: ${JSON.stringify(namespace)} has the version ${JSON.stringify(version)}, which is neither an exact version nor "*"`,
      };
    }
    plugins.push({ namespace, version });
  }
  return { plugins };
}

/**
 * Whether `value` is a string containing no white space that parses as an `https:` URL with a
 * non-empty host, and, when `maxLength` is given, of at most `maxLength` characters: a program
 * entry's `url` (specs/plugin.md#plugin-dependencies) or a plugin MCP server's `url`
 * (specs/plugin.md#plugin-manifest), whose caller reports the miss as its own diagnostic.
 */
export function isHttpsUrl(value: unknown, maxLength?: number): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (maxLength !== undefined && value.length > maxLength) return false;
  if (/\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname !== "";
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a url that does not parse is invalid, and each caller reports the entry as invalid or skipped
  } catch {
    return false;
  }
}

/**
 * One `programs` entry shaped as the inventory reports it, or undefined when it is not valid
 * (specs/plugin.md#plugin-dependencies). Unknown keys do not make it invalid.
 */
function parseProgram(value: unknown): PluginProgram | undefined {
  if (!isPlainObject(value)) return undefined;
  const name = value.name;
  if (typeof name !== "string" || !PROGRAM_NAME.test(name)) return undefined;
  let purpose: string | null = null;
  if (value.purpose !== undefined) {
    if (typeof value.purpose !== "string") return undefined;
    purpose = value.purpose.trim();
    if (purpose.length < 1 || purpose.length > PURPOSE_MAX) return undefined;
  }
  let url: string | null = null;
  if (value.url !== undefined) {
    if (!isHttpsUrl(value.url, URL_MAX)) return undefined;
    url = value.url;
  }
  return { name, purpose, url };
}

/**
 * Parse a manifest's `dependencies` key (specs/plugin.md#plugin-dependencies): the valid
 * declaration, or an empty one carrying the reason it was ignored, with the plugin still
 * loading. `<pluginName>` is the manifest's valid `name`, the declaring plugin's namespace. An
 * invalid declaration reports one diagnostic and none of its unknown-key diagnostics; unknown
 * keys of a valid one are reported, `dependencies` first.
 */
export function parsePluginDependencies(
  raw: unknown,
  manifestPath: string,
  pluginName: string,
  diagnostics: Diagnostic[],
): PluginDependencies {
  const empty = (problem: string | null): PluginDependencies => ({
    packages: [],
    programs: null,
    plugins: [],
    problem,
  });
  const invalid = (reason: string): PluginDependencies => {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${manifestPath}: invalid dependencies ignored: ${reason}`,
    });
    return empty(reason);
  };
  if (raw === undefined) return empty(null);
  if (!isPlainObject(raw)) return invalid("not an object");
  // Unknown-key diagnostics belong to a declaration that is valid: collect them, report last.
  const unknownMessages: string[] = [];
  const unknownDependencies = Object.keys(raw).filter((key) => !DEPENDENCIES_KEYS.includes(key));
  if (unknownDependencies.length > 0) {
    unknownMessages.push(`dependencies: unknown keys ${unknownDependencies.join(", ")} ignored`);
  }

  const rawPackages = raw.packages;
  const packages: PluginDependencyPackage[] = [];
  if (rawPackages !== undefined) {
    if (!isPlainObject(rawPackages)) return invalid("packages is not an object");
    const names = Object.keys(rawPackages);
    if (names.length > PACKAGES_MAX) return invalid("packages has more than 200 entries");
    for (const name of names) {
      if (!isPackageName(name)) {
        return invalid(`packages: ${JSON.stringify(name)} is not a package name`);
      }
      const version = rawPackages[name];
      if (!isExactVersion(version)) {
        return invalid(
          `packages: ${JSON.stringify(name)} has the version ${JSON.stringify(version)}, which is not an exact version`,
        );
      }
      packages.push({ name, version });
    }
  }

  const rawPrograms = raw.programs;
  let programs: PluginProgram[] | null = null;
  if (rawPrograms !== undefined) {
    if (!Array.isArray(rawPrograms)) return invalid("programs is not an array");
    if (rawPrograms.length > PROGRAMS_MAX) return invalid("programs has more than 50 entries");
    const entries: PluginProgram[] = [];
    for (const [index, entry] of rawPrograms.entries()) {
      const program = parseProgram(entry);
      if (program === undefined) return invalid(`programs: entry ${index + 1} is not valid`);
      entries.push(program);
      if (isPlainObject(entry)) {
        const unknown = Object.keys(entry).filter((key) => !PROGRAM_KEYS.includes(key));
        if (unknown.length > 0) {
          unknownMessages.push(
            `dependencies.programs[${index + 1}]: unknown keys ${unknown.join(", ")} ignored`,
          );
        }
      }
    }
    const seen = new Set<string>();
    for (const program of entries) {
      if (seen.has(program.name)) {
        return invalid(`programs names ${JSON.stringify(program.name)} twice`);
      }
      seen.add(program.name);
    }
    programs = entries;
  }

  const rawPlugins = raw.plugins;
  let plugins: DependencyPlugin[] = [];
  if (rawPlugins !== undefined) {
    const parsedPlugins = parsePlugins(rawPlugins, pluginName);
    if ("reason" in parsedPlugins) return invalid(parsedPlugins.reason);
    plugins = parsedPlugins.plugins;
  }

  for (const message of unknownMessages) {
    diagnostics.push({ level: "warning", message: `plugins: ${manifestPath}: ${message}` });
  }
  return { packages, programs, plugins, problem: null };
}
