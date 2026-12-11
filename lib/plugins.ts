import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  isDirectory,
  isRegularFile,
  isValidName,
  markdownFileNames,
  parseMarkdown,
  unknownFrontmatterKeys,
} from "./catalogs.ts";
import {
  attributeKey,
  type BootConfig,
  mergedObject,
  readConfigDetailed,
  unknownKeysMessage,
} from "./config.ts";
import { parsePluginDependencies, type PluginDependencies } from "./plugin-dependencies.ts";
import { type Diagnostic, errorCode, errorMessage, isPlainObject } from "./util.ts";

/**
 * Plugin discovery, catalog, and argument substitution per specs/plugin.md and
 * specs/plugin-tool.md: configuration-driven discovery from `pi-dent.conf`,
 * manifest validation with skip-and-report rules, namespace identity dedupe, the
 * boot-snapshot catalog of admitted plugins by namespace, command enumeration,
 * and argument tokenization with single-pass argument substitution.
 */

export interface PluginCommand {
  /** Basename of the `commands/*.md` resource without the `.md` extension. */
  name: string;
  description?: string | undefined;
  /** Absolute resource path; the body is read fresh at invocation. */
  file: string;
}

export interface PluginMcpOAuth {
  /** Pre-registered OAuth client ID. */
  clientId: string;
  /** Optional requested OAuth scopes. */
  scope?: string;
  /** Optional OAuth callback URL (passed to the host's MCP support as `callbackUrl`). */
  callbackUrl?: string;
}

export interface PluginMcpServer {
  /** Server key in `mcpServers` (specs/plugin.md#plugin-manifest). */
  name: string;
  /** Validated `https:` URL verbatim. */
  url: string;
  /** Validated headers when declared (non-empty names, string values not starting with `!`). */
  headers?: Record<string, string>;
  auth?: "oauth";
  /** Optional OAuth client settings when `auth` is `"oauth"`. */
  oauth?: PluginMcpOAuth;
  description?: string;
}

export interface PluginEntry {
  /** The manifest `name`: the plugin identity and `Plugin` tool namespace (specs/plugin.md#identity-namespace). */
  name: string;
  /** Absolute plugin directory (the manifest's parent). */
  root: string;
  commands: PluginCommand[];
  /** The normalized root `context.md` text (specs/plugin.md#plugin-context); undefined when there is none. */
  context?: string | undefined;
  /** Valid `mcpServers` declarations from `plugin.json` in UTF-16 key order (specs/plugin.md#plugin-manifest). */
  mcpServers?: PluginMcpServer[] | undefined;
}

export interface PluginCatalog {
  /** Admitted plugins in discovery order. */
  plugins: PluginEntry[];
  /** Namespace -> first admitted plugin (shared namespaces route here). */
  byNamespace: Map<string, PluginEntry>;
}

function skip(diagnostics: Diagnostic[], dir: string, reason: string): void {
  diagnostics.push({ level: "warning", message: `plugins: ${dir}: skipped (${reason})` });
}

const MANIFEST_KEYS = [
  "name",
  "description",
  "version",
  "author",
  "displayName",
  "icon",
  "mcpServers",
  "dependencies",
  // Read by the plugin's UI host, not by pi-dent-agent (specs/plugin.md#plugin-manifest).
  "permissions",
];
const MCP_SERVER_KEYS = ["url", "headers", "auth", "oauth", "description"];
const MCP_OAUTH_KEYS = ["clientId", "scope", "callbackUrl"];

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || /\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname !== "";
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a url that does not parse is invalid, and the caller reports the entry as skipped
  } catch {
    return false;
  }
}

function isValidOAuthCallbackUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || /\s/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") return false;
    if (parsed.protocol === "https:") return parsed.hostname !== "";
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]"
      );
    }
    return false;
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a url that does not parse is invalid, and the caller reports the entry as skipped
  } catch {
    return false;
  }
}

