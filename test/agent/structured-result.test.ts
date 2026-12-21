import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootSnapshot, ToolResult } from "../../lib/engine.ts";
import { makeAgentTool } from "../../lib/tools.ts";

/** specs/agent-tool.md#result-contract: every Agent result carries structuredContent `{ text }`, without the continuation line. */

const emptyBoot = { agents: [] } as unknown as BootSnapshot;

function agentTool(result: ToolResult) {
  return makeAgentTool({
    boot: emptyBoot,
    modelCatalog: "",
    dispatch: async () => result,
    hostProvider: () => undefined,
    cohortFor: () => "cohort-1",
  });
}

function textOf(result: ToolResult): string {
  return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

const run = (result: ToolResult, params: Record<string, unknown>) =>
  agentTool(result).execute("tc-1", params as never, undefined, undefined, undefined as never);

test("a foreground success carries the reply alone and its resume ID", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-agent-structured-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionPath = join(root, "child.jsonl");
  writeFileSync(sessionPath, "");
  const result = await run(
    {
      content: [{ type: "text", text: "pong" }],
      details: { taskId: "t1", results: [{ sessionPath }] },
    },
    { task: "Reply with pong" },
  );
  assert.equal(textOf(result), 'pong\n\n(To continue this agent, call Agent with resume: "t1".)');
  assert.deepEqual(result.structuredContent, { text: "pong", resume: "t1" });
});

test("a foreground success with no session file carries no resume", async () => {
  const result = await run(
    {
      content: [{ type: "text", text: "pong" }],
      details: { taskId: "t1", results: [{ sessionPath: "/nonexistent/child.jsonl" }] },
    },
    { task: "Reply with pong" },
  );
  assert.equal(textOf(result), "pong");
  assert.deepEqual(result.structuredContent, { text: "pong" });
});

test("a background start carries its start text", async () => {
  const text = "Agent general started in background (taskId t2).\nSession: /s.jsonl";
  const result = await run(
    { content: [{ type: "text", text }], details: { background: true, taskId: "t2" } },
    { task: "x", background: true },
  );
  assert.deepEqual(result.structuredContent, { text });
});

test("a failure carries its error text", async () => {
  const text = "Agent error: boom";
  const result = await run(
    { content: [{ type: "text", text }], details: { results: [] }, isError: true },
    { task: "x" },
  );
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { text });
});
