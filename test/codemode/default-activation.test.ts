import assert from "node:assert/strict";
import { test } from "node:test";
import { activateDefaultCodemode } from "../../index.ts";

/**
 * Default activation of the host's `codemode` tool per specs/codemode.md#default-activation.
 */

function makePi(options: {
  registered?: readonly string[];
  active?: readonly string[];
  settings?: Record<string, unknown>;
  /** A host that predates `getSettings` (specs/codemode.md#default-activation). */
  noGetSettings?: boolean;
}): {
  pi: Parameters<typeof activateDefaultCodemode>[0];
  active(): string[];
} {
  let active = [...(options.active ?? [])];
  const pi: Parameters<typeof activateDefaultCodemode>[0] = {
    getAllTools: () => (options.registered ?? ["read", "bash"]).map((name) => ({ name })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = [...names];
    },
  };
  if (options.noGetSettings !== true) pi.getSettings = () => options.settings ?? {};
  return { pi, active: () => active };
}

test("specs/codemode.md#default-activation: activates an inactive registered codemode tool, appending it last", () => {
  const fake = makePi({ registered: ["read", "codemode"], active: ["read", "bash"] });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["read", "bash", "codemode"]);
});

test("specs/codemode.md#default-activation: leaves active tools unchanged when codemode is already active", () => {
  const fake = makePi({ registered: ["read", "codemode"], active: ["codemode", "read"] });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["codemode", "read"]);
});

test("specs/codemode.md#default-activation: leaves active tools unchanged when the tool is not registered", () => {
  const fake = makePi({ registered: ["read", "bash"], active: ["read"] });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["read"]);
});

test("specs/codemode.md#default-activation: leaves active tools unchanged when defaultTools is set", () => {
  const fake = makePi({
    registered: ["read", "codemode"],
    active: ["read"],
    settings: { defaultTools: ["read", "edit"] },
  });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["read"]);
});

test("specs/codemode.md#default-activation: leaves active tools unchanged when codemode.mode is set", () => {
  const fake = makePi({
    registered: ["read", "codemode"],
    active: ["read"],
    settings: { codemode: { mode: "on" } },
  });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["read"]);
});

test("specs/codemode.md#default-activation: a host without getSettings sets neither key, so codemode activates", () => {
  const fake = makePi({ registered: ["read", "codemode"], active: ["read"], noGetSettings: true });
  activateDefaultCodemode(fake.pi);
  assert.deepEqual(fake.active(), ["read", "codemode"]);
});
