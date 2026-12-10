import assert from "node:assert/strict";
import { test } from "node:test";
import {
  scanDecoration,
  staleAllowances,
  type AllowedMap,
} from "../../scripts/check-decoration.ts";

/** scripts/check-decoration.ts: emoji findings, allowances and staleness. */

const EMPTY: AllowedMap = {};

test("an emoji is flagged with its file, line and column", () => {
  const text = 'const ok = "plain";\nconst icon = "a ✅ b";\n';
  const { findings, used } = scanDecoration(text, "lib/thing.ts", EMPTY);
  assert.deepEqual(used.size, 0);
  assert.deepEqual(findings, [{ file: "lib/thing.ts", line: 2, column: 17, char: "✅" }]);
});

test("an allowed emoji is not flagged and counts as used", () => {
  const allowed: AllowedMap = {
    "docs/ui.md": [{ char: "✅", reason: "specs/ui.md#icons requires the pass mark" }],
  };
  const { findings, used } = scanDecoration("Status: ✅\n", "docs/ui.md", allowed);
  assert.deepEqual(findings, []);
  assert.deepEqual([...used], ["docs/ui.md\u0000✅"]);
});

test("a stale allowance is reported", () => {
  const allowed: AllowedMap = {
    "docs/ui.md": [{ char: "✅", reason: "specs/ui.md#icons requires the pass mark" }],
  };
  const { used } = scanDecoration("Status: plain\n", "docs/ui.md", allowed);
  assert.deepEqual(used.size, 0);
  const stale = staleAllowances(allowed, used);
  assert.equal(stale.length, 1);
  assert.match(stale[0] ?? "", /stale ALLOWED entry for docs\/ui\.md: "✅"/);
});

test("plain text passes with no findings and no stale allowance", () => {
  const { findings, used } = scanDecoration("Just words, no glyphs at all.\n", "README.md", EMPTY);
  assert.deepEqual(findings, []);
  assert.equal(used.size, 0);
  assert.deepEqual(staleAllowances(EMPTY, used), []);
});
