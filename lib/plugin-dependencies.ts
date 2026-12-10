import { type Diagnostic, isPlainObject } from "./util.ts";

/**
 * The plugin dependencies of one manifest (specs/plugin.md#plugin-dependencies): the programs a
 * plugin's scripts start, read from the manifest's `dependencies` key and reported by the plugin
 * inventory (specs/plugin.md#shape). Nothing here installs, downloads, or looks up a program.
 */

/** One `programs` entry of a valid declaration, `purpose` trimmed and absent optional keys nulled. */
export interface PluginProgram {
  name: string;
  purpose: string | null;
  url: string | null;
}

/** A manifest's plugin dependencies, valid or not (specs/plugin.md#shape). */
export interface PluginDependencies {
  programs: PluginProgram[] | null;
  /** The reason an invalid `dependencies` was ignored; null when it is valid or absent. */
  problem: string | null;
}

const DEPENDENCIES_KEYS = ["programs"];
const PROGRAM_KEYS = ["name", "purpose", "url"];
const PROGRAMS_MAX = 50;
const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const PURPOSE_MAX = 200;
const URL_MAX = 2048;

/** Whether `value` is a string of at most 2048 characters, no white space, parsing as an `https:` URL with a host. */
function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX) return false;
  if (/\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname !== "";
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
    if (!isHttpsUrl(value.url)) return undefined;
    url = value.url;
  }
  return { name, purpose, url };
}

/**
 * Parse a manifest's `dependencies` key (specs/plugin.md#plugin-dependencies): the valid
 * declaration, or an empty one carrying the reason it was ignored, with the plugin still
 * loading. An invalid declaration reports one diagnostic and none of its unknown-key
 * diagnostics; unknown keys of a valid one are reported, `dependencies` first.
 */
export function parsePluginDependencies(
  raw: unknown,
  manifestPath: string,
  diagnostics: Diagnostic[],
): PluginDependencies {
  const empty = (problem: string | null): PluginDependencies => ({
    programs: null,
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

  for (const message of unknownMessages) {
    diagnostics.push({ level: "warning", message: `plugins: ${manifestPath}: ${message}` });
  }
  return { programs, problem: null };
}
