import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HostSession } from "../../lib/host.ts";
import {
  ProgressLines,
  failureReporter,
  killTreeWindows,
  resolveInvocation,
} from "../../lib/tool-common.ts";

test("resolveInvocation: no session rejects, and the cwd parameter resolves or rejects (specs/bash-tool.md#validation)", () => {
  assert.deepEqual(resolveInvocation(undefined, undefined, "Script"), {
    error: "pi-dent: no invoking session for the Script call",
  });
  const root = mkdtempSync(join(tmpdir(), "invocation-"));
  try {
    mkdirSync(join(root, "sub"));
    const host = { cwd: () => root } as unknown as HostSession;
    const plain = resolveInvocation(host, undefined, "Bash");
    assert.ok("cwd" in plain && plain.cwd === root && plain.sessionCwd === root);
    const relative = resolveInvocation(host, "sub", "Script");
    assert.ok("cwd" in relative && relative.cwd === join(root, "sub"));
    assert.ok("cwd" in relative && relative.sessionCwd === root);
    assert.deepEqual(resolveInvocation(host, "missing", "Bash"), {
      error: `cwd is not an existing directory: ${join(root, "missing")}`,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("progress lines: an entry keeps a long line's first 500 code points and its length", () => {
  const lines = new ProgressLines();
  assert.deepEqual(lines.push(""), [], "no chunk, no entry");
  assert.equal(lines.last(), undefined, "nothing pending yet");
  // The line's parts arrive in whatever chunks the worker posts, across streams.
  assert.deepEqual(lines.push("a".repeat(490) + "b".repeat(30)), [], "no newline, no entry");
  assert.deepEqual(lines.push("c\n"), [
    "a".repeat(490) + "b".repeat(10) + " … [21 characters omitted]",
  ]);
  assert.equal(lines.last(), undefined);
  assert.deepEqual(lines.push("d\n\n"), ["d", ""], "a final newline starts no further line");
  assert.deepEqual(lines.push("tail\nrest"), ["tail"]);
  assert.equal(lines.last(), "rest");
});

test("progress lines: the pending line is bounded, so a chunk costs O(chunk)", () => {
  // 1 MiB of one unterminated line in 20-byte chunks: rescanning the pending
  // line per chunk would burn seconds of host CPU here (specs/bash-tool.md#output-capture's O(chunk)
  // bound, by specs/script-tool.md#timeout-delivery). The bound is wide: the cost is a few
  // tens of milliseconds when the line is kept bounded and seconds when it is not.
  const size = 20;
  const chunks = 52428;
  const lines = new ProgressLines();
  const before = process.cpuUsage();
  for (let n = 0; n < chunks; n++) lines.push("a".repeat(size));
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;
  assert.ok(cpuMs < 1000, `${chunks} chunks of ${size} bytes took ${Math.round(cpuMs)} ms of CPU`);
  assert.equal(
    lines.last(),
    "a".repeat(500) + ` … [${chunks * size - 500} characters omitted]`,
    "the entry is the line's first 500 code points and its cut note",
  );
});

test(
  "killTreeWindows: a taskkill that cannot start is reported and does not escape as an uncaught exception",
  { skip: process.platform === "win32" ? "taskkill exists on Windows" : false },
  async () => {
    const uncaught: unknown[] = [];
    const reports: string[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      // The report is the signal: taskkill's spawn error reaches it after the call returns.
      const reported = new Promise<void>((res) => {
        killTreeWindows(process.pid, (message) => {
          reports.push(message);
          res();
        });
      });
      await reported;
      assert.deepEqual(uncaught, [], `no uncaught exception: ${String(uncaught[0])}`);
      assert.equal(reports.length, 1, reports.join("\n"));
      assert.match(reports[0] ?? "", /process termination failed: spawn taskkill/);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  },
);

// specs/bash-tool.md#timeout-delivery and #output-capture: a failure to start the termination is
// reported even when an output-event failure was reported first, and each kind is reported once.
test("failureReporter: each kind reports its first failure, and termination outlives an output event", () => {
  const warnings: string[] = [];
  const report = failureReporter(
    {
      notify: (message) => {
        warnings.push(message);
      },
    },
    "pi-dent: Bash t1: ",
  );
  report.outputEvent("output display failed: broken excerpt");
  report.outputEvent("output display failed: second");
  report.termination("process termination failed: spawn taskkill ENOENT");
  report.termination("process termination failed: second");
  assert.deepEqual(warnings, [
    "pi-dent: Bash t1: output display failed: broken excerpt",
    "pi-dent: Bash t1: process termination failed: spawn taskkill ENOENT",
  ]);
});
