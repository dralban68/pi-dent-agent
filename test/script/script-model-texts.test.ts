import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  makeScriptTool,
  SCRIPT_PROMPT_GUIDELINES,
  SCRIPT_PROMPT_SNIPPET,
} from "../../lib/script-tool.ts";
import { makeBashTool } from "../../lib/bash-tool.ts";

/** The model-facing texts match the specs verbatim (specs/script-tool.md#model-texts). */

const specs = join(import.meta.dirname, "..", "..", "specs");

function section(file: string, id: string): string {
  const text = readFileSync(join(specs, file), "utf8");
  const start = text.indexOf(`{#${id}}`);
  assert.ok(start >= 0, `${file}#${id}`);
  const end = text.indexOf("\n## ", start);
  return text.slice(start, end < 0 ? undefined : end);
}

/** The ``…`` and `…` spans that follow each "MUST …" line of a section, in order. */
function quoted(text: string): string[] {
  return [...text.matchAll(/(?:^|\n)(``|`)(?! )(.+?)\1(?=\.?\n|$)/g)].map((m) => m[2] ?? "");
}

test("Script: description, promptSnippet and promptGuidelines match the spec", () => {
  const text = section("script-tool.md", "model-texts");
  const [when, example, moduleSentence, snippet] = quoted(text);
  const tool = makeScriptTool({} as never);
  const description = tool.description ?? "";
  const first = description.indexOf(". ") + 2;
  assert.equal(description.slice(first, first + (when ?? "").length), when);
  assert.ok(description.includes(`${when} ${example}`), description);
  // The bound-tools sentence is quoted inline beside its link, where `quoted` does not reach.
  const unboundSentence = /and the sentence `` (`tools.+)``/.exec(text)?.[1];
  assert.ok(moduleSentence, "spec module sentence");
  assert.ok(unboundSentence, "spec bound-tools sentence");
  assert.ok(description.includes(moduleSentence), description);
  assert.ok(description.includes(unboundSentence), description);
  assert.equal(SCRIPT_PROMPT_SNIPPET, snippet);
  assert.equal(tool.promptSnippet, snippet);
  const block = /```text\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";
  assert.deepEqual([...SCRIPT_PROMPT_GUIDELINES], block.split("\n"));
  assert.deepEqual(tool.promptGuidelines, block.split("\n"));
});

test("Bash: the description ends with the pointers to read and Script", () => {
  const text = section("bash-tool.md", "parameter-schema");
  const pointer = /It MUST end with the sentence\n``(.+)``/.exec(text)?.[1];
  assert.ok(pointer, "spec sentence");
  const tool = makeBashTool({} as never);
  const read = /just before its last sentence, the sentence\n``(.+)``/.exec(text)?.[1];
  assert.ok(read, "spec read sentence");
  assert.ok((tool.description ?? "").endsWith(`${read} ${pointer}`), tool.description);
});