// oxlint-disable-next-line max-lines-per-function -- accepted size debt: MCP server config parser
function parseMcpServers(
  raw: unknown,
  manifestPath: string,
  diagnostics: Diagnostic[],
): PluginMcpServer[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${manifestPath}: mcpServers must be an object; ignored`,
    });
    return [];
  }
  const servers: PluginMcpServer[] = [];
  for (const name of Object.keys(raw).toSorted(byCodeUnit)) {
    const value = raw[name];
    if (!isValidName(name)) {
      diagnostics.push({
        level: "warning",
        message: `plugins: ${manifestPath}: mcpServers.${name}: invalid server name; skipped`,
      });
      continue;
    }
    if (!isPlainObject(value)) {
      diagnostics.push({
        level: "warning",
        message: `plugins: ${manifestPath}: mcpServers.${name}: entry must be an object; skipped`,
      });
      continue;
    }
    const unknown = Object.keys(value).filter((key) => !MCP_SERVER_KEYS.includes(key));
    if (unknown.length > 0) {
      diagnostics.push({
        level: "warning",
        message: `plugins: ${manifestPath}: mcpServers.${name}: unknown keys ${unknown.join(", ")} ignored`,
      });
    }
    if (!isValidHttpsUrl(value.url)) {
      diagnostics.push({
        level: "warning",
        message: `plugins: ${manifestPath}: mcpServers.${name}: url must be a valid https URL with non-empty host and no whitespace; skipped`,
      });
      continue;
    }
    let headers: Record<string, string> | undefined;
    if (value.headers !== undefined) {
      if (!isPlainObject(value.headers)) {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: headers must be an object; skipped`,
        });
        continue;
      }
      const parsedHeaders: Record<string, string> = {};
      let headerError: string | undefined;
      for (const headerName of Object.keys(value.headers).toSorted(byCodeUnit)) {
        const headerVal = value.headers[headerName];
        if (headerName.trim() === "") {
          headerError = "header name must be non-empty";
          break;
        }
        if (typeof headerVal !== "string") {
          headerError = `header "${headerName}" value must be a string`;
          break;
        }
        if (headerVal.startsWith("!")) {
          headerError = `header "${headerName}" value starting with "!" is forbidden`;
          break;
        }
        if (headerVal.includes("$")) {
          headerError = `header "${headerName}" value containing "$" is forbidden`;
          break;
        }
        parsedHeaders[headerName] = headerVal;
      }
      if (headerError !== undefined) {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: ${headerError}; skipped`,
        });
        continue;
      }
      headers = parsedHeaders;
    }
    let auth: "oauth" | undefined;
    if (value.auth !== undefined) {
      if (value.auth !== "oauth") {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: auth must be "oauth"; skipped`,
        });
        continue;
      }
      auth = "oauth";
    }
    let oauth: PluginMcpOAuth | undefined;
    if (value.oauth !== undefined) {
      if (auth !== "oauth") {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: oauth requires auth "oauth"; skipped`,
        });
        continue;
      }
      if (!isPlainObject(value.oauth)) {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: oauth must be an object; skipped`,
        });
        continue;
      }
      const unknownOAuth = Object.keys(value.oauth).filter((key) => !MCP_OAUTH_KEYS.includes(key));
      if (unknownOAuth.length > 0) {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}.oauth: unknown keys ${unknownOAuth.join(", ")} ignored`,
        });
      }
      if (typeof value.oauth.clientId !== "string" || value.oauth.clientId.trim() === "") {
        diagnostics.push({
          level: "warning",
          message: `plugins: ${manifestPath}: mcpServers.${name}: oauth.clientId must be a non-empty string; skipped`,
        });
        continue;
      }
      let scope: string | undefined;
      if (value.oauth.scope !== undefined) {
        if (typeof value.oauth.scope !== "string" || value.oauth.scope.trim() === "") {
          diagnostics.push({
            level: "warning",
            message: `plugins: ${manifestPath}: mcpServers.${name}: oauth.scope must be a non-empty string; skipped`,
          });
          continue;
        }
        scope = value.oauth.scope;
      }
      let callbackUrl: string | undefined;
      if (value.oauth.callbackUrl !== undefined) {
        if (!isValidOAuthCallbackUrl(value.oauth.callbackUrl)) {
          diagnostics.push({
            level: "warning",
            message: `plugins: ${manifestPath}: mcpServers.${name}: oauth.callbackUrl must be a valid https or loopback http URL; skipped`,
          });
          continue;
        }
        callbackUrl = value.oauth.callbackUrl;
      }
      oauth = {
        clientId: value.oauth.clientId,
        ...(scope === undefined ? {} : { scope }),
        ...(callbackUrl === undefined ? {} : { callbackUrl }),
      };
    }
    const description = typeof value.description === "string" ? value.description : undefined;
    servers.push({
      name,
      url: value.url,
      ...(headers === undefined ? {} : { headers }),
      ...(auth === undefined ? {} : { auth }),
      ...(oauth === undefined ? {} : { oauth }),
      ...(description === undefined ? {} : { description }),
    });
  }
  return servers;
}

/** The plugin manifest fields of an admitted plugin (specs/plugin.md#plugin-manifest), raw: the inventory shapes them. */
export interface PluginManifest {
  name: string;
  /** The manifest `description` verbatim, whatever its type; kept when it is a string. */
  description?: unknown;
  version?: unknown;
  author?: unknown;
  /** The trimmed `displayName` when valid (specs/plugin.md#plugin-manifest); absent otherwise. */
  displayName?: string;
  /** The `icon` glyph when valid (specs/plugin.md#plugin-manifest); absent otherwise. */
  icon?: string;
  /** Validated `mcpServers` entries in UTF-16 key order. */
  mcpServers: PluginMcpServer[];
  /** The `dependencies` declaration, present and valid or not (specs/plugin.md#plugin-dependencies). */
  dependencies: PluginDependencies;
}

const DISPLAY_NAME_MAX = 60;
const ICON_MAX = 16;

/** The trimmed `displayName` when it satisfies specs/plugin.md#plugin-manifest, else undefined. */
function validDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const length = [...text].length;
  if (length < 1 || length > DISPLAY_NAME_MAX) return undefined;
  return /[\p{Cc}\u2028\u2029]/u.test(text) ? undefined : text;
}

/** The `icon` when it satisfies specs/plugin.md#plugin-manifest, else undefined. */
function validIcon(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const length = [...value].length;
  if (length < 1 || length > ICON_MAX) return undefined;
  return /[\s\p{Cc}]/u.test(value) ? undefined : value;
}

function readManifest(dir: string, diagnostics: Diagnostic[]): PluginManifest | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "plugin.json"), "utf8");
  } catch (error) {
    const code = errorCode(error);
    skip(diagnostics, dir, `plugin.json unreadable: ${code ?? String(error)}`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    skip(diagnostics, dir, `plugin.json failed to parse: ${errorMessage(error)}`);
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    skip(diagnostics, dir, "plugin.json is not an object");
    return undefined;
  }
  const unknown = Object.keys(parsed).filter((key) => !MANIFEST_KEYS.includes(key));
  if (unknown.length > 0) {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${join(dir, "plugin.json")}: unknown manifest keys ${unknown.join(", ")} ignored`,
    });
  }
  if (isPlainObject(parsed.author)) {
    const unknownAuthor = Object.keys(parsed.author).filter(
      (key) => key !== "name" && key !== "email",
    );
    if (unknownAuthor.length > 0) {
      diagnostics.push({
        level: "warning",
        message: `plugins: ${join(dir, "plugin.json")}: unknown author keys ${unknownAuthor.join(", ")} ignored`,
      });
    }
  }
  const displayName = validDisplayName(parsed.displayName);
  if ("displayName" in parsed && displayName === undefined) {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${join(dir, "plugin.json")}: invalid displayName ignored`,
    });
  }
  const icon = validIcon(parsed.icon);
  if ("icon" in parsed && icon === undefined) {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${join(dir, "plugin.json")}: invalid icon ignored`,
    });
  }
  if (!isValidName(parsed.name)) {
    skip(diagnostics, dir, "plugin.json lacks a valid name");
    return undefined;
  }
  const manifestPath = join(dir, "plugin.json");
  const mcpServers = parseMcpServers(parsed.mcpServers, manifestPath, diagnostics);
  const deps = parsePluginDependencies(parsed.dependencies, manifestPath, parsed.name, diagnostics);
  return {
    name: parsed.name,
    description: parsed.description,
    version: parsed.version,
    author: parsed.author,
    ...(displayName === undefined ? {} : { displayName }),
    ...(icon === undefined ? {} : { icon }),
    mcpServers,
    dependencies: deps,
  };
}

