import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ToolResult } from "../../lib/engine.ts";
import type { TaskRow } from "../../lib/registry.ts";
import { makeScriptTool } from "../../lib/script-tool.ts";
import { makeSearchTool, searchRuntime } from "../../lib/search-tool.ts";
import { makeTaskTool } from "../../lib/tools.ts";
import {
  call as callBash,
  makeFixture,
  noCtx,
  textOf,
  waitUntil,
  type Fixture,
} from "../bash-tool/support.ts";
import { livePluginCatalog } from "../support/plugin-catalog.ts";
import { must } from "../support/must.ts";

/**
 * specs/search-tool.md#full-output, the full-output hint: the texts of `Bash`, `Script`, and
 * `Task` that name an output file, and that the parameters they print are the ones `SessionSearch` takes.
 */

const fixtures: Fixture[] = [];
after(() => {
  for (const fixture of fixtures) fixture.cleanup();
});

/** A session with the active tools `tools`. */
function session(tools: string[]): Fixture {
  const fixture = makeFixture({ host: { activeTools: () => tools } });
  fixtures.push(fixture);
  return fixture;
}

const OFFERED = ["Bash", "Script", "Task", "SessionSearch"];

function hintOf(taskId: string): string {
  return `use SessionSearch with action: "get", address: "${taskId}", fullOutput: true`;
}

/** The parameters a text's hint prints, exactly as printed. */
function printedParams(text: string): Record<string, unknown> {
  const printed = must(/use SessionSearch with (action: .*?, fullOutput: true)/.exec(text)?.[1]);
  return JSON.parse(`{${printed.replaceAll(/(\w+): /g, '"$1": ')}}`);
}

/** The result of `SessionSearch`, called with what `text` prints plus `more`. */
async function follow(
  fixture: Fixture,
  text: string,
  more: Record<string, unknown> = {},
): Promise<string> {
  const { agentDir } = fixture;
  const tool = makeSearchTool({
    runtime: searchRuntime({ zone: "UTC", indexPath: join(fixture.root, "search.sqlite") }),
    host: () => ({ sessionFile: undefined, agentDirectory: agentDir, main: true }),
  });
  const params = { ...printedParams(text), ...more };
  const result = await tool.execute("s1", params as never, undefined, undefined, noCtx);
  assert.equal(result.isError, undefined, textOf(result));
  return textOf(result);
}

function callScript(fixture: Fixture, params: Record<string, unknown>): Promise<ToolResult> {
  const tool = makeScriptTool({ ...fixture.deps, catalog: livePluginCatalog() });
  return tool.execute("c1", params as never, undefined, undefined, noCtx);
}

async function readTask(fixture: Fixture, taskId: string): Promise<string> {
  const { registry, host } = fixture;
  const tool = makeTaskTool({ registry: () => registry, session: () => host });
  const params = { action: "read", taskId };
  return textOf(await tool.execute("t1", params as never, undefined, undefined, noCtx));
}

function idAndPath(result: ToolResult): { taskId: string; outputPath: string } {
  return { taskId: String(result.details.taskId), outputPath: String(result.details.outputPath) };
}

test("the key a cut foreground Bash result prints gives its full output", async () => {
  const fixture = session(OFFERED);
  const result = await callBash(fixture, { command: "seq 1 300" });
  const { taskId, outputPath } = idAndPath(result);
  assert.equal(
    textOf(result).split("\n")[0],
    `[Lines 1–250 of 300 not shown; full output: ${outputPath}. Search it with rg or read it, or ${hintOf(taskId)}.]`,
  );
  const full = await follow(fixture, textOf(result));
  const numbers = Array.from({ length: 300 }, (_, index) => String(index + 1));
  assert.deepEqual(full.split("\n").slice(2, 302), numbers);
  assert.match(await follow(fixture, textOf(result), { query: "123" }), /^line 123 · offset 380 /m);
});

test("the key a background Bash call prints works from its start and from its result", async () => {
  const fixture = session(OFFERED);
  const result = await callBash(fixture, { command: "seq 1 300", background: true });
  const { taskId, outputPath } = idAndPath(result);
  assert.equal(
    textOf(result),
    `Command started in background (taskId ${taskId}).\nOutput: ${outputPath} (or ${hintOf(taskId)})`,
  );
  const row = must(fixture.registry.get(taskId));
  await waitUntil(() => row.status !== "running", 10000, "the command's end");
  assert.match(await follow(fixture, textOf(result)), /· 300 lines ·/);
  assert.match(await follow(fixture, must(row.result)), /· 300 lines ·/);
  // Task read keeps the header line whole and does not name the file twice (specs/task-tool.md#read).
  const read = await readTask(fixture, taskId);
  assert.equal(read.includes(`or ${hintOf(taskId)}.]`), true, read);
  assert.equal(read.includes("Full output: "), false, read);
});

