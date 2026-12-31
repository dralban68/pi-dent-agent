import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { LineScanner, openOutput, outputText } from "../../lib/output/read.ts";
import type { SearchHost } from "../../lib/search-tool.ts";
import {
  START,
  assistantLine,
  cleanupRoots,
  fixture,
  harness,
  headerLine,
  largestHold,
  messageLine,
  ownSessionDir,
  toolCall,
  userLine,
  writeSession,
  type Harness,
  type Outcome,
} from "./support.ts";

/** specs/search-tool.md#full-output: `get` with `fullOutput`, on output files the tests write. */

const restoreEnv = ownSessionDir();
after(() => {
  restoreEnv();
  cleanupRoots();
});

const TASK = "1a2b3c4d";

/** A `toolResult` entry whose `details` are `details`. */
function resultLine(id: string, parentId: string | null, details: unknown): string {
  const content = [{ type: "text", text: "the excerpt" }];
  const message = { role: "toolResult", toolName: "Bash", toolCallId: "c1", content, details };
  return messageLine(id, parentId, message, 3);
}

interface Project {
  h: Harness;
  host: SearchHost;
  mainFile: string;
  agentDir: string;
  root: string;
  outputDir: string;
  /** The output file of `TASK`. */
  log: string;
  /** One `get` with `fullOutput`, by task ID unless `params` say otherwise. */
  full(params?: Record<string, unknown>, signal?: AbortSignal): Promise<Outcome>;
}

/** A main session whose item `r1` is the result of `TASK`, and its output file unless `null`. */
function project(output: string | Uint8Array | null, clock?: Harness["clock"]): Project {
  const made = fixture("search-tool-full-output-");
  writeSession(
    made.mainFile,
    headerLine("main-session-id-0001"),
    userLine("u1", null, "run it", 1),
    assistantLine("a1", "u1", [toolCall("c1", "Bash", { command: "ls" })], 2),
    resultLine("r1", "a1", { taskId: TASK, outputPath: "/etc/passwd" }),
  );
  const outputDir = join(made.agentDir, "output");
  mkdirSync(outputDir);
  const log = join(outputDir, `${TASK}.log`);
  if (output !== null) writeFileSync(log, output);
  const h = harness({ db: made.db, ...(clock === undefined ? {} : { clock }) });
  const host = { sessionFile: made.mainFile, agentDirectory: made.agentDir, main: true };
  return {
    h,
    host,
    outputDir,
    log,
    root: made.root,
    mainFile: made.mainFile,
    agentDir: made.agentDir,
    full: (params = {}, signal) =>
      h.call(host, { action: "get", address: TASK, fullOutput: true, ...params }, signal),
  };
}

/** The error text of a call that must be refused. */
async function refusal(outcome: Promise<Outcome>): Promise<string> {
  const { isError, text } = await outcome;
  assert.equal(isError, true, text);
  return text;
}

const NO_FILE = `task ${TASK} has no output file: none was written, or it was removed`;

test("a task ID and an item address give the same output, with its size", async () => {
  const made = project("one\ntwo é\nthree\n");
  for (const address of [TASK, "self:r1", ` ${TASK} `]) {
    const outcome = await made.full({ address });
    const shown = address.trim();
    assert.deepEqual(outcome.lines, [
      `${shown} · full output of task ${TASK} · 3 lines · 17 bytes`,
      "--- text 0..16 of 16 ---",
      ..."one\ntwo é\nthree\n".split("\n"),
      "--- end of text ---",
    ]);
    assert.deepEqual(outcome.details, {
      action: "get",
      fullOutput: true,
      address: shown,
      taskId: TASK,
      lines: 3,
      bytes: 17,
      length: 16,
      offset: 0,
      end: 16,
    });
  }
});

test("without fullOutput true, get returns the item as before", async () => {
  const made = project("the full output\n");
  const expected = [
    "self:r1 · 2026-01-01T00:00:03+00:00 · tool_result Bash · 11 chars",
    "call: self:a1.0",
    "--- text 0..11 of 11 ---",
    "the excerpt",
    "--- end of text ---",
  ].join("\n");
  for (const extra of [{}, { fullOutput: false }, { fullOutput: null }]) {
    const outcome = await made.h.call(made.host, { action: "get", address: "self:r1", ...extra });
    assert.equal(outcome.text, expected);
    assert.equal("fullOutput" in outcome.details, false);
  }
});

