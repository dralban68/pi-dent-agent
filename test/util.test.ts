import assert from "node:assert/strict";
import { test } from "node:test";
import { messageText } from "../lib/util.ts";

const parts = [
  { type: "text", text: "a" },
  { type: "text", text: "" },
  { type: "image", source: {} },
  { type: "text", text: "b" },
];

test("messageText: a string content is the text", () => {
  assert.equal(messageText("one\ntwo"), "one\ntwo");
});

test("messageText: anything that is no string or array is empty", () => {
  assert.equal(messageText(undefined), "");
  assert.equal(messageText(42), "");
  assert.equal(messageText({ type: "text", text: "x" }), "");
});

test("messageText: text parts are joined by newlines, other parts contribute nothing", () => {
  assert.equal(messageText(parts), "a\n\nb");
});

test("messageText: filterEmptyParts drops the empty parts (the Fleet turn text)", () => {
  assert.equal(messageText(parts, true), "a\nb");
});

test("messageText: a text part without string text contributes nothing in either variant", () => {
  const odd = [{ type: "text", text: "a" }, { type: "text" }, { type: "text", text: "b" }];
  assert.equal(messageText(odd), "a\nb");
  assert.equal(messageText(odd, true), "a\nb");
});
