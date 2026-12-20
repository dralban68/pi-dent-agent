import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { configLayerPaths } from "../../lib/config.ts";
import { absolutizePiDentDir, PI_DENT_DIR_ENV, piDentDir } from "../../lib/home.ts";
import { readPluginInventory } from "../../lib/plugin-inventory.ts";
import { pluginStatePaths } from "../../lib/plugin-state.ts";
import { runScript } from "../../lib/script-runner.ts";

/** Runs `body` with the named variables set (a string) or deleted (undefined), restoring them after. */
async function withEnv(
  vars: Record<string, string | undefined>,
  body: () => void | Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    await body();
  } finally {
    apply(previous);
  }
}

function tempRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "pi-dent-dir-")));
}

// specs/config-file.md#pi-dent-dir
test("the pi-dent directory is PI_DENT_DIR, made absolute, when it holds a non-whitespace character, else ~/.pi/pi-dent", () => {
  assert.equal(PI_DENT_DIR_ENV, "PI_DENT_DIR");
  assert.equal(piDentDir({}, "/home/u", "/cwd"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: "" }, "/home/u", "/cwd"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: " \t\n" }, "/home/u", "/cwd"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: "/alpha/pi-dent" }, "/home/u", "/cwd"), "/alpha/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: "rel/dir" }, "/home/u", "/cwd"), "/cwd/rel/dir");
  assert.equal(piDentDir({}, "rel-home", "/cwd"), "/cwd/rel-home/.pi/pi-dent");
});

// specs/config-file.md#pi-dent-dir
test("a relative PI_DENT_DIR is replaced by its absolute path; other values are left as they are", () => {
  const relativeEnv: Record<string, string | undefined> = { PI_DENT_DIR: "rel/dir" };
  absolutizePiDentDir(relativeEnv, "/host");
  assert.equal(relativeEnv.PI_DENT_DIR, "/host/rel/dir");
  for (const value of [undefined, "", "  ", "/abs/dir"]) {
    const env: Record<string, string | undefined> = { PI_DENT_DIR: value };
    absolutizePiDentDir(env, "/host");
    assert.equal(env.PI_DENT_DIR, value);
  }
});

// specs/config-file.md#layers
test("PI_DENT_DIR moves the global layer and leaves the project layer in <cwd>/.pi/pi-dent", async () => {
  await withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_BUNDLED_CONF: undefined }, () => {
    assert.deepEqual(configLayerPaths("/work/project"), {
      global: "/alpha/pi-dent/pi-dent.conf",
      project: "/work/project/.pi/pi-dent/pi-dent.conf",
    });
  });
});

// specs/plugin.md#shape
test("with a relative PI_DENT_DIR the inventory names the global layer by an absolute file", async () => {
  const root = tempRoot();
  try {
    const rel = relative(process.cwd(), join(root, "pd"));
    mkdirSync(join(root, "project"), { recursive: true });
    await withEnv({ PI_DENT_DIR: rel, PI_DENT_BUNDLED_CONF: undefined }, () => {
      const global = readPluginInventory(join(root, "project")).layers.find(
        (layer) => layer.layer === "global",
      );
      assert.equal(global?.file, join(root, "pd", "pi-dent.conf"));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// specs/plugin-state.md#layout
test("PI_DENT_DIR moves the user state root; PI_DENT_STATE_DIR and userStateRoot still win", async () => {
  await withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_STATE_DIR: undefined }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join("/alpha/pi-dent", "state", "ns"),
    );
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user", userStateRoot: "/own" }).storeDir,
      join("/own", "state", "ns"),
    );
  });
  await withEnv({ PI_DENT_DIR: "rel/pi-dent", PI_DENT_STATE_DIR: undefined }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join(resolve("rel/pi-dent"), "state", "ns"),
    );
  });
  await withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_STATE_DIR: "/state-root" }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join("/state-root", "state", "ns"),
    );
  });
});

// specs/config-file.md#pi-dent-dir, specs/plugin-state.md#layout
test("a plugin script whose cwd differs from the host's finds user state in the host's pi-dent directory", async () => {
  const root = tempRoot();
  try {
    const scriptCwd = join(root, "other");
    mkdirSync(scriptCwd, { recursive: true });
    const rel = relative(process.cwd(), join(root, "pd"));
    await withEnv({ PI_DENT_DIR: rel, PI_DENT_STATE_DIR: undefined }, async () => {
      const result = await runScript({
        code: "export default dent.state.user.dir;",
        filename: join(scriptCwd, "s.ts"),
        cwd: scriptCwd,
        input: undefined,
        aliases: {},
        pluginNamespace: "demo",
      }).promise;
      assert.equal(result.exitReason, "ok");
      assert.equal(
        result.returnValue,
        pluginStatePaths({ namespace: "demo", scope: "user" }).dataDir,
      );
      assert.equal(
        pluginStatePaths({ namespace: "demo", scope: "user" }).dataDir,
        join(root, "pd", "state", "demo", "data"),
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