test("the fields and values get accepts depend on fullOutput", async () => {
  const made = project("x\n");
  const get = (params: Record<string, unknown>): Promise<string> =>
    refusal(made.h.call(made.host, { action: "get", address: "self:r1", ...params }));
  const item = "address must be an item address such as self:1a2b3c4d or self:1a2b3c4d.0";
  for (const field of ["query", "regex", "caseSensitive"]) {
    const value = field === "query" ? "x" : true;
    assert.equal(await get({ [field]: value }), `${field} is not valid for action get`);
    assert.equal(
      await get({ [field]: value, fullOutput: false }),
      `${field} is not valid for action get`,
    );
  }
  assert.equal(await get({ address: TASK }), item);
  assert.equal(
    await refusal(made.h.call(made.host, { action: "find", fullOutput: true })),
    "fullOutput is not valid for action find",
  );
  const cases: [Record<string, unknown>, string][] = [
    [{ kinds: ["user"] }, "kinds is not valid for action get"],
    [{ query: "" }, "query must be a non-empty string"],
    [{ query: "x".repeat(1001) }, "query must be at most 1000 characters"],
    [{ regex: true }, "regex requires query"],
    [{ limit: 50001 }, "limit must be an integer from 1 to 50000"],
    [{ query: "x", limit: 101 }, "limit must be an integer from 1 to 100"],
    [{ offset: -1 }, "offset must be a non-negative integer"],
    [{ context: 21 }, "context must be an integer from 0 to 20"],
    [{ context: 1 }, "context is not valid with fullOutput"],
  ];
  for (const [params, text] of cases) assert.equal(await refusal(made.full(params)), text);
  assert.match(
    await refusal(made.full({ query: "(", regex: true })),
    /^invalid regular expression/,
  );
  for (const address of [
    undefined,
    "",
    "1A2B3C4D",
    "1a2b3c4",
    "../../1a2b3c4d",
    "output/1a2b3c4d",
  ]) {
    assert.equal(
      await refusal(made.full({ address })),
      `${item}, or a task ID such as 1a2b3c4d`,
      String(address),
    );
  }
  assert.equal((await made.full({ context: 0 })).isError, false);
});

test("an item that is no tool result, or names no task, has no output file", async () => {
  const made = project("x\n");
  assert.equal(
    await refusal(made.full({ address: "self:u1" })),
    "fullOutput needs a tool_result item: self:u1 is a user item",
  );
  assert.equal(
    await refusal(made.full({ address: "self:a1.0" })),
    "fullOutput needs a tool_result item: self:a1.0 is a tool_call item",
  );
  assert.equal(await refusal(made.full({ address: "self:zz" })), "no item self:zz");
});

test("a task ID in a transcript never leads out of the output directory", async () => {
  const made = project("x\n");
  writeFileSync(join(made.agentDir, "secret.log"), "secret");
  writeFileSync(join(made.outputDir, "secret.log"), "secret");
  const hostile: unknown[] = ["../secret", "..", "a/b", "/etc/passwd", "secret", "", 7, null];
  const lines = hostile.map((taskId, index) => resultLine(`h${index}`, null, { taskId }));
  writeSession(
    made.mainFile,
    headerLine("main-session-id-0001"),
    ...lines,
    resultLine("p1", null, { outputPath: made.log }),
    resultLine("p2", null, undefined),
  );
  for (const id of [...hostile.map((_, index) => `h${index}`), "p1", "p2"]) {
    assert.equal(
      await refusal(made.full({ address: `self:${id}` })),
      `self:${id} records no task, so it has no output file`,
    );
  }
});

test("a missing file or directory names the task; an empty file is an empty output", async () => {
  const made = project("");
  const empty = await made.full();
  assert.equal(empty.isError, false);
  assert.deepEqual(empty.lines, [
    `${TASK} · full output of task ${TASK} · 0 lines · 0 bytes`,
    "--- text 0..0 of 0 ---",
    "--- end of text ---",
  ]);
  assert.deepEqual((await made.full({ query: "x" })).lines, [
    `${TASK} · full output of task ${TASK} · 0 lines · 0 bytes`,
    "(no matching lines from offset 0)",
    "--- end of text ---",
  ]);
  for (const path of [made.log, made.outputDir, made.agentDir]) {
    rmSync(path, { recursive: true });
    assert.equal(await refusal(made.full()), NO_FILE);
    assert.equal(await refusal(made.full({ address: "self:r1" })), NO_FILE);
  }
});

