import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionTaskRow, TaskRegistry } from "../../lib/registry.ts";
import {
  identityTheme,
  renderDetails,
  TaskBrowserState,
  type BrowserTheme,
} from "../../lib/task-browser.ts";
import { at, must } from "../support/must.ts";
import { readyHarness, Remote, settled, until } from "./support.ts";

/**
 * An `extension` row in the task browser: its details page (specs/task-browser.md#script-bash),
 * its navigation keys (specs/browser-navigation.md#navigation-keys), and its kill key
 * (specs/task-browser.md#kill-key).
 */

const KILL = "\x0b";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

const reg = () => new TaskRegistry(() => undefined);

const dateTime = (ms: number): string => {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
};

/** Selection background becomes a visible marker. */
const marker: BrowserTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => `«${text}»`,
};

const addExtension = (
  registry: TaskRegistry,
  fields: { key?: string; counts?: Record<string, number> } = {},
): ExtensionTaskRow =>
  registry.register({
    kind: "extension",
    cohort: "c",
    label: "reformat page",
    background: true,
    extension: "web-fetch",
    ...fields,
  });

const browser = (registry: TaskRegistry, height: number, now = 0): TaskBrowserState =>
  new TaskBrowserState({
    registry,
    zone: "UTC",
    now: () => now,
    height: () => height,
    theme: marker,
  });

/** The details page of the list's last row, opened with `enter`. */
const open = (state: TaskBrowserState): TaskBrowserState => {
  state.render(80);
  state.handleKey("\r");
  return state;
};

// specs/task-browser.md#script-bash: the `Extension` section, `key` and `counts` lines included.
test("details: the Extension section shows extension, key and counts after the label", () => {
  const root = reg();
  const row = addExtension(root, { key: "page-1", counts: { done: 1, total: 3, rate: 0.5 } });
  root.progress(row, "fetched");
  const page = renderDetails({
    row,
    now: row.startedAt + 3_000,
    width: 80,
    height: 14,
    theme: identityTheme,
  });
  assert.equal(page[0], `Task ${row.taskId} · extension · running · 3s`);
  assert.deepEqual(page.slice(1, 13), [
    "Extension",
    "label: reformat page",
    "extension: web-fetch",
    "key: page-1",
    "counts: done 1 · total 3 · rate 0.5",
    "delivery: bg",
    `started: ${dateTime(row.startedAt)}`,
    "",
    "Output",
    "fetched",
    "",
    "",
  ]);
  assert.equal(page[13], "↑↓ scroll · g/G top/bottom · esc back");
});

// specs/task-browser.md#script-bash: the `key` and `counts` lines are absent while the row has no such field.
test("details: a row without key or counts has neither line", () => {
  const root = reg();
  const row = addExtension(root);
  root.settle(row, { status: "completed", result: "done" });
  const page = renderDetails({
    row,
    now: must(row.settledAt),
    width: 80,
    height: 12,
    theme: identityTheme,
  });
  assert.deepEqual(page.slice(1, 10), [
    "Extension",
    "label: reformat page",
    "extension: web-fetch",
    "delivery: bg",
    `started: ${dateTime(row.startedAt)}`,
    `settled: ${dateTime(must(row.settledAt))}`,
    "",
    "Output",
    "(none)",
  ]);
});

// specs/task-browser.md#script-bash: `<value>` is the number's ECMAScript string form, in the counts' key order.
test("details: each count shows its number's string form in key order", () => {
  const root = reg();
  const row = addExtension(root, { counts: { z: -0, a: 1e21, m: -2.25 } });
  const page = renderDetails({ row, now: 0, width: 80, height: 8, theme: identityTheme });
  assert.ok(page.includes("counts: z 0 · a 1e+21 · m -2.25"), page.join("\n"));
});

// specs/task-browser.md#common-rendering: ANSI escapes and control characters are removed from every row value.
test("details: extension, key and count names are stripped of escapes and control characters", () => {
  const root = reg();
  const row = root.register({
    kind: "extension",
    cohort: "c",
    label: "x",
    background: true,
    extension: "web\x1b[31m-fetch\x1b[0m",
    key: "pa\x07ge",
    counts: { "do\x1b[1mne\x1b[0m": 2 },
  });
  const page = renderDetails({ row, now: 0, width: 80, height: 10, theme: identityTheme });
  assert.deepEqual(page.slice(3, 6), ["extension: web-fetch", "key: page", "counts: done 2"]);
});