function enumerateCommands(root: string, diagnostics: Diagnostic[]): PluginCommand[] {
  const dir = join(root, "commands");
  const commands: PluginCommand[] = [];
  // Only the directory read reports: a command file that cannot be read at boot is still
  // registered, without a description and without a diagnostic (specs/plugin.md#slash-commands).
  for (const name of markdownFileNames(dir, diagnostics, "commands", "keep")) {
    const cmdName = name.replace(/\.md$/, "");
    if (!isValidName(cmdName)) continue;
    const resolved = resolvePluginResourcePath(root, `commands/${name}`);
    // A name whose own stat failed is still a command; its body read fails at invocation.
    const file = "error" in resolved ? unreadableTarget(root, join(dir, name)) : resolved.path;
    if (file === undefined) continue;
    let description: string | undefined;
    try {
      const { frontmatter } = parseMarkdown(
        readFileSync(file, "utf8"),
        file,
        diagnostics,
        "commands",
      );
      const unknown = unknownFrontmatterKeys(frontmatter, ["description"]);
      if (unknown.length > 0) {
        diagnostics.push({
          level: "warning",
          message: `commands: ${unknownKeysMessage("frontmatter", unknown, () => file)}`,
        });
      }
      if (typeof frontmatter.description === "string") description = frontmatter.description;
      // ast-grep-ignore: no-empty-catch -- specs/plugin.md#slash-commands
    } catch {
      // Unreadable or malformed frontmatter: the body is read fresh (and
      // validated) at invocation; the command is still registered.
    }
    commands.push({ name: cmdName, description, file });
  }
  return commands;
}

/**
 * The path of a command file that cannot be resolved because its own stat fails with a
 * code other than absence (specs/plugin.md#slash-commands), else undefined: such a command is
 * registered, and one that is not a contained path is skipped.
 */
function unreadableTarget(root: string, file: string): string | undefined {
  try {
    statSync(file);
    return undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
  }
  return leadsInside(root, file) ? file : undefined;
}

/**
 * Whether `file`, which cannot be resolved, leads inside `root`: its link text is followed
 * while it can be read, and the result is judged from the real path of its deepest ancestor
 * that resolves, with the segments below re-appended.
 */
