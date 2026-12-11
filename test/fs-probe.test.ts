import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mayBeFile } from "../lib/fs-probe.ts";

// specs/agent-tool.md#result-contract and #resume: a session path is named when it is a
// regular file, or when it cannot be examined, so whoever opens it meets the failure.
test("mayBeFile: a file is, an absent path or a directory is not, an unexaminable path is", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fs-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "s.jsonl");
  writeFileSync(file, "x");
  assert.equal(mayBeFile(file), true);
  assert.equal(mayBeFile(join(root, "absent.jsonl")), false);
  assert.equal(mayBeFile(join(file, "below")), false, "ENOTDIR reads as absent");
  assert.equal(mayBeFile(root), false);
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const locked = join(root, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "s.jsonl"), "x");
  chmodSync(locked, 0o000);
  try {
    assert.equal(mayBeFile(join(locked, "s.jsonl")), true);
  } finally {
    chmodSync(locked, 0o755);
  }
});
