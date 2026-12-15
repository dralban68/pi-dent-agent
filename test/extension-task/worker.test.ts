import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { harness, jobModule, readyHarness, root, until } from "./support.ts";

/**
 * Job workers per specs/extension-task-api.md#worker and specs/extension-task-api.md#module: the
 * worker check and its failures, TypeScript job modules under node_modules, imports resolved from
 * the module's own location, pi-dent inside a worker thread, and output kept from the process.
 */

const libUrl = (path: string): string => new URL(`../../lib/${path}`, import.meta.url).href;

/** A bootstrap of the test's own, through the seam the worker check offers. */
function bootstrap(name: string, source: string): URL {
  return new URL(jobModule(`bootstraps/${name}.mjs`, source));
}

// specs/extension-task-api.md#worker and specs/extension-task-api.md#probe: each way the check fails.
test("a failed worker check is reported once, probe answers workers false, and register is refused", async () => {
  const cases: Array<[URL, number, string | RegExp]> = [
    [
      bootstrap(
        "answers",
        `import { parentPort } from "node:worker_threads";
parentPort.postMessage({ type: "check", error: "the check fixture did not export ok as true" });`,
      ),
      10_000,
      "extension task API: job workers are not available: the check fixture did not export ok as true",
    ],
    [
      bootstrap("throws", `throw new Error("broken bootstrap");`),
      10_000,
      "extension task API: job workers are not available: broken bootstrap",
    ],
    [
      bootstrap("exits", `process.exit(3);`),
      10_000,
      "extension task API: job workers are not available: the worker exited with code 3",
    ],
    [
      bootstrap("hangs", `setInterval(() => {}, 1000);`),
      50,
      "extension task API: job workers are not available: no answer within 50 ms",
    ],
    [
      new URL("https://example.invalid/bootstrap.mjs"),
      10_000,
      /^extension task API: job workers are not available: .+/,
    ],
  ];
  for (const [url, checkLimitMs, report] of cases) {
    const h = harness({ seam: { bootstrap: url, checkLimitMs } });
    h.start();
    assert.equal(await h.ready(), false, url.href);
    assert.equal((h.emit({ action: "probe" }) as { workers: unknown }).workers, false);
    assert.equal(h.reports.length, 1, h.reports.join("\n"));
    if (typeof report === "string") assert.equal(h.reports[0], report);
    else assert.match(String(h.reports[0]), report);
    assert.deepEqual(h.register({}), {
      ok: false,
      code: "workers-unavailable",
      error: "job workers are not available",
    });
  }
});

// specs/extension-task-api.md#worker and specs/package.md#installation: jiti loads TypeScript under
// node_modules, and each import resolves from the importing module's own location.
test("a TypeScript job module under node_modules loads, with its TypeScript imports and its own packages", async () => {
  const h = await readyHarness();
  jobModule("pkg/node_modules/dep/package.json", JSON.stringify({ name: "dep", main: "index.js" }));
  jobModule("pkg/node_modules/dep/index.js", "module.exports = { greet: (n) => `hi ${n}` };");
  jobModule(
    "pkg/node_modules/ext/helper.ts",
    "export function twice(text: string): string { return text + text; }",
  );
  const module = jobModule(
    "pkg/node_modules/ext/job.ts",
    `import { twice } from "./helper.ts";
import dep from "dep";
interface Input { name: string }
export async function run(input: Input): Promise<{ status: "completed"; result: string }> {
  return { status: "completed", result: twice(dep.greet(input.name)) };
}`,
  );
  const { taskId } = h.register({ module, input: { name: "a" } });
  const row = h.registry.get(String(taskId));
  await until(() => row?.status !== "running", "the job's outcome");
  assert.deepEqual([row?.status, row?.result], ["completed", "hi ahi a"]);
});

// specs/extension-task-api.md#module: none of the host's aliases.
test("a module whose import resolves only through the host fails the job at its start", async () => {
  const h = await readyHarness();
  const module = jobModule(
    "outside/job.ts",
    `import { createEventBus } from "@earendil-works/pi-coding-agent";
export function run() { return { status: "completed", result: String(createEventBus) }; }`,
  );
  const { taskId } = h.register({ module });
  const row = h.registry.get(String(taskId));
  await until(() => row?.status !== "running", "the job's outcome");
  assert.equal(row?.status, "failed");
  assert.match(
    String(row?.result),
    /^Extension task could not start: .*@earendil-works\/pi-coding-agent/,
  );
});