function leadsInside(root: string, file: string): boolean {
  let target = file;
  for (let depth = 0; depth < 40; depth++) {
    let link: string;
    try {
      link = readlinkSync(target);
    } catch {
      // Not a link, or not readable: `target` is as far as the text leads.
      break;
    }
    target = resolve(dirname(target), link);
  }
  let rest: string[] = [];
  let base = target;
  for (;;) {
    let real: string | undefined;
    try {
      real = realpathSync(base);
    } catch {
      // This ancestor does not resolve; the one above it decides.
      real = undefined;
    }
    if (real !== undefined) {
      let rootReal: string;
      try {
        rootReal = realpathSync(root);
        // ast-grep-ignore: no-catch-return-silently -- a root that does not resolve contains no plugin file, which is the answer
      } catch {
        // A root that does not resolve contains nothing.
        return false;
      }
      const full = rest.length === 0 ? real : join(real, ...rest);
      return full === rootReal || full.startsWith(rootReal + sep);
    }
    const parent = dirname(base);
    if (parent === base) return false;
    rest = [basename(base), ...rest];
    base = parent;
  }
}

const CONTEXT_FILE = "context.md";
const README_FILE = "README.md";

/**
 * One root text file of an admitted plugin, `context.md` (specs/plugin.md#plugin-context) or
 * `README.md` (specs/plugin.md#plugin-readme): its normalized text, or undefined when the file is
 * absent or skipped with one diagnostic.
 */
function readPluginText(
  root: string,
  name: "context.md" | "README.md",
  diagnostics: Diagnostic[],
): string | undefined {
  const file = join(root, name);
  const skipContext = (reason: string): undefined => {
    diagnostics.push({
      level: "warning",
      message: `plugins: ${file}: ${name === CONTEXT_FILE ? "context" : "readme"} skipped (${reason})`,
    });
    return;
  };
  const resolved = resolveContainedPath(root, name);
  if ("error" in resolved) return skipContext(resolved.error);
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(resolved.path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    return skipContext(`unreadable: ${errorMessage(error)}`);
  }
  let text: string;
  try {
    // A leading byte-order mark is dropped by the decoder (specs/skill.md#content-rules).
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return skipContext("not valid UTF-8");
  }
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  // An empty plugin context is reported; an empty README is simply no README (specs/plugin.md#plugin-readme).
  if (normalized === "") return name === CONTEXT_FILE ? skipContext("empty") : undefined;
  return normalized;
}

/**
 * The plugin README of one admitted plugin (specs/plugin.md#plugin-readme): the normalized text of
 * its root `README.md`, or undefined when there is none, with one diagnostic when the file is
 * skipped. Only the plugin inventory reads it (specs/plugin.md#plugin-inventory): no boot reads one,
 * and a late read (specs/plugin.md#live-catalog) does not either, so no README enters the boot
 * snapshot, the system prompt or the plugin catalog.
 */
export function readPluginReadme(root: string, diagnostics: Diagnostic[]): string | undefined {
  return readPluginText(root, README_FILE, diagnostics);
}

/**
 * Append each admitted plugin's context block, in the order given (specs/plugin.md#plugin-context):
 * one block per plugin with a context, each preceded by a blank line.
 */
export function appendPluginContext(prompt: string, plugins: readonly PluginEntry[]): string {
  let out = prompt;
  for (const plugin of plugins) {
    if (plugin.context === undefined) continue;
    out += `\n\n<plugin_context plugin="${plugin.name}">\n${plugin.context}\n</plugin_context>`;
  }
  return out;
}

/** One plugin candidate (specs/plugin.md#plugin-inventory): a merged `plugins` entry and what discovery made of it. */
export interface PluginCandidate {
  key: string;
  /** The owning layer's file path for `plugins.<key>.path` (specs/config-file.md#attribution). */
  configFile: string;
  /** The absolute path the entry's `path` resolves to (specs/plugin.md#discovery); null when malformed or remote. */
  resolvedRoot: string | null;
  /** The admitted plugin; undefined when the candidate was skipped. */
  plugin?: PluginEntry;
  /** The admitted plugin's manifest (specs/plugin.md#plugin-manifest); undefined when skipped. */
  manifest?: PluginManifest;
  /** This candidate's diagnostics, in production order (specs/plugin.md#plugin-manifest, specs/plugin.md#identity-namespace, specs/plugin.md#discovery, specs/plugin.md#slash-commands and specs/plugin.md#plugin-context). */
  diagnostics: Diagnostic[];
}

/** Plugin discovery with the diagnostics grouped per candidate (specs/plugin.md#plugin-inventory). */
export interface PluginDiscovery {
  catalog: PluginCatalog;
  /** One candidate per merged `plugins` entry, in lexicographic key order; empty without an object value. */
  candidates: PluginCandidate[];
  /** Diagnostics belonging to no candidate (a non-object `plugins` value). */
  diagnostics: Diagnostic[];
}

