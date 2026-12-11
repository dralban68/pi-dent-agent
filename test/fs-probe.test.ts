import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mayBeFile, realPath, resolvedPath, sameFile } from "../lib/fs-probe.ts";

/** How the task ledger examines the two paths of specs/task-ledger.md#location, step 1. */
const LEDGER_PATHS = {
  stat: (path: string) => statSync(path, { throwIfNoEntry: false }),
  resolveMissing: resolvedPath,
};

/** How the session index examines the two paths of specs/session-index.md#location. */
const INDEX_PATHS = {
  stat: (path: string) => statSync(path, { throwIfNoEntry: false }),
  resolveMissing: (path: string) => resolve(realPath(path)),
};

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

// specs/session-index.md#location and specs/task-ledger.md#location, step 1: the device and inode
// decide when both paths exist, so a hard link or another name of one file is that file.
test("sameFile: the device and inode decide when both paths exist", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fs-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "a.sqlite");
  writeFileSync(file, "x");
  const hard = join(root, "hard.sqlite");
  linkSync(file, hard);
  const other = join(root, "b.sqlite");
  writeFileSync(other, "y");
  for (const identity of [LEDGER_PATHS, INDEX_PATHS]) {
    assert.equal(sameFile(file, file, identity), true);
    assert.equal(sameFile(file, hard, identity), true);
    assert.equal(sameFile(file, other, identity), false);
  }
});

// The two stores resolve a path that does not exist differently: the ledger resolves as far as the
// path exists, so a symbolic link to its parent is resolved; the index resolves it lexically.
test("sameFile: two absent paths resolve as the store using it resolves them", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fs-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const real = join(root, "real");
  mkdirSync(real);
  const link = join(root, "link");
  symlinkSync(real, link);
  const throughLink = join(link, "absent.sqlite");
  const throughReal = join(real, "absent.sqlite");
  assert.equal(sameFile(throughLink, throughReal, LEDGER_PATHS), true);
  assert.equal(sameFile(throughLink, throughReal, INDEX_PATHS), false);
  assert.equal(sameFile(throughLink, throughLink, INDEX_PATHS), true);
});
