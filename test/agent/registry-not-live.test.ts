import { test } from "node:test";
import assert from "node:assert/strict";
import { DispatchEngine, type BootSnapshot, type ToolResult } from "../../lib/engine.ts";
import { engineDeps } from "../support/engine-deps.ts";
import { at } from "../support/must.ts";

/**
 * An Agent call into a task registry that is not live
 * (specs/task-registry.md#ownership): registration fails before any row exists, and the
 * tool error carries the failure as the result contract's registration failureCode
 * (specs/agent-tool.md#result-contract).
 */

const boot = {
  cwd: "/tmp",
  config: {
    merged: {},
    layers: {},
    projectRoot: "/tmp",
    diagnostics: [],
    liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
  },
  agents: [],
  agentIndex: new Map(),
  skills: [],
  skillIndex: new Map(),
  plugins: [],
  pluginIndex: new Map(),
  diagnostics: [],
  maxRecoveryRetries: 0,
  sessionTtlDays: 30,
} as unknown as BootSnapshot;

function textOf(result: ToolResult): string {
  const first = at(result.content, 0);
  if (first.type !== "text") assert.fail(`expected text content, got ${first.type}`);
  return first.text;
}

test("an Agent call into a task registry that is not live fails with the registration failureCode (specs/agent-tool.md#result-contract)", async () => {
  const engine = new DispatchEngine(
    boot,
    () => undefined,
    undefined,
    undefined,
    undefined,
    engineDeps(),
  );
  engine.registry.end();
  const result = await engine.dispatch({
    toolCallId: "call-1",
    params: { task: "do the thing" },
    host: undefined,
    cohortId: "cohort-1",
  });
  assert.equal(result.isError, true);
  assert.equal(
    textOf(result),
    "Agent error: task registry is not live: the owning session has ended",
  );
  assert.deepEqual(result.details, {
    failurePhase: "registration",
    failureCode: "registry-not-live",
  });
  assert.equal(engine.registry.list().length, 0, "no task row is registered");
});