/** Discover configured plugins per candidate, keeping each candidate's diagnostics apart. */
export function discoverPluginCandidates(config: BootConfig): PluginDiscovery {
  const plugins: PluginEntry[] = [];
  const byNamespace = new Map<string, PluginEntry>();
  const candidates: PluginCandidate[] = [];
  if (!("plugins" in config.merged) || config.merged.plugins === undefined) {
    return { catalog: { plugins, byNamespace }, candidates, diagnostics: [] };
  }
  const configured = mergedObject(config, "plugins");
  if (!configured) {
    return {
      catalog: { plugins, byNamespace },
      candidates,
      diagnostics: [
        {
          level: "warning",
          message: `plugins: ${attributeKey(config, ["plugins"])}: skipped ("plugins" must be an object)`,
        },
      ],
    };
  }
  for (const key of Object.keys(configured).toSorted()) {
    const value = configured[key];
    // A merged `null` disables the entry key silently (specs/plugin.md#discovery).
    if (value === null) continue;
    const owningFile = attributeKey(config, ["plugins", key, "path"]);
    const candidate: PluginCandidate = {
      key,
      configFile: owningFile,
      resolvedRoot: null,
      diagnostics: [],
    };
    candidates.push(candidate);
    const rawPath = isPlainObject(value) && typeof value.path === "string" ? value.path.trim() : "";
    if (rawPath === "") {
      skip(
        candidate.diagnostics,
        `${owningFile}#plugins.${key}`,
        'malformed value; expected { "path": string }',
      );
      continue;
    }
    const unknown = isPlainObject(value) ? Object.keys(value).filter((k) => k !== "path") : [];
    if (unknown.length > 0) {
      candidate.diagnostics.push({
        level: "warning",
        message: `plugins: ${unknownKeysMessage(`plugins.${key}`, unknown, (field) => attributeKey(config, ["plugins", key, field]))}`,
      });
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawPath)) {
      skip(
        candidate.diagnostics,
        `${owningFile}#plugins.${key}`,
        `remote or URL source is not supported: ${rawPath}`,
      );
      continue;
    }
    // A relative path resolves against the owning layer directory: the directory of
    // the file that declares plugins.<key>.path (specs/plugin.md#discovery).
    const dir = isAbsolute(rawPath) ? resolve(rawPath) : resolve(dirname(owningFile), rawPath);
    candidate.resolvedRoot = dir;
    if (!isDirectory(dir)) {
      skip(
        candidate.diagnostics,
        dir,
        `configured in ${owningFile}#plugins.${key}: not a directory`,
      );
      continue;
    }
    const manifest = readManifest(dir, candidate.diagnostics);
    if (!manifest) continue;
    const admitted = byNamespace.get(manifest.name);
    if (admitted) {
      skip(
        candidate.diagnostics,
        dir,
        `namespace "${manifest.name}" already admitted from ${admitted.root}`,
      );
      continue;
    }
    const entry: PluginEntry = {
      name: manifest.name,
      root: dir,
      commands: enumerateCommands(dir, candidate.diagnostics),
      context: readPluginText(dir, CONTEXT_FILE, candidate.diagnostics),
      mcpServers: manifest.mcpServers,
    };
    candidate.plugin = entry;
    candidate.manifest = manifest;
    plugins.push(entry);
    byNamespace.set(manifest.name, entry);
  }
  return { catalog: { plugins, byNamespace }, candidates, diagnostics: [] };
}

/**
 * Discover configured plugins in lexicographic key order and build the boot-snapshot plugin
 * catalog: the per-candidate discovery flattened, candidate by candidate, into `diagnostics`.
 */
export function discoverPlugins(config: BootConfig, diagnostics: Diagnostic[]): PluginCatalog {
  const result = discoverPluginCandidates(config);
  diagnostics.push(...result.diagnostics);
  for (const candidate of result.candidates) diagnostics.push(...candidate.diagnostics);
  return result.catalog;
}

/**
 * The catalog a late read discovers, with the diagnostics of both the read and the discovery
 * (specs/plugin.md#live-catalog).
 */
export interface FreshPluginCatalog {
  byNamespace: Map<string, PluginEntry>;
  diagnostics: Diagnostic[];
}

/**
 * Read the configuration from disk and discover its plugins, ignoring the boot snapshot: the
 * late-read tier of a plugin UI `run` and the plugin catalog event
 * (specs/plugin.md#live-catalog, specs/plugin-ui.md#extension-event-seam).
 */
export function readFreshPluginCatalog(cwd: string): FreshPluginCatalog {
  const { config } = readConfigDetailed(cwd);
  const diagnostics: Diagnostic[] = [...config.diagnostics];
  const catalog = discoverPlugins(config, diagnostics);
  return { byNamespace: catalog.byNamespace, diagnostics };
}

/**
 * The live catalog's verdict on one namespace (specs/plugin.md#live-catalog): the plugin it
 * resolved, no plugin with the diagnostics of the read that looked, or the text of the value the
 * read threw.
 */
export type LivePluginResolution =
  | { readonly kind: "resolved"; readonly plugin: PluginEntry }
  | { readonly kind: "not-found"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly kind: "failed"; readonly error: string };

/** One plugin of the live catalog's entry list (specs/plugin-ui.md#extension-event-seam). */
export interface LiveCatalogEntry {
  namespace: string;
  root: string;
}

