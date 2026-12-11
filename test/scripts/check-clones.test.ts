import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { staleClones } from "../../scripts/check-clones.ts";

/**
 * scripts/check-clones.ts: a baselined clone that no longer occurs is stale. Run on fixture
 * baselines (the committed one and the one jscpd reports) in a temporary directory.
 */

async function withFixtures(
  committed: Record<string, number>,
  report: Record<string, number>,
  check: (committedPath: string, reportPath: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "check-clones-test-"));
  try {
    const committedPath = join(dir, "committed.json");
    const reportPath = join(dir, "report.json");
    await writeFile(committedPath, JSON.stringify({ version: 1, fingerprints: committed }));
    await writeFile(reportPath, JSON.stringify({ version: 1, fingerprints: report }));
    await check(committedPath, reportPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a report where every baselined clone still occurs has no stale entry", async () => {
  await withFixtures({ aaaa: 1, bbbb: 2 }, { aaaa: 1, bbbb: 2 }, async (committed, report) => {
    assert.deepEqual(await staleClones(committed, report), []);
  });
});

test("a baselined clone missing from the report is named as stale", async () => {
  await withFixtures({ aaaa: 1, bbbb: 1 }, { aaaa: 1 }, async (committed, report) => {
    assert.deepEqual(await staleClones(committed, report), ["bbbb x1"]);
  });
});

test("a clone that occurs fewer times than baselined is stale by the difference", async () => {
  await withFixtures({ aaaa: 3 }, { aaaa: 1 }, async (committed, report) => {
    assert.deepEqual(await staleClones(committed, report), ["aaaa x2"]);
  });
});

test("a clone only in the report is not this script's job and is not reported", async () => {
  // New clones fail in jscpd itself (`--fail-on-new-clones` in the `clones` script).
  await withFixtures({ aaaa: 1 }, { aaaa: 1, cccc: 1 }, async (committed, report) => {
    assert.deepEqual(await staleClones(committed, report), []);
  });
});
