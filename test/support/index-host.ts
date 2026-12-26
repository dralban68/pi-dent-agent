import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BootSnapshot } from "../../lib/engine.ts";
import { isolateTaskLedger } from "./task-ledger-env.ts";

/**
 * Helpers of the tests that load index.ts through jiti and run it in a real session: the factory,
 * and a throwaway home, project and store that the test restores when it ends.
 */

const jiti = createJiti(import.meta.url);

/** index.ts's default export, loaded through jiti as the host loads it. */
export async function loadIndexFactory(): Promise<(pi: ExtensionAPI) => Promise<void> | void> {
  const indexPath = fileURLToPath(new URL("../../index.ts", import.meta.url));
  return (await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> | void }>(indexPath))
    .default;
}

export interface Sandbox {
  root: string;
  /** The home directory: its `.pi/pi-dent` holds the global configuration. */
  home: string;
  /** The main session's directory, which the host reports as trusted; the process's cwd. */
  project: string;
  /** Another directory, whose stored trust is the decision the trust store holds. */
  elsewhere: string;
  agentDir: string;
  restore: () => void;
}

/**
 * A throwaway home, project and other directory; the project is the process's own directory. The
 * local session store points at a file in the sandbox (specs/session-store.md#location).
 */
export function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-index-host-")));
  const home = join(root, "home");
  const project = join(root, "project");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(elsewhere, ".pi"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const previous = {
    home: process.env.HOME,
    tmpdir: process.env.TMPDIR,
    agentDir: process.env.PI_CODING_AGENT_DIR,
    fleetDb: process.env.PI_DENT_FLEET_DB,
    searchDb: process.env.PI_DENT_SEARCH_DB,
    cwd: process.cwd(),
  };
  process.env.HOME = home;
  // pi's agent dir, so the global settings file and the trust store are the test's.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.TMPDIR = join(root, "tmp");
  process.env.PI_DENT_FLEET_DB = join(root, "fleet-v2.sqlite");
  process.env.PI_DENT_SEARCH_DB = join(root, "search-v3.sqlite");
  const restoreLedger = isolateTaskLedger(root);
  process.chdir(project);
  return {
    root,
    home,
    project,
    elsewhere,
    agentDir,
    restore: () => {
      process.chdir(previous.cwd);
      restoreLedger();
      for (const [name, value] of [
        ["HOME", previous.home],
        ["TMPDIR", previous.tmpdir],
        ["PI_CODING_AGENT_DIR", previous.agentDir],
        ["PI_DENT_FLEET_DB", previous.fleetDb],
        ["PI_DENT_SEARCH_DB", previous.searchDb],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Declares plugins in the sandbox's global configuration, as `pi-dent.conf` does (specs/plugin.md
 * #plugin-catalog); each plugin's directory is written by the caller.
 */
export function declareGlobalPlugins(
  box: Sandbox,
  entries: Record<string, { path: string }>,
): void {
  writeFileSync(
    join(box.home, ".pi", "pi-dent", "pi-dent.conf"),
    JSON.stringify({ plugins: entries }),
  );
}

/** A boot snapshot with no plugins, skills or agents, for a FleetCoordinator under test. */
export function emptyBootSnapshot(cwd: string): BootSnapshot {
  return {
    cwd,
    config: {
      merged: {},
      layers: {},
      projectRoot: cwd,
      diagnostics: [],
      liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
    },
    agents: [],
    agentIndex: new Map(),
    skills: [],
    skillIndex: new Map(),
    plugins: [],
    pluginIndex: new Map(),
    diagnostics: [],
    maxRecoveryRetries: 2,
    sessionTtlDays: 30,
  };
}