export interface LivePluginCatalogOptions {
  /** The boot snapshot's plugin catalog: its entries win and are never re-read. */
  pluginIndex: ReadonlyMap<string, PluginEntry>;
  /** The directory whose configuration layers a late read consults: the boot read's working directory. */
  cwd: string;
  /** The late configuration read; none when this surface must not read the layers again. */
  read?: ((cwd: string) => FreshPluginCatalog) | undefined;
  /** Reports one diagnostic of a late read (specs/config-file.md#diagnostics). */
  reportDiagnostic?: ((diagnostic: Diagnostic) => void) | undefined;
}

/**
 * The one live catalog an extension instance's plugin surfaces resolve namespaces from
 * (specs/plugin.md#live-catalog): the boot snapshot's plugin catalog, plus the plugins a late
 * read resolved, remembered apart from that catalog.
 */
export class LivePluginCatalog {
  private readonly pluginIndex: ReadonlyMap<string, PluginEntry>;
  private readonly cwd: string;
  private readonly read: ((cwd: string) => FreshPluginCatalog) | undefined;
  private readonly reportDiagnostic: ((diagnostic: Diagnostic) => void) | undefined;
  /** Namespaces this instance resolved from a late read (specs/plugin.md#live-catalog). */
  private readonly late = new Map<string, PluginEntry>();

  constructor(options: LivePluginCatalogOptions) {
    this.pluginIndex = options.pluginIndex;
    this.cwd = options.cwd;
    this.read = options.read;
    this.reportDiagnostic = options.reportDiagnostic;
  }

  /**
   * The plugin a namespace resolves to: a boot entry, a remembered late entry, or the plugin of one
   * late read, which is remembered (specs/plugin.md#live-catalog).
   */
  resolve(namespace: string): LivePluginResolution {
    const boot = this.pluginIndex.get(namespace);
    if (boot !== undefined) return { kind: "resolved", plugin: boot };
    const remembered = this.late.get(namespace);
    if (remembered !== undefined) return { kind: "resolved", plugin: remembered };
    const read = this.readConfiguration();
    if (read === undefined) return { kind: "not-found", diagnostics: [] };
    if (!read.ok) return { kind: "failed", error: read.error };
    const plugin = read.catalog.byNamespace.get(namespace);
    if (plugin === undefined) return { kind: "not-found", diagnostics: read.catalog.diagnostics };
    this.late.set(namespace, plugin);
    return { kind: "resolved", plugin };
  }