test("a symbolic link at the file, output/, or the agent directory is refused", async () => {
  for (const level of ["log", "outputDir", "agentDir"] as const) {
    const made = project("secret\n");
    const path = made[level];
    const moved = join(made.root, "moved");
    renameSync(path, moved);
    symlinkSync(moved, path);
    const expected = level === "log" ? "regular file" : "directory";
    for (const address of [TASK, "self:r1"]) {
      assert.equal(
        await refusal(made.full({ address })),
        `the output file of task ${TASK} was refused: ${path} is not a ${expected}`,
      );
    }
  }
  const dangling = project(null);
  symlinkSync(join(dangling.root, "nowhere"), dangling.log);
  assert.match(await refusal(dangling.full()), /is not a regular file$/);
});

test("a file swapped for a symbolic link while it is opened is never read through the link", async () => {
  const made = project("mine\n");
  const secret = join(made.root, "secret");
  writeFileSync(secret, "secret\n");
  const kept = join(made.root, "kept");
  let linked = false;
  const swap = (): void => {
    if (linked) {
      rmSync(made.log);
      renameSync(kept, made.log);
    } else {
      renameSync(made.log, kept);
      symlinkSync(secret, made.log);
    }
    linked = !linked;
  };
  let read = 0;
  for (let round = 0; round < 300; round += 1) {
    let going = true;
    const spin = (): void => {
      if (!going) return;
      swap();
      setImmediate(spin);
    };
    setTimeout(spin, round % 3);
    const outcome = await made.full();
    going = false;
    assert.equal(outcome.text.includes("secret\n"), false, outcome.text);
    if (!outcome.isError) {
      read += 1;
      assert.equal(outcome.lines[2], "mine");
    }
  }
  assert.equal(read > 0, true, "some calls opened the file itself");
});

test("a FIFO and a directory in the file's place are refused without waiting", async () => {
  const fifo = project(null);
  await promisify(execFile)("mkfifo", [fifo.log]);
  const directory = project(null);
  mkdirSync(directory.log);
  for (const made of [fifo, directory]) {
    const outcome = await made.full();
    assert.equal(
      outcome.text,
      `the output file of task ${TASK} was refused: ${made.log} is not a regular file`,
    );
    assert.equal(outcome.elapsed < 1000, true, `took ${outcome.elapsed} ms`);
  }
});

test("the log of a child session and of a script's nested call is found from its item", async () => {
  const made = project("main\n");
  const child = join(made.agentDir, "kid-cccc0001.jsonl");
  writeSession(child, headerLine("kid-session-id-0002"), resultLine("k1", null, { taskId: TASK }));
  const childOutput = join(made.agentDir, "kid-cccc0001.agents", "output");
  mkdirSync(childOutput, { recursive: true });
  writeFileSync(join(childOutput, `${TASK}.log`), "child\n");
  // A tool log's nested calls ran in the session that called Script (specs/script-tool.md#tool-log).
  const nested = "eeee0001";
  writeSession(
    join(made.agentDir, "script-dddd0001.jsonl"),
    headerLine("dddd0001"),
    resultLine("n1", null, { taskId: nested }),
  );
  writeFileSync(join(made.outputDir, `${nested}.log`), "nested\n");
  const found = await made.h.call(made.host, { action: "find", tool: "Bash", scope: "tree" });
  const addresses = [...found.text.matchAll(/^(\S+:(?:k1|n1)) /gm)].map((match) => match[1]);
  assert.equal(addresses.length, 2, found.text);
  for (const address of addresses) {
    const outcome = await made.full({ address });
    const text = address?.endsWith(":k1") === true ? "child" : "nested";
    assert.equal(outcome.lines[2], text, outcome.text);
  }
});

test("pages join to the whole output, multi-byte characters across read chunks included", async () => {
  // 262144-byte reads split characters of 2, 3, and 4 bytes at different places.
  const whole = `a${"€".repeat(100000)}é${"😀".repeat(80000)}\nend`;
  const made = project(whole);
  const parts: string[] = [];
  let offset = 0;
  for (;;) {
    const outcome = await made.full({ offset, limit: 50000 });
    const start = outcome.text.indexOf(" ---\n") + 5;
    const end = outcome.text.lastIndexOf("\n--- ");
    parts.push(outcome.text.slice(start, end));
    assert.equal(
      outcome.lines[0],
      `${TASK} · full output of task ${TASK} · 2 lines · ${Buffer.byteLength(whole)} bytes`,
    );
    const next = /^--- cut: continue with offset (\d+) ---$/.exec(outcome.lines.at(-1) ?? "");
    if (next === null) break;
    offset = Number(next[1]);
  }
  assert.equal(parts.length, 6);
  assert.equal(parts.join("") === whole, true);
  const page = await made.full();
  assert.equal(page.details.end, 10000);
  assert.equal(page.lines.at(-1), "--- cut: continue with offset 10000 ---");
  assert.equal(
    await refusal(made.full({ offset: whole.length + 1 })),
    `offset ${whole.length + 1} is past the end of the text (${whole.length} characters)`,
  );
  assert.equal((await made.full({ offset: whole.length })).details.end, whole.length);
});

