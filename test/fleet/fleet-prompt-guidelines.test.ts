import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type FleetToolDeps, makeFleetTool } from "../../lib/fleet-tool.ts";

const spec = readFileSync(new URL("../../specs/fleet-tool.md", import.meta.url), "utf8");

// specs/fleet-tool.md#query
test("Fleet's description says that a query does not see the target's conversation", () => {
  const from = spec.indexOf("The tool's description MUST", spec.indexOf("{#query}"));
  const text = /```text\n([^`]*(?:`[^`]+`[^`]*)*?)\n *```/.exec(spec.slice(from))?.[1]?.trim();
  assert.ok(from >= 0 && text, "the section has the text");
  const tool = makeFleetTool({ hostProvider: () => undefined } as unknown as FleetToolDeps);
  assert.ok(tool.description.includes(text), tool.description);
});

/** The lines of the first fenced `text` block of specs/fleet-tool.md#prompt-guidelines. */
function specGuidelines(): string[] {
  const from = spec.indexOf("{#prompt-guidelines}");
  const open = spec.indexOf("```text\n", from);
  const close = spec.indexOf("\n```", open);
  assert.ok(from >= 0 && open > from && close > open, "the section has a text block");
  return spec.slice(open + "```text\n".length, close).split("\n");
}

test("Fleet registers the promptGuidelines of specs/fleet-tool.md#prompt-guidelines, in order", () => {
  const tool = makeFleetTool({ hostProvider: () => undefined } as unknown as FleetToolDeps);
  assert.deepEqual(tool.promptGuidelines, specGuidelines());
});