// specs/extension-task-api.md#worker: the host can run in a worker thread; a job worker is then nested.
test("pi-dent running inside a worker thread runs a job in a nested worker", async () => {
  const job = jobModule(
    "nested/job.ts",
    `export function run(input: { n: number }): { status: "completed"; result: string } {
  return { status: "completed", result: "nested " + String(input.n) };
}`,
  );
  const host = jobModule(
    "nested/host.ts",
    `import { parentPort, workerData } from "node:worker_threads";
type Handler = (request: unknown) => void;
const handlers: Handler[] = [];
const bus = { on: (_channel: string, handler: Handler) => handlers.push(handler) };
const emit = (request: Record<string, unknown>) => { for (const h of handlers) h(request); return request.result as Record<string, any>; };
Promise.all([import(workerData.channel), import(workerData.registry)]).then(async ([channel, registries]) => {
  const tasks = new channel.ExtensionTasks({ started: () => false, cohortFor: (id: string) => id, clear() {} }, { report: (m: string) => parentPort!.postMessage({ report: m }) });
  tasks.subscribe(bus, () => {});
  const registry = new registries.TaskRegistry(() => ({ notify() {} }));
  tasks.sessionStarted({ registry: () => registry, cwd: () => "/w", agentDir: () => workerData.agentDir, modelRegistry: () => undefined });
  await emit({ action: "probe" }).ready;
  const { taskId } = emit({ action: "register", extension: "x", label: "l", module: workerData.job, input: { n: 7 } });
  const row = registry.get(taskId);
  while (row.status === "running") await new Promise((r) => setTimeout(r, 2));
  await tasks.sessionEnded();
  parentPort!.postMessage({ status: row.status, result: row.result });
});`,
  );
  const worker = new Worker(new URL(libUrl("worker-entry.mjs")), {
    argv: [host],
    workerData: {
      channel: libUrl("extension/channel.ts"),
      registry: libUrl("registry.ts"),
      job,
      agentDir: root,
    },
  });
  const answer = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await worker.terminate();
  assert.deepEqual(answer, { status: "completed", result: "nested 7" });
});

// specs/extension-task-api.md#worker: nothing a job writes reaches the process's standard streams.
test("what a job writes, captured or past the capture, never reaches the process's standard output", async () => {
  const job = jobModule(
    "quiet/job.ts",
    `import { Writable } from "node:stream";
export function run(): { status: "completed"; result: string } {
  console.log("captured");
  console.error("captured err");
  Writable.prototype.write.call(process.stdout, "past the capture\\n");
  return { status: "completed", result: "done" };
}`,
  );
  const script = jobModule(
    "quiet/main.ts",
    `import { ExtensionTasks } from ${JSON.stringify(libUrl("extension/channel.ts"))};
import { TaskRegistry } from ${JSON.stringify(libUrl("registry.ts"))};
type Handler = (request: unknown) => void;
const handlers: Handler[] = [];
const emit = (request: Record<string, unknown>) => { for (const h of handlers) h(request); return request.result as Record<string, any>; };
const tasks = new ExtensionTasks({ started: () => false, cohortFor: (id: string) => id, clear() {} }, { report: (m: string) => console.log("report " + m) });
tasks.subscribe({ on: (_c: string, h: Handler) => handlers.push(h) }, () => {});
const registry = new TaskRegistry(() => ({ notify() {} }) as never);
tasks.sessionStarted({ registry: () => registry, cwd: () => "/w", agentDir: () => ${JSON.stringify(root)}, modelRegistry: () => undefined });
await emit({ action: "probe" }).ready;
const { taskId } = emit({ action: "register", extension: "x", label: "l", module: ${JSON.stringify(job)} });
const row = registry.get(taskId)!;
while (row.status === "running") await new Promise((r) => setTimeout(r, 2));
await tasks.sessionEnded();
console.log(JSON.stringify(row.progress.map((entry) => entry.line)));`,
  );
  const hook = new URL(libUrl("strip-types-hook.mjs")).pathname;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", hook, new URL(script).pathname],
    { cwd: join(root) },
  );
  assert.equal(stdout, `${JSON.stringify(["captured", "captured err"])}\n`);
});

// specs/extension-task-api.md#settlement and specs/extension-task-api.md#job-end: a job whose
// worker cannot be created fails at its start, and its onEnd says it never started.
test("a job whose worker cannot be created fails with the creation's error, and its onEnd tells it never started", async () => {
  const h = await readyHarness({ jobBootstrap: new URL("https://example.invalid/job-worker.mjs") });
  const ends: unknown[] = [];
  const { taskId } = h.register({ key: "k", onEnd: (end: unknown) => ends.push(end) });
  const row = h.registry.get(String(taskId));
  await until(() => ends.length === 1, "onEnd");
  assert.equal(row?.status, "failed");
  assert.match(
    String(row?.result),
    /^Extension task could not start: The URL must be of scheme file/,
  );
  assert.deepEqual(ends, [
    {
      status: "failed",
      result: row?.result,
      code: "start-failed",
      started: false,
      terminated: false,
    },
  ]);
  assert.deepEqual(h.emit({ action: "find", extension: "web-fetch", key: "k" }), {
    ok: true,
    live: false,
    stopping: false,
  });
});
