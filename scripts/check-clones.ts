// Why: a fixed clone left in the baseline could pass silently if it returned; jscpd itself fails
// new clones (`--fail-on-new-clones`), so this checks only the stale direction.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BASELINE = ".jscpd-baseline.json";

type Fingerprints = Map<string, number>;

export async function readFingerprints(path: string): Promise<Fingerprints> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("fingerprints" in parsed)) {
    throw new Error(`${path}: no fingerprints object`);
  }
  const table = parsed.fingerprints;
  if (typeof table !== "object" || table === null) {
    throw new Error(`${path}: fingerprints is not an object`);
  }
  const counts: Fingerprints = new Map();
  for (const [key, value] of Object.entries(table)) {
    if (typeof value !== "number") throw new Error(`${path}: count of ${key} is not a number`);
    counts.set(key, value);
  }
  return counts;
}

export async function staleClones(committedPath: string, currentPath: string): Promise<string[]> {
  const committed = await readFingerprints(committedPath);
  const now = await readFingerprints(currentPath);
  const stale: string[] = [];
  for (const [key, count] of committed) {
    const missing = count - (now.get(key) ?? 0);
    if (missing > 0) stale.push(`${key} x${missing}`);
  }
  return stale;
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "check-clones-"));
  try {
    const current = join(dir, "current-baseline.json");
    await execFileAsync("pnpm", [
      "exec",
      "jscpd",
      "--config",
      ".jscpd.json",
      "--baseline",
      current,
      "--update-baseline",
      "--reporters",
      "silent",
      "--no-tips",
    ]);
    const stale = await staleClones(BASELINE, current);
    if (stale.length > 0) {
      process.stderr.write(
        `${stale.length} baselined clone fingerprint(s) no longer occur. Remove them from ${BASELINE}:\n`,
      );
      for (const line of stale) process.stderr.write(`  ${line}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`clones: every baselined clone of ${BASELINE} still occurs\n`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `check-clones: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
