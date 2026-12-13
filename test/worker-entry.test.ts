import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
 * specs/package.md#installation: a worker started from a Node with no flags loads the package's
 * TypeScript when the package is installed under node_modules, and keeps its transform cache in
 * the session's directory, never in the temporary folder; and a worker started from a parent whose
 * command line carries --input-type=module still starts, because every worker the package starts
 * passes `execArgv: []` instead of inheriting the host flags. The Electron and asar half of that
 * section can be checked only in the host app (specs/package.md#gaps).
 */

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "worker-entry-"));
// The driver's temporary folder, standing in for a shared one; not `root` itself, which jiti
// ignores as TMPDIR when it is also the cwd.
const sharedTmp = join(root, "tmp");
mkdirSync(sharedTmp);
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

/**
 * Run `body`, a module body given `load` for the copy's TypeScript, in a Node whose command line
 * carries `flags` when given, its temporary folder `sharedTmp` and its session directory under
 * `root`. With `flags` the parent starts from `--eval` importing the driver, so the flags stand in
 * for host flags a starting thread may carry.
 */
async function runInstalled(body: string, flags?: readonly string[]): Promise<unknown> {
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
  const env = { ...process.env, TMPDIR: sharedTmp, PI_DENT_SESSION_DIR: join(root, "session") };
  const args =
    flags === undefined
      ? [driver]
      : [...flags, "--eval", `await import(${JSON.stringify(pathToFileURL(driver).href)})`];
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: root, env });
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
  assert.deepEqual(readdirSync(sharedTmp), []);
  assert.notDeepEqual(readdirSync(join(root, "session", "tmp", "jiti")), []);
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
  assert.deepEqual(readdirSync(sharedTmp), []);
});

/**
 * specs/extension-task-api.md#worker: the check answers that `ok` was true when the bootstrap loads
 * the check fixture through jiti in the copy.
 */
test("the extension worker check succeeds when the package is installed under node_modules", async () => {
  const result = await runInstalled(`
    const { WorkerCheck, DEFAULT_WORKER_SEAM } = await load("lib/extension/thread.ts");
    const messages = [];
    const check = new WorkerCheck(DEFAULT_WORKER_SEAM, (message) => messages.push(message));
    const ok = await check.ready;
    process.stdout.write(JSON.stringify({ ok, messages }));
  `);
  assert.deepEqual(result, { ok: true, messages: [] });
});

// specs/package.md#installation: every worker thread the package starts starts from a JavaScript
// module with `execArgv: []`; omitting the option inherits host flags such as --input-type=module,
// which Node rejects for a file entry.

test("the Script worker runs a script when the parent Node carries --input-type=module", async () => {
  const result = await runInstalled(
    `
    const { runScript } = await load("lib/script-runner.ts");
    const run = runScript({ code: "return 6 * 7;", filename: ${JSON.stringify(join(root, "script.ts"))}, cwd: ${JSON.stringify(root)}, input: {}, aliases: {} });
    const { exitReason, json, error } = await run.promise;
    process.stdout.write(JSON.stringify({ exitReason, json, error: error?.message }));
  `,
    ["--input-type=module"],
  );
  assert.deepEqual(result, { exitReason: "ok", json: "42" });
});

test("the Search regex worker matches when the parent Node carries --input-type=module", async () => {
  const result = await runInstalled(
    `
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
  `,
    ["--input-type=module"],
  );
  assert.deepEqual(result, { isError: false, hits: ["self:a"] });
});

/**
 * specs/package.md#installation: the job worker starts with `execArgv: []`; and
 * specs/extension-task-api.md#worker: the check succeeds when the check fixture answers `ok`.
 */
test("the extension worker check succeeds when the parent Node carries --input-type=module", async () => {
  const result = await runInstalled(
    `
    const { WorkerCheck, DEFAULT_WORKER_SEAM } = await load("lib/extension/thread.ts");
    const messages = [];
    const check = new WorkerCheck(DEFAULT_WORKER_SEAM, (message) => messages.push(message));
    const ok = await check.ready;
    process.stdout.write(JSON.stringify({ ok, messages }));
  `,
    ["--input-type=module"],
  );
  assert.deepEqual(result, { ok: true, messages: [] });
});
