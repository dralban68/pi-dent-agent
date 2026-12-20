import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { configLayerPaths } from "../../lib/config.ts";
import { PI_DENT_DIR_ENV, piDentDir } from "../../lib/home.ts";
import { pluginStatePaths } from "../../lib/plugin-state.ts";

/** Runs `body` with the named variables set (a string) or deleted (undefined), restoring them after. */
function withEnv(vars: Record<string, string | undefined>, body: () => void): void {
  const previous = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    body();
  } finally {
    apply(previous);
  }
}

// specs/config-file.md#pi-dent-dir
test("the pi-dent directory is PI_DENT_DIR as given when it holds a non-whitespace character, else ~/.pi/pi-dent", () => {
  assert.equal(PI_DENT_DIR_ENV, "PI_DENT_DIR");
  assert.equal(piDentDir({}, "/home/u"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: "" }, "/home/u"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: " \t\n" }, "/home/u"), "/home/u/.pi/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: "/alpha/pi-dent" }, "/home/u"), "/alpha/pi-dent");
  assert.equal(piDentDir({ PI_DENT_DIR: " /alpha/x " }, "/home/u"), " /alpha/x ");
  assert.equal(piDentDir({ PI_DENT_DIR: "rel/dir" }, "/home/u"), "rel/dir");
});

// specs/config-file.md#layers
test("PI_DENT_DIR moves the global layer and leaves the project layer in <cwd>/.pi/pi-dent", () => {
  withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_BUNDLED_CONF: undefined }, () => {
    assert.deepEqual(configLayerPaths("/work/project"), {
      global: "/alpha/pi-dent/pi-dent.conf",
      project: "/work/project/.pi/pi-dent/pi-dent.conf",
    });
  });
});

// specs/plugin-state.md#layout
test("PI_DENT_DIR moves the user state root; PI_DENT_STATE_DIR and userStateRoot still win", () => {
  withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_STATE_DIR: undefined }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join("/alpha/pi-dent", "state", "ns"),
    );
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user", userStateRoot: "/own" }).storeDir,
      join("/own", "state", "ns"),
    );
  });
  withEnv({ PI_DENT_DIR: "rel/pi-dent", PI_DENT_STATE_DIR: undefined }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join(resolve("rel/pi-dent"), "state", "ns"),
    );
  });
  withEnv({ PI_DENT_DIR: "/alpha/pi-dent", PI_DENT_STATE_DIR: "/state-root" }, () => {
    assert.equal(
      pluginStatePaths({ namespace: "ns", scope: "user" }).storeDir,
      join("/state-root", "state", "ns"),
    );
  });
});
