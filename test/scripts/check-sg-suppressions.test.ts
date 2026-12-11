import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionProblems } from "../../scripts/check-sg-suppressions.ts";

/** scripts/check-sg-suppressions.ts: every ast-grep-ignore comment states `<rule-id> -- <reason>`. */

test("a suppression in the form `<rule-id> -- <reason>` passes", () => {
  const text = "const x = 1; // ast-grep-ignore: no-empty-catch -- probe: not importable\n";
  assert.deepEqual(suppressionProblems("lib/a.ts", text), []);
});

test("several rule ids before one reason pass", () => {
  const text = "// ast-grep-ignore: no-any, no-as -- generated shape\n";
  assert.deepEqual(suppressionProblems("lib/a.ts", text), []);
});

test("a suppression without a reason fails with its file and line", () => {
  const text = "const a = 1;\n// ast-grep-ignore: no-empty-catch\n";
  assert.deepEqual(suppressionProblems("scripts/b.ts", text), [
    `scripts/b.ts:2: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a suppression with an empty reason fails with its file and line", () => {
  const text = "\n\n// ast-grep-ignore: no-empty-catch --   \n";
  assert.deepEqual(suppressionProblems("lib/c.ts", text), [
    `lib/c.ts:3: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a suppression without the `--` separator fails with its file and line", () => {
  const text = "// ast-grep-ignore: no-empty-catch because it is a probe\n";
  assert.deepEqual(suppressionProblems("index.ts", text), [
    `index.ts:1: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a misspelled marker fails with its file and line", () => {
  const text = "ok();\n// ast-grep-ignroe: no-empty-catch -- probe\n";
  assert.deepEqual(suppressionProblems("lib/d.ts", text), [
    `lib/d.ts:2: misspelled ast-grep-ignore marker: write "ast-grep-ignore: <rule-id> -- <reason>"`,
  ]);
});

test("an ordinary comment that does not name the marker passes", () => {
  const text = "// Fails on an ast-grep suppression comment that states no reason.\n";
  assert.deepEqual(suppressionProblems("scripts/e.ts", text), []);
});

test("a one-line block-comment suppression with a reason passes", () => {
  const text = "/* ast-grep-ignore: no-empty-catch -- probe: not importable */\n";
  assert.deepEqual(suppressionProblems("lib/f.ts", text), []);
});

test("a one-line block-comment suppression without a reason fails with its file and line", () => {
  const text = "/* ast-grep-ignore */\n";
  assert.deepEqual(suppressionProblems("lib/g.ts", text), [
    `lib/g.ts:1: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a block-comment suppression whose reason is only the closing `*/` fails with its file and line", () => {
  const text = "/* ast-grep-ignore: no-empty-catch -- */\n";
  assert.deepEqual(suppressionProblems("lib/h.ts", text), [
    `lib/h.ts:1: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a JSDoc-style suppression without a reason fails with its file and line", () => {
  const text = "/** ast-grep-ignore */\n";
  assert.deepEqual(suppressionProblems("lib/j.ts", text), [
    `lib/j.ts:1: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a JSDoc-style suppression with a reason passes", () => {
  const text = "/** ast-grep-ignore: no-empty-catch -- probe: not importable */\n";
  assert.deepEqual(suppressionProblems("lib/k.ts", text), []);
});

test("a four-slash comment suppression without a reason fails with its file and line", () => {
  const text = "//// ast-grep-ignore\n";
  assert.deepEqual(suppressionProblems("lib/l.ts", text), [
    `lib/l.ts:1: ast-grep-ignore needs the form "<rule-id> -- <reason>": state why the failure needs no report`,
  ]);
});

test("a misspelled block-comment marker fails with its file and line", () => {
  const text = "ok();\n/* ast-grep-ignroe: no-empty-catch -- probe */\n";
  assert.deepEqual(suppressionProblems("lib/i.ts", text), [
    `lib/i.ts:2: misspelled ast-grep-ignore marker: write "ast-grep-ignore: <rule-id> -- <reason>"`,
  ]);
});
