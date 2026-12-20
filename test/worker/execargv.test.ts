import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startWorker } from "../../lib/extension/thread.ts";
import { runScript } from "../../lib/script-runner.ts";
import { searchRuntime } from "../../lib/search-tool.ts";
import { workerExecArgv } from "../../lib/worker/execargv.ts";
import { harness, readyHarness, until } from "../extension-task/support.ts";
import {
  cleanupRoots,
  fixture,
  headerLine,
  userLine,
  writeSession,
} from "../search-tool/support.ts";

/** Worker command-line options per specs/package.md#worker-execargv. */

const VARIABLE = "PI_DENT_WORKER_EXECARGV";
const INVALID = /^PI_DENT_WORKER_EXECARGV must be a JSON array of strings: .+/;
const root = mkdtempSync(join(tmpdir(), "pi-dent-worker-execargv-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
  cleanupRoots();
});

async function withVariable<T>(value: string | undefined, body: () => Promise<T> | T): Promise<T> {
  const saved = process.env[VARIABLE];
  if (value === undefined) delete process.env[VARIABLE];
  else process.env[VARIABLE] = value;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env[VARIABLE];
    else process.env[VARIABLE] = saved;
  }
}

function invalidError(value: string): unknown {
  try {
    workerExecArgv({ [VARIABLE]: value });
  } catch (error) {
    return error;
  }
  return undefined;
}

// specs/package.md#worker-execargv
test("unset, empty and whitespace-only values give an empty execArgv", () => {
  assert.deepEqual(workerExecArgv({}), []);
  assert.deepEqual(workerExecArgv({ [VARIABLE]: "" }), []);
  assert.deepEqual(workerExecArgv({ [VARIABLE]: " \t\n " }), []);
});

// specs/package.md#worker-execargv
test("a JSON array of strings is the execArgv, in order and unchanged", () => {
  const options = ["--experimental-vfs", "--require=/p/pre load.cjs", "--vfs-load=/a.zip", "--x"];
  assert.deepEqual(workerExecArgv({ [VARIABLE]: ` ${JSON.stringify(options)} ` }), options);
  assert.deepEqual(workerExecArgv({ [VARIABLE]: "[]" }), []);
});

// specs/package.md#worker-execargv
test("invalid JSON, a non-array and a non-string element fail with worker-execargv-invalid", () => {
  for (const value of ["--no-warnings", "[", '{"a":1}', '"--no-warnings"', "null", '["--a", 1]']) {
    const error = invalidError(value);
    assert.ok(error instanceof Error, value);
    assert.match(error.message, INVALID, value);
    assert.equal(Reflect.get(error, "code"), "worker-execargv-invalid", value);
  }
});

// specs/package.md#worker-execargv
test("a Script run's worker gets the configured execArgv", async () => {
  const options = ["--no-warnings", "--no-deprecation"];
  const result = await withVariable(
    JSON.stringify(options),
    () =>
      runScript({
        code: "export default process.execArgv;",
        filename: join(root, "execargv.ts"),
        cwd: root,
        input: undefined,
        aliases: {},
      }).promise,
  );
  assert.equal(result.exitReason, "ok", JSON.stringify(result.error));
  assert.deepEqual(result.returnValue, options);
});

// specs/package.md#worker-execargv
test("an invalid value settles a Script run as threw with worker-execargv-invalid", async () => {
  const result = await withVariable(
    '["--no-warnings", 1]',
    () =>
      runScript({
        code: "export default 1;",
        filename: join(root, "invalid.ts"),
        cwd: root,
        input: undefined,
        aliases: {},
      }).promise,
  );
  assert.equal(result.exitReason, "threw");
  assert.match(result.error?.message ?? "", INVALID);
  assert.equal(result.error?.code, "worker-execargv-invalid");
});