  /**
   * The boot entries in plugin admission order, then the remembered ones sorted by namespace, after
   * one late read replaces them and forgets the namespaces it no longer declares
   * (specs/plugin-ui.md#extension-event-seam).
   */
  entries(): LiveCatalogEntry[] {
    this.refresh();
    const entries: LiveCatalogEntry[] = [];
    for (const [namespace, plugin] of this.pluginIndex) {
      entries.push({ namespace, root: plugin.root });
    }
    for (const [namespace, plugin] of [...this.late].toSorted((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    )) {
      entries.push({ namespace, root: plugin.root });
    }
    return entries;
  }

  /** The boot snapshot's namespaces, in ascending ASCII order (specs/plugin.md#plugin-catalog). */
  namespaces(): string[] {
    return [...this.pluginIndex.keys()].toSorted();
  }

  /**
   * Forget a remembered entry, so the next resolution of its namespace reads again
   * (specs/plugin.md#live-catalog).
   */
  forget(namespace: string): void {
    this.late.delete(namespace);
  }

  /**
   * One late configuration read, with every diagnostic reported once through this instance's
   * reporter; `undefined` when this surface holds no late read (specs/plugin.md#live-catalog).
   */
  private readConfiguration():
    | { ok: true; catalog: FreshPluginCatalog }
    | { ok: false; error: string }
    | undefined {
    const read = this.read;
    if (read === undefined) return undefined;
    let catalog: FreshPluginCatalog;
    try {
      catalog = read(this.cwd);
    } catch (error) {
      return { ok: false, error: thrownValueText(error) };
    }
    for (const diagnostic of catalog.diagnostics) this.report(diagnostic);
    return { ok: true, catalog };
  }

  /**
   * Report one diagnostic through this instance's reporter without letting a failed notification
   * escape (specs/config-file.md#diagnostics).
   */
  report(diagnostic: Diagnostic): void {
    const report = this.reportDiagnostic;
    if (report === undefined) return;
    try {
      report(diagnostic);
    } catch (error) {
      // A failed notification must not take the surface down (specs/plugin.md#live-catalog).
      process.stderr.write(
        `pi-dent: failed to report the plugin diagnostic: ${errorMessage(error)}\n`,
      );
    }
  }

  /**
   * One late read for the catalog event: it replaces the remembered entry of every namespace the
   * read declares outside the boot catalog and forgets the remembered ones it no longer declares
   * (specs/plugin-ui.md#extension-event-seam).
   */
  private refresh(): void {
    const outcome = this.readConfiguration();
    if (outcome === undefined) return;
    if (!outcome.ok) {
      this.report({
        level: "warning",
        message: `plugin-ui: failed to read the configuration for the plugin catalog: ${outcome.error}`,
      });
      return;
    }
    const declared = outcome.catalog.byNamespace;
    const forgotten = [...this.late.keys()].filter((namespace) => !declared.has(namespace));
    for (const namespace of forgotten) this.late.delete(namespace);
    for (const [namespace, plugin] of declared) {
      if (this.pluginIndex.has(namespace)) continue;
      this.late.set(namespace, plugin);
    }
  }
}

/**
 * The text of a thrown value for a failure message: its string `message` when it has one, else the
 * value as a string (specs/plugin.md#live-catalog).
 */
function thrownValueText(error: unknown): string {
  if (isPlainObject(error) && typeof error.message === "string") return error.message;
  return String(error);
}

/**
 * Tokenize a command argument string: its maximal runs of non-whitespace
 * characters, with no quoting and no escapes (specs/plugin.md#argument-substitution).
 */
export function tokenizeArgs(args: string): string[] {
  return args.split(/\s+/).filter((token) => token !== "");
}

const ARGUMENTS_TOKEN = "$ARGUMENTS";
const DIGITS = /[1-9]\d*/y;

/**
 * Substitute argument tokens in one pass over the body (specs/plugin.md#argument-substitution):
 * `$ARGUMENTS` expands to the full args string, `$N` to the Nth 1-based token
 * (digits greedy, missing indices empty); `$0` and every other `$` sequence
 * stay literal. Inserted values are never re-scanned.
 */
export function substituteArgs(body: string, args: string): string {
  const tokens = tokenizeArgs(args);
  let out = "";
  let i = 0;
  while (i < body.length) {
    const c = body.charAt(i);
    if (c !== "$") {
      out += c;
      i++;
      continue;
    }
    if (body.startsWith(ARGUMENTS_TOKEN, i)) {
      out += args;
      i += ARGUMENTS_TOKEN.length;
      continue;
    }
    DIGITS.lastIndex = i + 1;
    const digits = DIGITS.exec(body);
    if (digits) {
      out += tokens[Number.parseInt(digits[0], 10) - 1] ?? "";
      i += 1 + digits[0].length;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const RESOURCE_ROOTS = new Set(["commands", "agents", "skills"]);
const SCRIPT_EXTENSION = /\.(js|ts|mjs|mts|cjs|cts)$/;

function isValidResourceShape(segments: readonly string[]): boolean {
  const root = segments[0];
  if (root === "commands" || root === "agents") {
    const name = segments[1];
    return segments.length === 2 && name !== undefined && name.endsWith(".md") && name !== ".md";
  }
  if (root === "skills") {
    if (segments.length === 3 && segments[2] === "SKILL.md") return true;
    // references/**: Markdown only (specs/plugin.md#plugin-layout), at any depth.
    if (segments.length < 4 || segments[2] !== "references") return false;
    const last = segments[segments.length - 1];
    if (last === undefined) return false;
    return last.endsWith(".md") && last !== ".md";
  }
  return false;
}

function isValidScriptShape(segments: readonly string[]): boolean {
  const last = segments.at(-1);
  return (
    segments.length >= 2 &&
    segments[0] === "scripts" &&
    last !== undefined &&
    SCRIPT_EXTENSION.test(last)
  );
}

/**
 * Lexical part of the contained-path rule (specs/plugin.md#contained-paths): reject an
 * absolute or drive-prefixed path, and a `..` segment (`\` treated as `/`).
 */
export function relativeSegments(path: string): { segments: string[] } | { error: string } {
  // `\` is treated as `/` before any test, so `\foo` and `\\server\share` are absolute too.
  const slashed = path.replace(/\\/g, "/");
  if (path.trim() === "" || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    return { error: `path must be relative; received ${JSON.stringify(path)}` };
  }
  const segments = slashed.split("/");
  if (segments.includes("..")) {
    return { error: `path must not contain a ".." segment; received ${JSON.stringify(path)}` };
  }
  return { segments };
}

/**
 * The shared contained-path check (specs/plugin.md#contained-paths) for plugin resources,
 * plugin scripts, and skill references: the path is lexically contained under
 * `root`, and its resolution (symlinks followed) stays inside `root`. An
 * existing target must be a regular file; a missing target resolves to its
 * lexical path so the caller can report it as missing.
 */
export function resolveContainedPath(
  root: string,
  path: string,
): { path: string } | { error: string } {
  const split = relativeSegments(path);
  if ("error" in split) return split;
  return resolveContainedFile(root, split.segments, path);
}

/**
 * The real path of `candidate`'s deepest existing ancestor, with the segments below it
 * re-appended: a dangling link is judged by where it actually leads, not by its text.
 */
function realExistingAncestor(candidate: string): { path: string } | { error: string } {
  let rest: string[] = [];
  let base = candidate;
  for (let depth = 0; depth < 40; depth++) {
    try {
      const real = realpathSync(base);
      return { path: rest.length === 0 ? real : join(real, ...rest) };
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") return { error: code ?? String(error) };
      const parent = dirname(base);
      if (parent === base) return { error: code };
      rest = [basename(base), ...rest];
      base = parent;
    }
  }
  return { error: "too many symbolic links" };
}

/**
 * Walk `segments` under `root` with per-segment symlink containment: the
 * resolved target must stay inside the root (realpath-checked), and
 * the final segment must name a regular file. A missing final segment is
 * reported as a resolvable path (the caller decides missing-resource).
 */
function resolveContainedFile(
  root: string,
  segments: readonly string[],
  path: string,
): { path: string } | { error: string } {
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { error: `root ${root} is not readable` };
  }
  const withinRoot = (candidate: string): boolean =>
    candidate === rootReal || candidate.startsWith(rootReal + sep);

  const resolved = resolve(root, ...segments);
  let current = rootReal;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i] ?? "");
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return { path: resolved };
      return { error: `cannot resolve ${resolved}: ${code ?? String(error)}` };
    }
    if (stat.isSymbolicLink()) {
      try {
        current = realpathSync(current);
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
          let hop = current;
          for (let depth = 0; depth < 40; depth++) {
            // The hop's real ancestor decides containment: a link through a directory link
            // outside the root is not contained, dangling or not.
            const real = realExistingAncestor(hop);
            if ("error" in real) return { error: `cannot resolve ${resolved}: ${real.error}` };
            if (!withinRoot(real.path)) {
              return { error: `path escapes its root; received ${JSON.stringify(path)}` };
            }
            let linkTarget: string;
            try {
              linkTarget = readlinkSync(hop);
            } catch {
              break;
            }
            hop = resolve(dirname(hop), linkTarget);
          }
          return { path: resolved };
        }
        return { error: `cannot resolve ${resolved}: ${code ?? String(error)}` };
      }
      if (!withinRoot(current)) {
        return { error: `path escapes its root; received ${JSON.stringify(path)}` };
      }
    }
    if (i === segments.length - 1 && !isRegularFile(current)) {
      return { error: `path must name a regular file; received ${JSON.stringify(path)}` };
    }
  }
  return { path: current };
}