test("invalid UTF-8 is U+FFFD, and a byte order mark stays", async () => {
  const bytes = [0xef, 0xbb, 0xbf, 0x61, 0xff, 0x62, 0xe2, 0x82];
  const outcome = await project(Uint8Array.from(bytes)).full();
  assert.equal(outcome.lines[0], `${TASK} · full output of task ${TASK} · 1 lines · 8 bytes`);
  assert.equal(outcome.lines[2], "\uFEFFa\uFFFDb\uFFFD");
});

test("a query lists matching lines, and an offset it prints is where that line starts", async () => {
  const output = "é😀 first\nno\nSecond needle\n\nž😀€ needle two\nlast";
  const made = project(output);
  const outcome = await made.full({ query: "NEEDLE" });
  const second = output.indexOf("Second");
  const third = output.indexOf("ž");
  assert.deepEqual(outcome.lines, [
    `${TASK} · full output of task ${TASK} · 6 lines · ${Buffer.byteLength(output)} bytes`,
    "2 matching lines from offset 0",
    `line 3 · offset ${second} · 13 chars @7 · Second needle`,
    `line 5 · offset ${third} · 15 chars @5 · ž😀€ needle two`,
    "--- end of text ---",
  ]);
  assert.deepEqual(outcome.details.matches, [
    { line: 3, offset: second, length: 13, at: 7, snippet: "Second needle" },
    { line: 5, offset: third, length: 15, at: 5, snippet: "ž😀€ needle two" },
  ]);
  const { unmatched, partlySearched, stopped } = outcome.details;
  assert.deepEqual([unmatched, partlySearched, stopped], [0, 0, false]);
  assert.equal("next" in outcome.details, false);
  const printed = /^line 5 · offset (\d+) /m.exec(outcome.text);
  const page = await made.full({ offset: Number(printed?.[1]) });
  assert.equal(page.lines[2], "ž😀€ needle two");
  // The fields mean what they mean in find.
  const count = async (params: Record<string, unknown>): Promise<number> =>
    ((await made.full(params)).details.matches as unknown[]).length;
  assert.equal(await count({ query: "NEEDLE", caseSensitive: true }), 0);
  assert.equal(await count({ query: "ne+dle$", regex: true }), 1);
  assert.equal(await count({ query: "ne+dle$" }), 0);
  const blank = await made.full({ query: "^$", regex: true });
  assert.equal(blank.lines[2], `line 4 · offset ${third - 1} · 0 chars @0 · (empty)`);
});

test("a query starts at the line that holds offset, and goes on from the offset it gives", async () => {
  const output = Array.from({ length: 45 }, (_, index) => `needle ${index}`).join("\n");
  const made = project(output);
  const lineAt = (offset: number): number => output.slice(0, offset).split("\n").length;
  const numbers: number[] = [];
  let offset: unknown = 0;
  let calls = 0;
  while (typeof offset === "number") {
    const outcome = await made.full({ query: "needle", offset });
    calls += 1;
    numbers.push(...[...outcome.text.matchAll(/^line (\d+) /gm)].map((match) => Number(match[1])));
    const { next } = outcome.details;
    const last =
      next === undefined
        ? "--- end of text ---"
        : `--- cut: continue with offset ${String(next)} ---`;
    assert.equal(outcome.lines.at(-1), last);
    offset = next;
  }
  assert.equal(calls, 3);
  assert.deepEqual(
    numbers,
    Array.from({ length: 45 }, (_, index) => index + 1),
  );
  // The middle of a line, and the line feed that ends it, belong to that line.
  for (const start of [3, output.indexOf("\n")]) {
    assert.match((await made.full({ query: "needle", offset: start, limit: 1 })).text, /^line 1 /m);
  }
  const second = output.indexOf("\n") + 1;
  assert.equal(lineAt(second), 2);
  assert.match((await made.full({ query: "needle", offset: second, limit: 1 })).text, /^line 2 /m);
  assert.match(
    await refusal(made.full({ query: "needle", offset: output.length + 1 })),
    /is past the end of the text/,
  );
});

