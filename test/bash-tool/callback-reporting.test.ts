import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapturedOutput, runBash, type BashRunRequest } from "../../lib/bash-tool.ts";
import { call, makeFixture } from "./support.ts";

/**
 * specs/bash-tool.md#output-capture: a host callback failure and an excerpt failure are
 * reported once through the warning channel and never interrupt capture or settlement.
 */

/** A `runBash` request over a temp dir; `reports` and `terminations` collect its report calls. */
function runReq(
  command: string,
  overrides: Partial<BashRunRequest> = {},
): { req: BashRunRequest; reports: string[]; terminations: string[]; root: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-cb-report-"));
  const outputPath = join(root, "out.log");
  writeFileSync(outputPath, "");
  const reports: string[] = [];
  const terminations: string[] = [];
  const req: BashRunRequest = {
    shell: "/bin/sh",
    command,
    cwd: root,
    env: process.env,
    output: new CapturedOutput(),
    outputPath,
    report: (message) => {
      reports.push(message);
    },
    reportTermination: (message) => {
      terminations.push(message);
    },
    ...overrides,
  };
  return { req, reports, terminations, root };
}

test("runBash: a progress entry failure is reported once and capture continues", async () => {
  const { req, reports, root } = runReq("echo hi", {
    onLine: () => {
      throw new Error("projection broken");
    },
  });
  const outcome = await runBash(req).promise;
  assert.equal(outcome.exitReason, "exited");
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(reports, ["progress entry failed: projection broken"]);
  assert.match(readFileSync(req.outputPath, "utf8"), /hi/);
  rmSync(root, { recursive: true, force: true });
});

test("runBash: a partial result failure is reported once and the run still settles", async () => {
  const { req, reports, root } = runReq("echo hi", {
    onPartial: () => {
      throw new Error("ui broken");
    },
  });
  const outcome = await runBash(req).promise;
  assert.equal(outcome.exitReason, "exited");
  assert.deepEqual(reports, ["partial result failed: ui broken"]);
  rmSync(root, { recursive: true, force: true });
});

test("runBash: an excerpt failure is reported once and the raw output is still saved", async () => {
  let calls = 0;
  class FlakyOutput extends CapturedOutput {
    override append(text: string, bytes: number): string[] {
      calls += 1;
      if (calls === 1) throw new Error("excerpt broken");
      return super.append(text, bytes);
    }
  }
  const { req, reports, root } = runReq("echo hi", { output: new FlakyOutput() });
  const outcome = await runBash(req).promise;
  assert.equal(outcome.exitReason, "exited");
  assert.deepEqual(reports, ["output display failed: excerpt broken"]);
  assert.match(readFileSync(req.outputPath, "utf8"), /hi/);
  rmSync(root, { recursive: true, force: true });
});

test("Bash: several failed progress entries reach the session's warning channel once", async () => {
  const warnings: string[] = [];
  const f = makeFixture({ host: { warn: (message) => warnings.push(message) } });
  try {
    let attempts = 0;
    f.registry.progress = () => {
      attempts += 1;
      throw new Error("projection broken");
    };
    const result = await call(f, { command: "printf 'a\\nb\\nc\\n'" });
    assert.equal(result.isError, undefined);
    assert.equal(attempts, 3, "every line's entry was attempted");
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0] ?? "", /^pi-dent: Bash [0-9a-f]+: progress entry failed: /);
  } finally {
    f.cleanup();
  }
});

test("Bash: a partial result failure reaches the session's warning channel", async () => {
  const warnings: string[] = [];
  const f = makeFixture({ host: { warn: (message) => warnings.push(message) } });
  try {
    const result = await call(f, { command: "echo hi" }, undefined, () => {
      throw new Error("ui broken");
    });
    assert.equal(result.isError, undefined);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0] ?? "", /^pi-dent: Bash [0-9a-f]+: partial result failed: /);
  } finally {
    f.cleanup();
  }
});