test("the key a cut Script result prints gives its full return value, in both deliveries", async () => {
  const fixture = session(OFFERED);
  const code = `export default "${"z".repeat(3000)}é";`;
  for (const background of [false, true]) {
    const result = await callScript(fixture, { code, background });
    const { taskId, outputPath } = idAndPath(result);
    const row = must(fixture.registry.get(taskId));
    await waitUntil(() => row.status !== "running", 10000, "the script's end");
    const text = background ? must(row.result) : textOf(result);
    const line = `Full return value: ${outputPath} (or ${hintOf(taskId)})`;
    assert.equal(text.split("\n").includes(line), true, text);
    assert.equal((await follow(fixture, text)).includes(`${"z".repeat(3000)}é`), true);
  }
});

test("Task read names SessionSearch on a bash and a script row of this session only", async () => {
  const fixture = session(OFFERED);
  const { registry, agentDir } = fixture;
  const spec = { cohort: "c", label: "l", background: true };
  const lastLine = async (row: TaskRow, orphan: boolean): Promise<string> => {
    const resultPath = join(agentDir, "output", `${row.taskId}.log`);
    mkdirSync(dirname(resultPath), { recursive: true });
    writeFileSync(resultPath, "x\n");
    registry.settle(row, { status: "completed", result: "x", resultPath });
    Object.defineProperty(row, "orphan", { value: orphan });
    const text = await readTask(fixture, row.taskId);
    const last = must(text.split("\n").at(-1));
    return last.replace(resultPath, "PATH").replace(hintOf(row.taskId), "HINT");
  };
  assert.equal(
    await lastLine(registry.register({ kind: "bash", ...spec }), false),
    "Full output: PATH (or HINT)",
  );
  assert.equal(
    await lastLine(registry.register({ kind: "script", ...spec }), false),
    "Full output: PATH (or HINT)",
  );
  assert.equal(
    await lastLine(registry.register({ kind: "agent", ...spec }), false),
    "Full output: PATH",
  );
  assert.equal(
    await lastLine(registry.register({ kind: "bash", ...spec }), true),
    "Full output: PATH",
  );
});

test("a stored Bash header names SessionSearch in a preview only where the Full output line would", async () => {
  const tools = [...OFFERED];
  const fixture = session(tools);
  const search = must(tools.pop());
  const stored = async (offered: boolean): Promise<TaskRow> => {
    if (offered) tools.push(search);
    const result = await callBash(fixture, { command: "seq 1 300", background: true });
    const row = must(fixture.registry.get(idAndPath(result).taskId));
    await waitUntil(() => row.status !== "running", 10000, "the command's end");
    if (offered) tools.pop();
    assert.equal(must(row.result).includes(hintOf(row.taskId)), offered);
    return row;
  };
  for (const row of [await stored(true), await stored(false)]) {
    const header = `[Lines 1–250 of 300 not shown; full output: ${must(row.resultPath)}. Search it with rg or read it`;
    const first = async (): Promise<string> => {
      const text = await readTask(fixture, row.taskId);
      assert.equal(text.includes("Full output: "), false, text);
      return must(text.split("\n")[0]);
    };
    assert.equal(await first(), `${header}.]`);
    tools.push(search);
    assert.equal(await first(), `${header}, or ${hintOf(row.taskId)}.]`);
    Object.defineProperty(row, "orphan", { value: true });
    assert.equal(await first(), `${header}.]`);
    tools.pop();
  }
});

test("a session without SessionSearch, or one that has ended, gets the path alone", async () => {
  const ended = makeFixture({
    host: {
      activeTools: () => {
        throw new Error("the session has ended");
      },
    },
  });
  fixtures.push(ended);
  for (const fixture of [session(["Bash", "Script", "Task"]), ended]) {
    const cut = await callBash(fixture, { command: "seq 1 300" });
    assert.equal(
      textOf(cut).split("\n")[0],
      `[Lines 1–250 of 300 not shown; full output: ${idAndPath(cut).outputPath}. Search it with rg or read it.]`,
    );
    const started = await callBash(fixture, { command: "true", background: true });
    const { taskId, outputPath } = idAndPath(started);
    assert.equal(textOf(started).endsWith(`\nOutput: ${outputPath}`), true, textOf(started));
    const row = must(fixture.registry.get(taskId));
    await waitUntil(() => row.status !== "running", 10000, "the command's end");
    assert.equal((await readTask(fixture, taskId)).endsWith(`\nFull output: ${outputPath}`), true);
    const script = await callScript(fixture, { code: `export default "${"z".repeat(3000)}";` });
    const line = `Full return value: ${idAndPath(script).outputPath}`;
    assert.equal(textOf(script).split("\n").includes(line), true, textOf(script));
  }
});
