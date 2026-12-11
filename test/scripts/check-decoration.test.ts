import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  checkDecoration,
  inScope,
  scanDecoration,
  staleAllowances,
  type AllowedMap,
  type Sink,
} from "../../scripts/check-decoration.ts";

/** scripts/check-decoration.ts: scan scope, emoji findings, allowances, binary skips. */

const EMPTY: AllowedMap = {};

test("the scan covers source, specs, docs and the root documents", () => {
  for (const path of [
    "index.ts",
    "lib/x.ts",
    "specs/a.md",
    "docs/b.md",
    "README.md",
    "AGENTS.md",
    "scripts/y.mjs",
  ]) {
    assert.equal(inScope(path), true, path);
  }
});

test("tests, perf, evals, the manifest and images are outside the scan", () => {
  for (const path of [
    "test/x.test.ts",
    "perf/p.test.ts",
    "evals/e/run.ts",
    "package.json",
    "assets/logo.png",
  ]) {
    assert.equal(inScope(path), false, path);
  }
});

test("a file containing NUL is skipped and reported, without failing the check", async () => {
  const root = await mkdtemp(join(tmpdir(), "check-decoration-"));
  const out: string[] = [];
  const err: string[] = [];
  const sink: Sink = { out: (text) => out.push(text), err: (text) => err.push(text) };
  try {
    const git = promisify(execFile);
    await git("git", ["init", "-q"], { cwd: root });
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "bin.md"), Buffer.from([0x23, 0x00, 0x41]));
    await writeFile(join(root, "docs", "plain.md"), "Plain words.\n");
    await git("git", ["add", "-A"], { cwd: root });
    const code = await checkDecoration(root, sink);
    assert.equal(code, 0);
    assert.deepEqual(out, []);
    assert.deepEqual(err, ["skipped (binary): docs/bin.md\n"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
