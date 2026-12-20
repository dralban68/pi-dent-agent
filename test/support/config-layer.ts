import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The configuration read's environment seam of the tests (lib/config.ts): the layers' home, the
 * bundled layer, and the two liveness overrides, so a read inside a test sees its own layers only.
 */
const CONFIG_ENV_KEYS = [
  "HOME",
  "PI_DENT_DIR",
  "PI_DENT_BUNDLED_CONF",
  "PI_DENT_AGENT_IDLE_TIMEOUT_MS",
  "PI_DENT_AGENT_ABSOLUTE_TIMEOUT_MS",
] as const;

/** Runs `fn` with `home` as the configuration read's home and no override, restoring it afterwards. */
export async function withConfigHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const saved = CONFIG_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  process.env.HOME = home;
  for (const key of CONFIG_ENV_KEYS) {
    if (key !== "HOME") delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * A private home and a project layer under `root` declaring `namespace` (specs/plugin.md#plugin-inventory),
 * with one unknown root key (`lateKey`) so a fresh read of the layers produces a diagnostic.
 */
export function writeConfigLayer(
  root: string,
  namespace: string,
): { home: string; pluginRoot: string } {
  const home = join(root, "home");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  const layerDir = join(root, ".pi", "pi-dent");
  mkdirSync(layerDir, { recursive: true });
  writeFileSync(
    join(layerDir, "pi-dent.conf"),
    JSON.stringify({ plugins: { [namespace]: { path: `../../${namespace}-plugin` } }, lateKey: 1 }),
  );
  const pluginRoot = join(root, `${namespace}-plugin`);
  mkdirSync(join(pluginRoot, "scripts"), { recursive: true });
  writeFileSync(join(pluginRoot, "plugin.json"), JSON.stringify({ name: namespace }));
  return { home, pluginRoot };
}