/**
 * Execution-time path validation (specs/plugin-tool.md#path-rules, specs/plugin.md#plugin-layout and specs/plugin.md#contained-paths): the path must be a contained path of the plugin root
 * and be `README.md`, or match the `commands/*.md`, `agents/*.md`, `skills/<name>/SKILL.md`, or
 * `skills/<name>/references/**` shapes.
 */
export function resolvePluginResourcePath(
  root: string,
  path: string,
): { path: string } | { error: string } {
  const split = relativeSegments(path);
  if ("error" in split) return split;
  const { segments } = split;
  // The plugin README is the one file outside the resource folders (specs/plugin-tool.md#path-rules).
  if (path === README_FILE) return resolveContainedFile(root, segments, path);
  if (!RESOURCE_ROOTS.has(segments[0] ?? "")) {
    return {
      error: `path must start with commands, agents, or skills; received ${JSON.stringify(path)}`,
    };
  }
  if (segments.includes("") || segments.includes(".") || !isValidResourceShape(segments)) {
    return {
      error: `path must match commands/*.md, agents/*.md, skills/<name>/SKILL.md, or skills/<name>/references/**/*.md; received ${JSON.stringify(path)}`,
    };
  }
  return resolveContainedFile(root, segments, path);
}

/**
 * Execution-time path validation for plugin scripts (specs/script-tool.md#validation, specs/plugin.md#plugin-layout and specs/plugin.md#contained-paths): the path must be a contained path of
 * the plugin root and match the scripts glob shape (any depth under scripts/,
 * ending in a JS/TS extension).
 */
export function resolvePluginScriptPath(
  root: string,
  path: string,
): { path: string } | { error: string } {
  const split = relativeSegments(path);
  if ("error" in split) return split;
  const { segments } = split;
  if (segments[0] !== "scripts") {
    return { error: `path must start with scripts; received ${JSON.stringify(path)}` };
  }
  if (segments.includes("") || segments.includes(".") || !isValidScriptShape(segments)) {
    return {
      error: `path must match scripts/**/*.{js,ts,mjs,mts,cjs,cts}; received ${JSON.stringify(path)}`,
    };
  }
  return resolveContainedFile(root, segments, path);
}

/** Read a command body fresh (re-validating containment) and apply invocation arguments (specs/plugin.md#slash-commands). */
export function renderPluginCommand(root: string, commandName: string, args: string): string {
  const resolved = resolvePluginResourcePath(root, `commands/${commandName}.md`);
  if ("error" in resolved) throw new Error(resolved.error);
  // The host parser drops the byte-order mark and normalises line endings; the trim
  // completes the specs/skill.md#content-rules normalisation when no frontmatter block closes.
  const text = readFileSync(resolved.path, "utf8");
  const { body } = parseMarkdown(text, resolved.path, undefined, "commands");
  const normalized = body.trim();
  return substituteArgs(normalized, args.trim());
}
