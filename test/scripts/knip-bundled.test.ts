import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bundledAliases } from "../../lib/bundled.ts";

/**
 * knip.json `ignoreDependencies` lists the bundled packages (lib/bundled.ts) and the packages of
 * package.json `pi.extensions`, and nothing else. The bundled set comes from `bundledAliases()`,
 * which keys every bundled package it can resolve (subpaths contain `/`, so they are skipped).
 */

const root = new URL("../../", import.meta.url);
const knip: { ignoreDependencies?: string[] } = JSON.parse(
  readFileSync(new URL("knip.json", root), "utf8"),
);
const manifest: { pi?: { extensions?: string[] } } = JSON.parse(
  readFileSync(new URL("package.json", root), "utf8"),
);

const ignored = knip.ignoreDependencies ?? [];
const bundled = Object.keys(bundledAliases()).filter((name) => !name.includes("/"));
const extensionPackages = (manifest.pi?.extensions ?? []).flatMap((entry) => {
  const name = /^\.\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(entry)?.[1];
  return name === undefined ? [] : [name];
});

test("every bundled package is listed in knip.json ignoreDependencies", () => {
  assert.ok(bundled.length > 0, "no bundled package resolved from this install");
  for (const name of bundled) {
    assert.ok(ignored.includes(name), `${name} is bundled but missing from knip.json`);
  }
});

test("every non-extension ignoreDependencies entry is a bundled package", () => {
  for (const name of ignored) {
    if (extensionPackages.includes(name)) continue;
    assert.ok(bundled.includes(name), `${name} is in knip.json but not bundled`);
  }
});