// specs/task-browser.md#script-bash and specs/extension-task-api.md#progress: the page follows the job's counts and output.
test("details: the open page follows the job's progress, and cleared counts drop the line", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  h.register({ key: "k", input: remote.input({ stopOnAbort: true }) });
  await remote.next("ran");
  const row = must(h.registry.list()[0]);
  assert.ok(row instanceof ExtensionTaskRow);
  const state = open(browser(h.registry, 14));
  remote.send({ do: "progress", update: { line: "page 1", counts: { pages: 1 } } });
  await until(() => row.counts?.pages === 1, "the first counts");
  let page = state.render(80);
  assert.ok(page.includes("counts: pages 1"), page.join("\n"));
  assert.ok(page.includes("page 1"));
  remote.send({ do: "progress", update: { counts: { pages: 2 } } });
  await until(() => row.counts?.pages === 2, "the second counts");
  page = state.render(80);
  assert.ok(page.includes("counts: pages 2"), page.join("\n"));
  remote.send({ do: "progress", update: { counts: {} } });
  await until(() => row.counts === undefined, "the cleared counts");
  page = state.render(80);
  assert.equal(
    page.some((line) => line.startsWith("counts: ")),
    false,
    "an empty counts clears the line",
  );
  assert.ok(page.includes("key: k"));
  remote.close();
});

// specs/browser-navigation.md#navigation-keys: `left` returns to the list page, as `escape` does.
test("navigation: left on an extension details page returns to the list page", () => {
  const root = reg();
  const row = addExtension(root);
  const state = open(browser(root, 6));
  assert.match(at(state.render(80), 0), / · extension · running · /);
  assert.equal(state.handleKey(LEFT), undefined, "left does not close the browser");
  const page = state.render(80);
  assert.equal(page[0], "Tasks · 1 running · 1 total · running only");
  assert.ok(at(page, 1).startsWith("«") && at(page, 1).includes(row.taskId));
});

// specs/browser-navigation.md#navigation-keys: the page has no selection action, so `right` and `enter` do nothing.
test("navigation: right and enter do nothing on an extension details page", () => {
  const root = reg();
  addExtension(root, { key: "k", counts: { n: 1 } });
  const state = open(browser(root, 8));
  const before = state.render(80);
  state.handleKey(RIGHT);
  assert.deepEqual(state.render(80), before);
  state.handleKey("\r");
  assert.deepEqual(state.render(80), before);
});

// specs/browser-navigation.md#home-end-keys and specs/task-browser.md#script-bash: scroll keys, `g` and `G`.
test("navigation: the page opens at the bottom; g, G, up and down scroll it", () => {
  const root = reg();
  const row = addExtension(root, { key: "k" });
  for (let index = 0; index < 30; index++) root.progress(row, `out ${index}`);
  const state = open(browser(root, 8));
  assert.equal(state.render(80).at(-2), "out 29", "the page opens scrolled to the bottom");
  state.handleKey("g");
  assert.equal(at(state.render(80), 1), "Extension", "g shows the top of the page");
  state.handleKey("j");
  assert.equal(at(state.render(80), 1), "label: reformat page", "down scrolls one line");
  state.handleKey("G");
  assert.equal(state.render(80).at(-2), "out 29", "G shows the last output line");
  state.handleKey("k");
  assert.equal(state.render(80).at(-2), "out 28", "up scrolls one line");
});

// specs/task-browser.md#kill-key: an extension row's result text is its job's, whose abort reason names the browser kill.
test("kill key: two presses cancel the job, and the row settles with the job's result", async () => {
  const h = await readyHarness();
  const remote = new Remote();
  h.register({ key: "k", input: remote.input({ stopOnAbort: true }) });
  await remote.next("ran");
  const state = open(browser(h.registry, 10));
  assert.equal(state.render(80).at(-1), "↑↓ scroll · g/G top/bottom · ctrl+k kill · esc back");
  state.handleKey(KILL);
  assert.equal(
    state.render(80).at(-1),
    "↑↓ scroll · g/G top/bottom · ctrl+k again to confirm kill · esc back",
  );
  const row = must(h.registry.list()[0]);
  assert.equal(row.status, "running", "the first press cancels nothing");
  state.handleKey(KILL);
  await until(() => row.status !== "running", "the row's settlement");
  assert.equal(row.status, "cancelled");
  assert.equal(row.result, "stopped: killed by the user from the task browser");
  assert.equal(row.browserKill, true);
  const page = state.render(80);
  assert.match(at(page, 0), / · extension · cancelled · /);
  assert.equal(page.at(-1), "↑↓ scroll · g/G top/bottom · esc back");
  remote.close();
});

// specs/task-browser.md#kill-key: a job killed before its worker is started gets the cancelled-before-start result.
test("kill key: a job killed before it started settles with the cancelled-before-start result", async () => {
  const h = await readyHarness();
  h.register({});
  const state = open(browser(h.registry, 10));
  state.handleKey(KILL);
  state.handleKey(KILL);
  await settled();
  const row = must(h.registry.list()[0]);
  assert.equal(row.status, "cancelled");
  assert.equal(
    row.result,
    "Extension task cancelled before it started: killed by the user from the task browser",
  );
});