test("one enormous line gives a bounded result that reports what was not searched", async () => {
  const made = project(`short needle\n${"x".repeat(20_000_000)}needle`);
  const page = await made.full({ offset: 5_000_000 });
  assert.equal(page.lines[1], "--- text 5000000..5010000 of 20000019 ---");
  const found = await made.full({ query: "needle" });
  assert.deepEqual(found.lines.slice(1), [
    "1 matching lines from offset 0",
    "line 1 · offset 0 · 12 chars @6 · short needle",
    "1 lines were searched only in their first 100000 characters, the first at offset 13. Read the rest without query.",
    "--- end of text ---",
  ]);
  const early = await made.full({ query: "x", offset: 13 });
  assert.equal(early.text.length < 1000, true);
  assert.equal(early.details.partlySearched, 0);
  // What is kept of a line does not grow with it.
  const scanner = new LineScanner(0, 100);
  for (let piece = 0; piece < 1000; piece += 1) scanner.push("y".repeat(1000), true);
  const line = scanner.end(true)[0];
  assert.deepEqual([line?.length, line?.head.length], [1_000_000, 100]);
});

test("a read sees the file as long as it was when opened, and a shorter one fails", async () => {
  const made = project("first\n");
  const read = async (change: () => void): Promise<string> => {
    const opened = await openOutput(made.agentDir, TASK);
    if (opened.kind !== "open") throw new Error(opened.kind);
    change();
    try {
      let text = "";
      for await (const piece of outputText(opened.file)) text += piece;
      return text;
    } finally {
      await opened.file.handle.close();
    }
  };
  assert.equal(await read(() => appendFileSync(made.log, "later\n")), "first\n");
  assert.equal((await made.full()).details.length, 12);
  await assert.rejects(
    read(() => truncateSync(made.log, 3)),
    /the file became shorter while it was read/,
  );
});

test("an abort ends a long read at once, and the read holds the event loop only briefly", async () => {
  const made = project(null);
  const fd = openSync(made.log, "w");
  ftruncateSync(fd, 4_000_000_000);
  closeSync(fd);
  for (const params of [{}, { query: "needle" }]) {
    const controller = new AbortController();
    let aborted = 0;
    let outcome: Outcome | undefined;
    const hold = await largestHold(async () => {
      setTimeout(() => {
        aborted = Date.now();
        controller.abort();
      }, 100);
      outcome = await made.full(params, controller.signal);
    });
    assert.equal(outcome?.text, "SessionSearch aborted");
    assert.equal(outcome.isError, true);
    assert.equal(aborted > 0 && Date.now() - aborted < 1000, true);
    assert.equal(hold < 250, true, `held the loop ${hold} ms`);
  }
});

const SLOW = `${"a".repeat(64)}!`;

test("a pattern that backtracks without end costs one line, not the event loop", async () => {
  const made = project(`${SLOW}\naaa\n`);
  let outcome: Outcome | undefined;
  const hold = await largestHold(async () => {
    outcome = await made.full({ query: "^(a+)+$", regex: true });
  });
  assert.deepEqual(outcome?.lines.slice(1), [
    "1 matching lines from offset 0",
    `line 2 · offset ${SLOW.length + 1} · 3 chars @0 · aaa`,
    "1 lines were not matched: the pattern ran over 1000 ms on each. Simplify the pattern.",
    "--- end of text ---",
  ]);
  assert.equal(hold < 250, true, `held the loop ${hold} ms`);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const aborted = await made.full({ query: "^(a+)+$", regex: true }, controller.signal);
  assert.equal(aborted.text, "SessionSearch aborted");
  assert.equal(aborted.elapsed < 1200, true, `took ${aborted.elapsed} ms`);
});

test("the matching budget stops the call at a line it names, the first line always decided", async () => {
  // Virtual time runs 20 ms per real millisecond, so the budget ends inside the first line.
  const from = Date.now();
  const made = project(`${SLOW}\naaa\naaa\n`, {
    now: () => START + (Date.now() - from) * 20,
    set: () => {},
    advance: () => {},
  });
  const outcome = await made.full({ query: "^(a+)+$", regex: true });
  assert.deepEqual(outcome.lines.slice(1), [
    "(no matching lines from offset 0)",
    "1 lines were not matched: the pattern ran over 1000 ms on each. Simplify the pattern.",
    "SessionSearch stopped matching after 5000 ms.",
    `--- cut: continue with offset ${SLOW.length + 1} ---`,
  ]);
  assert.deepEqual([outcome.details.stopped, outcome.details.next], [true, SLOW.length + 1]);
  const rest = await made.full({ query: "^(a+)+$", regex: true, offset: SLOW.length + 1 });
  assert.match(rest.text, /^line 2 · /m);
});
