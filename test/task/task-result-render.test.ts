import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { TaskRegistry } from "../../lib/registry.ts";
import { makeTaskTool } from "../../lib/tools.ts";

/** Task result rendering per specs/task-tool.md#rendering. */

initTheme("dark", false);
const theme = { fg: (_color: string, text: string) => text } as never;
const context = {} as never;

function render(text: string, expanded: boolean, width: number): readonly string[] {
  const tool = makeTaskTool({ registry: () => new TaskRegistry(() => undefined) });
  if (tool.renderResult === undefined) throw new Error("no renderResult");
  const result = { content: [{ type: "text" as const, text }], details: {} };
  const component = tool.renderResult(result as never, { expanded } as never, theme, context);
  return component.render(width);
}

test("collapsed: each line is truncated to the terminal width, one terminal line each", () => {
  const long = "x".repeat(300);
  const lines = render(`${long}\nshort`, false, 120);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => visibleWidth(line) <= 120));
  assert.equal(lines[1], "short");
});

test("collapsed: a wide terminal shows more than 80 characters of a line", () => {
  const text = "y".repeat(200);
  const [line] = render(text, false, 300);
  assert.equal(line, text);
});

test("collapsed: ten lines at most, then the hint, truncated to the width", () => {
  const text = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
  const lines = render(text, false, 200);
  assert.equal(lines.length, 11);
  assert.equal(lines[9], "line 9");
  assert.match(lines[10] ?? "", /^\.\.\. \(2 more lines, /);
  const narrow = render(text, false, 10);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 10));
});

test("expanded: every line is shown, wrapped to the width", () => {
  const text = Array.from({ length: 12 }, () => "z".repeat(50)).join("\n");
  const lines = render(text, true, 20);
  assert.ok(lines.length > 12);
  assert.ok(lines.every((line) => visibleWidth(line) <= 20));
});
