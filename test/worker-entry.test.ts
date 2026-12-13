import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

/**
 * specs/package.md#installation: the package's workers load their TypeScript modules when the
 * package is installed under node_modules. The workers run in a Node started without flags, so no
 * type-stripping hook reaches them through an inherited `execArgv`.
 */

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "worker-entry-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** A copy of the package under `<root>/node_modules`, its dependencies linked from the checkout. */
function installedCopy(): string {
  const pkg = join(root, "node_modules", "pi-dent-agent");
  if (existsSync(pkg)) return pkg;
  mkdirSync(join(pkg, "test", "search-tool"), { recursive: true });
  cpSync(join(repo, "package.json"), join(pkg, "package.json"));
  cpSync(join(repo, "lib"), join(pkg, "lib"), { recursive: true });
  cpSync(
    join(repo, "test", "search-tool", "support.ts"),
    join(pkg, "test", "search-tool", "support.ts"),
  );
  symlinkSync(join(repo, "node_modules"), join(pkg, "node_modules"), "dir");
  return pkg;
}

/** Run `body`, a module body given `load` for the copy's TypeScript, in a Node without flags. */
async function runInstalled(body: string): Promise<unknown> {
  const pkg = installedCopy();
  const driver = join(root, `driver-${Date.now()}.mjs`);
  const jiti = import.meta.resolve("jiti");
  writeFileSync(
    driver,
    [
      `import { createJiti } from ${JSON.stringify(jiti)};`,
      `const pkg = ${JSON.stringify(pathToFileURL(pkg).href)};`,
      `const load = (path) => createJiti(import.meta.url).import(new URL(path, pkg + "/").href);`,
      body,
    ].join("\n"),
  );
  const { stdout } = await promisify(execFile)(process.execPath, [driver], { cwd: root });
  return JSON.parse(stdout);
}

test("the Script worker runs a script when the package is installed under node_modules", async () => {
  const result = await runInstalled(`
    const { runScript } = await load("lib/script-runner.ts");
    const run = runScript({ code: "return 6 * 7;", filename: ${JSON.stringify(join(root, "script.ts"))}, cwd: ${JSON.stringify(root)}, input: {}, aliases: {} });
    const { exitReason, json, error } = await run.promise;
    process.stdout.write(JSON.stringify({ exitReason, json, error: error?.message }));
  `);
  assert.deepEqual(result, { exitReason: "ok", json: "42" });
});

test("the Search regex worker matches when the package is installed under node_modules", async () => {
  const result = await runInstalled(`
    const s = await load("test/search-tool/support.ts");
    const made = s.fixture("worker-entry-search-");
    s.writeSession(made.mainFile, s.headerLine("main-session-0001"), s.userLine("a", null, "alpha", 1), s.userLine("b", "a", "beta", 2));
    const h = s.harness({ db: made.db });
    const host = { sessionFile: made.mainFile, agentDirectory: made.agentDir, main: true };
    const outcome = await h.call(host, { action: "find", query: "^al.ha$", regex: true });
    h.runtime.stop();
    await h.runtime.backgroundDone();
    s.cleanupRoots();
    process.stdout.write(JSON.stringify({ isError: outcome.isError, hits: s.hitAddresses(outcome) }));
  `);
  assert.deepEqual(result, { isError: false, hits: ["self:a"] });
});
