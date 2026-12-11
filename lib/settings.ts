import {
  ProjectTrustStore,
  SettingsManager,
  getAgentDir,
  hasTrustRequiringProjectResources,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvedPath } from "./fs-probe.ts";
import { clampThinkingLevel, type Api } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { CompactionSettings } from "./host.ts";
import type { ThinkingLevel } from "./model-string.ts";
import { errorMessage } from "./util.ts";

/**
 * The host's settings as the session's project trust admits them: every reader here passes
 * `projectTrusted` to the host's settings manager, so an untrusted project's `.pi/settings.json`
 * is not applied (specs/bash-tool.md#execution-model, specs/agent-tool.md#child-session).
 */

/** The settings manager of `cwd`, read with the session's trust. */
export function settingsFor(cwd: string, projectTrusted: boolean): SettingsManager {
  return SettingsManager.create(cwd, getAgentDir(), { projectTrusted });
}

/** A host context's project trust, untrusted when the host does not report one (specs/agent-tool.md#child-session). */
export function contextTrusted(ctx: {
  readonly isProjectTrusted?: (() => boolean) | undefined;
}): boolean {
  return typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
}

/**
 * A path as the host's session manager resolves a session cwd (pi-coding-agent `resolvePath`,
 * not exported): a Windows shell drive path made native, a leading `~` expanded to the home
 * directory, a `file://` URL converted, and the result resolved against `process.cwd()`.
 */
function hostResolvedPath(path: string): string {
  const win32 = process.platform === "win32";
  const native = (value: string): string => {
    if (!win32 || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
      return value;
    }
    const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
    const drive = match?.[1];
    if (drive === undefined) return value;
    return `${drive.toUpperCase()}:\\${match?.[2]?.replaceAll("/", "\\") ?? ""}`;
  };
  let normalized = native(path);
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/") || (win32 && normalized.startsWith("~\\"))) {
    normalized = join(homedir(), normalized.slice(2));
  } else if (normalized.startsWith("file://")) normalized = fileURLToPath(normalized);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(native(process.cwd()), normalized);
}

/**
 * A child's working directory, frozen once at plan time (specs/agent-tool.md#child-session): `cwd`
 * resolved as the host resolves a session cwd, then its real path, so the directory its trust is
 * decided for is the one it runs in. A real path that cannot be read throws.
 */
export function childCwd(cwd: string): string {
  return resolvedPath(hostResolvedPath(cwd));
}

/**
 * The project trust of a child whose working directory is `cwd`, dispatched by a session in
 * `ownCwd` whose trust is `ownTrusted` (specs/agent-tool.md#child-session): the dispatcher's own
 * directory keeps its trust; another is trusted only when the dispatcher is and the host's stored
 * decision for it trusts, or none is stored and it holds no trust-requiring resource. No prompt;
 * a store that cannot be read is reported and leaves the child untrusted.
 */
export function childProjectTrust(
  cwd: string,
  ownCwd: string,
  ownTrusted: boolean,
  report: (message: string) => void,
): boolean {
  if (!ownTrusted) return false;
  if (resolvedPath(cwd) === resolvedPath(ownCwd)) return true;
  try {
    return new ProjectTrustStore(getAgentDir()).get(cwd) ?? !hasTrustRequiringProjectResources(cwd);
  } catch (error) {
    report(`project trust of ${cwd} could not be read: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * `settingsFor`, each file it cannot read or parse passed to `report` as `<file>: <error>` once per
 * file in `reported`, so one boot window reports each file once; the reporting layer prefixes
 * `pi-dent: ` (specs/bash-tool.md#execution-model, specs/agent-tool.md#child-session).
 */
export function readSettings(
  cwd: string,
  projectTrusted: boolean,
  report: (message: string) => void,
  reported: Set<string>,
): SettingsManager {
  const manager = settingsFor(cwd, projectTrusted);
  for (const failure of manager.drainErrors()) {
    const file = failure.path ?? `${failure.scope} settings`;
    if (reported.has(file)) continue;
    reported.add(file);
    report(`${file}: ${failure.error.message}`);
  }
  return manager;
}

/** The two host settings Bash reads at each call (specs/bash-tool.md#execution-model). */
export interface BashSettings {
  shellPath?: string | undefined;
  shellCommandPrefix?: string | undefined;
}

/**
 * The Bash settings of `cwd` (specs/bash-tool.md#execution-model), read by `readSettings`. The
 * project's own file is read only when `projectTrusted` is set; it is untrusted when absent.
 */
export function readBashSettings(
  cwd: string,
  report: (message: string) => void,
  reported: Set<string>,
  projectTrusted = false,
): BashSettings {
  const settings = readSettings(cwd, projectTrusted, report, reported).getSettings();
  return { shellPath: settings.shellPath, shellCommandPrefix: settings.shellCommandPrefix };
}

/**
 * The main session's compaction settings (specs/agent-tool.md#compaction): the settings
 * files of its working directory, and one warning text per file that cannot be read.
 */
export function readMainCompaction(
  cwd: string,
  projectTrusted: boolean,
): {
  compaction: CompactionSettings | undefined;
  errors: string[];
} {
  const manager = settingsFor(cwd, projectTrusted);
  const errors = manager
    .drainErrors()
    .map((failure) =>
      failure.path === undefined
        ? `pi-dent: ${failure.scope} settings: ${failure.error.message}`
        : `pi-dent: ${failure.path}: ${failure.error.message}`,
    );
  return { compaction: manager.getSettings().compaction, errors };
}

/** The host's own default thinking level, when its settings set none (pi-coding-agent `DEFAULT_THINKING_LEVEL`). */
const HOST_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

/**
 * The run level of a `resume` dispatch (specs/agent-tool.md#model-thinking): the effective level,
 * else the default level (the per-model setting, else the default setting, else the host's
 * default), clamped to the model as the host clamps every level it is given.
 */
export function resumeRunLevel(
  effective: ThinkingLevel | undefined,
  settings: SettingsManager,
  model: Model<Api>,
): ThinkingLevel {
  // The host's own order and tests (an empty per-model value counts as none); its clamp also
  // maps a level it does not know to the model's first supported one.
  const level =
    effective ??
    (settings.getModelThinkingLevel(model.provider, model.id) ||
      (settings.getDefaultThinkingLevel() ?? HOST_DEFAULT_THINKING_LEVEL));
  return clampThinkingLevel(model, level);
}
