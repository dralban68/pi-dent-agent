import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CompactionSettings } from "./host.ts";

/**
 * The host's settings as the session's project trust admits them: every reader here passes
 * `projectTrusted` to the host's settings manager, so an untrusted project's `.pi/settings.json`
 * is not applied (specs/bash-tool.md#execution-model, specs/agent-tool.md#compaction).
 */

/** The settings manager of `cwd`, read with the session's trust. */
export function settingsFor(cwd: string, projectTrusted: boolean): SettingsManager {
  return SettingsManager.create(cwd, getAgentDir(), { projectTrusted });
}

/** The two host settings Bash reads at each call (specs/bash-tool.md#execution-model). */
export interface BashSettings {
  shellPath?: string | undefined;
  shellCommandPrefix?: string | undefined;
}

/**
 * The settings files read, and their failures reported (specs/bash-tool.md#execution-model): a file that cannot
 * be read or parsed contributes neither setting and is passed to `report` once per file
 * in `reported`, so one boot window reports each file once. The message is
 * `<file>: <error>`; the reporting layer prefixes `pi-dent: `. The project's own file is read only
 * when `projectTrusted` is set (the session's trust, as the host applies it); it is untrusted when
 * absent.
 */
export function readBashSettings(
  cwd: string,
  report: (message: string) => void,
  reported: Set<string>,
  projectTrusted = false,
): BashSettings {
  const manager = settingsFor(cwd, projectTrusted);
  const failures = manager.drainErrors();
  const settings = manager.getSettings();
  for (const failure of failures) {
    const file = failure.path ?? `${failure.scope} settings`;
    if (reported.has(file)) continue;
    reported.add(file);
    report(`${file}: ${failure.error.message}`);
  }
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