// specs/package.md#worker-execargv: a flag Node refuses fails the worker's creation.
test("a Script run whose worker Node refuses leaves no abort listener on its signal", async () => {
  const controller = new AbortController();
  await withVariable('["--definitely-not-a-node-option"]', async () => {
    const run = runScript({
      code: "export default 1;",
      filename: join(root, "refused.ts"),
      cwd: root,
      input: undefined,
      aliases: {},
      signal: controller.signal,
    });
    await assert.rejects(run.promise, { code: "ERR_WORKER_INVALID_EXEC_ARGV" });
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

// specs/script-tool.md#result-contract: an abort during the worker's construction still aborts the run.
test("a Script run aborted while its worker is constructed settles aborted", async () => {
  const controller = new AbortController();
  const input = {
    get value() {
      controller.abort();
      return 5;
    },
  };
  const result = await withVariable(
    undefined,
    () =>
      runScript({
        code: "export default input.value;",
        filename: join(root, "abort-in-clone.ts"),
        cwd: root,
        input,
        aliases: {},
        signal: controller.signal,
      }).promise,
  );
  assert.equal(result.exitReason, "aborted");
});

// specs/package.md#worker-execargv and specs/extension-task-api.md#settlement: the value is read
// when the job's worker starts, after the worker check.
test("an invalid value set after the worker check fails a job with start-failed", async () => {
  const h = await withVariable(undefined, readyHarness);
  const ends: unknown[] = [];
  const taskId = await withVariable("[1]", async () => {
    const registered = h.register({ key: "argv", onEnd: (end: unknown) => ends.push(end) });
    await until(() => ends.length === 1, "onEnd");
    return registered.taskId;
  });
  const row = h.registry.get(String(taskId));
  assert.equal(row?.status, "failed");
  assert.match(String(row?.result), /PI_DENT_WORKER_EXECARGV must be a JSON array of strings: /);
  const end = ends[0];
  assert.ok(typeof end === "object" && end !== null);
  assert.equal(Reflect.get(end, "status"), "failed");
  assert.equal(Reflect.get(end, "code"), "start-failed");
  assert.match(
    String(Reflect.get(end, "result")),
    /^Extension task could not start: PI_DENT_WORKER_EXECARGV must be a JSON array of strings: /,
  );
});

// specs/package.md#worker-execargv and specs/extension-task-api.md#worker
test("a job worker gets the configured execArgv", async () => {
  const bootstrap = join(root, "echo.mjs");
  writeFileSync(
    bootstrap,
    `import { parentPort } from "node:worker_threads";\nparentPort.postMessage(process.execArgv);\n`,
  );
  const options = ["--no-deprecation", "--no-warnings"];
  const seen = await withVariable(JSON.stringify(options), () => {
    const worker = startWorker(pathToFileURL(bootstrap), undefined);
    return new Promise<unknown>((resolve, reject) => {
      worker.once("message", (message: unknown) => {
        void worker.terminate();
        resolve(message);
      });
      worker.once("error", reject);
    });
  });
  assert.deepEqual(seen, options);
});

// specs/package.md#worker-execargv and specs/extension-task-api.md#worker
test("an invalid value fails the worker check with the variable named", async () => {
  await withVariable("{", async () => {
    const h = harness();
    h.start();
    assert.equal(await h.ready(), false);
    assert.equal(h.reports.length, 1, h.reports.join("\n"));
    assert.match(
      h.reports[0] ?? "",
      /^extension task API: job workers are not available: PI_DENT_WORKER_EXECARGV must be a JSON array of strings: .+/,
    );
  });
});

// specs/package.md#worker-execargv and specs/search-tool.md#abort
test("an invalid value ends a SessionSearch regex find as SessionSearch failed", async () => {
  const made = fixture("search-tool-worker-execargv-");
  writeSession(made.mainFile, headerLine("main-session-0001"), userLine("a", null, "alpha", 1));
  const result = await withVariable("[1]", () =>
    searchRuntime({ indexPath: made.db, zone: "UTC" }).execute({
      sessionFile: made.mainFile,
      agentDirectory: made.agentDir,
      main: true,
      params: { action: "find", query: "alph(a)", regex: true } as never,
      signal: undefined,
    }),
  );
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  assert.equal(result.isError, true);
  assert.match(
    text,
    /^SessionSearch failed: PI_DENT_WORKER_EXECARGV must be a JSON array of strings: .+/,
  );
});
