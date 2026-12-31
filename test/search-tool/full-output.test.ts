import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import fsPromises, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { after, mock, test } from "node:test";
import { promisify } from "node:util";
import { LineScanner, openOutput, outputText } from "../../lib/output/read.ts";
import type { PatternEvaluator } from "../../lib/search-eval.ts";
import type { SearchHost } from "../../lib/search-tool.ts";
import {
  assistantLine,
  cleanupRoots,
  fixture,
  harness,
  headerLine,
  messageLine,
  ownSessionDir,
  testClock,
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
function project(
  output: string | Uint8Array | null,
  options: Omit<Parameters<typeof harness>[0], "db"> = {},
): Project {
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
  const h = harness({ db: made.db, ...options });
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

/**
 * The result of `run`, with `before` run just ahead of each open of an output file and `opened`
 * just after it; every other file system call is the real one.
 */
async function aroundOpen<T>(
  steps: { before?: () => void; opened?: (handle: FileHandle) => void },
  run: () => Promise<T>,
): Promise<T> {
  const open = fsPromises.open;
  const replaced = mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
    steps.before?.();
    const handle = await open(...args);
    steps.opened?.(handle);
    return handle;
  });
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    replaced.mock.restore();
    syncBuiltinESMExports();
  }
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

test("a file or directory replaced while the file is opened is never read", async () => {
  const refused = `the output file of task ${TASK} was refused: `;
  const failed = `cannot read the output file of task ${TASK}: `;
  const replacedFile = `${failed}the file was replaced while it was opened`;
  const notRegular = `${refused}LOG is not a regular file`;
  const notDirectory = `${refused}DIR is not a directory`;
  // What takes the place of what, and the error when it does so before and after the open.
  const cases = [
    { place: "log", by: "file", before: replacedFile, opened: replacedFile },
    { place: "log", by: "link", before: `${failed}ELOOP`, opened: notRegular },
    { place: "log", by: "fifo", before: notRegular, opened: notRegular },
    { place: "outputDir", by: "directoryLink", before: notDirectory, opened: notDirectory },
  ] as const;
  for (const { place, by, ...expected } of cases) {
    for (const step of ["before", "opened"] as const) {
      const made = project("mine\n");
      const other = join(made.root, "other");
      mkdirSync(other);
      const secret = join(other, `${TASK}.log`);
      writeFileSync(secret, "secret\n");
      const ready = join(made.root, "ready");
      if (by === "file") writeFileSync(ready, "secret\n");
      else if (by === "fifo") await promisify(execFile)("mkfifo", [ready]);
      else symlinkSync(by === "link" ? secret : other, ready);
      const replace = (): void => {
        renameSync(made[place], join(made.root, "kept"));
        renameSync(ready, made[place]);
      };
      const text = await refusal(aroundOpen({ [step]: replace }, () => made.full()));
      const shown = text.replace(made.log, "LOG").replace(made.outputDir, "DIR");
      assert.equal(shown.startsWith(expected[step]), true, `${by} ${step}: ${text}`);
      assert.equal(text.includes("secret"), false, text);
    }
  }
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

test("only a file below a root is a tool log, whatever a root's file is named", async () => {
  const made = project(null);
  const sessions = dirname(made.mainFile);
  const nested = "eeee0001";
  /** A session file and the output of `taskId`, named `text`, in the agent directory `agents`. */
  const write = (file: string, id: string, taskId: string, agents: string, text: string): void => {
    mkdirSync(join(agents, "output"), { recursive: true });
    writeSession(file, headerLine(id), resultLine("r1", null, { taskId }));
    writeFileSync(join(agents, "output", `${taskId}.log`), text);
  };
  // A project member with the name of a tool log, and a real tool log below it.
  const member = join(sessions, "script-abcd1234.agents");
  write(join(sessions, "script-abcd1234.jsonl"), "abcd1234", TASK, member, "member");
  write(join(member, "script-dddd0001.jsonl"), "dddd0001", nested, member, "nested");
  mkdirSync(join(sessions, "output"));
  writeFileSync(join(sessions, "output", `${TASK}.log`), "not the member's");
  assert.equal((await made.full({ address: "~abcd1234:r1" })).lines[2], "member");
  assert.equal((await made.full({ address: "~abcd1234/script-dddd0001:r1" })).lines[2], "nested");
  // The invoking session is a child itself: its tool logs lie below the root of its own tree.
  const kidFile = join(made.agentDir, "kid-cccc0001.jsonl");
  const kid = join(made.agentDir, "kid-cccc0001.agents");
  write(kidFile, "kid-session-id-0002", TASK, kid, "kid");
  write(join(kid, "script-ffff0001.jsonl"), "ffff0001", nested, kid, "kid's nested");
  const host = { sessionFile: kidFile, agentDirectory: kid, main: false };
  for (const [address, text] of [
    ["self:r1", "kid"],
    ["script-ffff0001:r1", "kid's nested"],
  ]) {
    const outcome = await made.h.call(host, { action: "get", address, fullOutput: true });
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

test("an abort while the file is opened or read is the abort error, and the file is closed", async () => {
  const run = async (
    steps: (made: Project, abort: () => void) => Parameters<typeof aroundOpen>[0],
  ): Promise<void> => {
    const made = project("some output\n");
    const controller = new AbortController();
    const { before, opened } = steps(made, () => controller.abort());
    let held: FileHandle | undefined;
    const keep = (handle: FileHandle): void => {
      held = handle;
      opened?.(handle);
    };
    const around = { ...(before === undefined ? {} : { before }), opened: keep };
    const outcome = await aroundOpen(around, () => made.full({}, controller.signal));
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual([outcome.isError, outcome.text], [true, "SessionSearch aborted"]);
    if (held !== undefined) assert.equal(held.fd, -1, "the file is closed");
  };
  // The file is gone, is replaced, is opened as it should be, and cannot be read.
  await run((made, abort) => ({
    before: () => {
      abort();
      rmSync(made.log);
    },
  }));
  await run((made, abort) => ({
    opened: () => {
      abort();
      renameSync(made.log, join(made.root, "kept"));
      writeFileSync(made.log, "another\n");
    },
  }));
  await run((_made, abort) => ({ opened: abort }));
  await run((_made, abort) => ({
    opened: (handle) => {
      mock.method(handle, "read", async () => {
        abort();
        throw new Error("EIO: i/o error, read");
      });
    },
  }));
});

test("an abort during a long read ends the call without reading the rest", async () => {
  const made = project("x\n".repeat(500_000));
  for (const params of [{}, { query: "needle" }]) {
    const controller = new AbortController();
    let reads = 0;
    const opened = (handle: FileHandle): void => {
      const read = handle.read.bind(handle);
      mock.method(handle, "read", (buffer: Buffer, at: number, length: number, from: number) => {
        reads += 1;
        controller.abort();
        return read(buffer, at, length, from);
      });
    };
    const outcome = await aroundOpen({ opened }, () => made.full(params, controller.signal));
    assert.deepEqual([outcome.isError, outcome.text], [true, "SessionSearch aborted"]);
    assert.equal(reads, 1, "nothing is read after the abort");
  }
});

/** An evaluator that answers with `evaluate`, and what a call needs to use it. */
function evaluating(evaluate: PatternEvaluator["evaluate"], close: () => void = () => {}) {
  return { makeEvaluator: (): PatternEvaluator => ({ evaluate, close }) };
}

test("an abort while a line is evaluated ends the call", async () => {
  const controller = new AbortController();
  const made = project(
    "aaa\n",
    evaluating(async (texts, stop) => {
      controller.abort();
      if (stop()) return { kind: "stopped", positions: [] };
      return { kind: "done", positions: texts.map(() => 0) };
    }),
  );
  const outcome = await made.full({ query: "a+", regex: true }, controller.signal);
  assert.deepEqual([outcome.isError, outcome.text], [true, "SessionSearch aborted"]);
});

test("a line whose evaluation the limit ended is reported, and the lines after it are searched", async () => {
  const made = project(
    "slow\naaa\n",
    evaluating(async (texts) => ({
      kind: "done",
      positions: texts.map((text) => (text === "slow" ? undefined : 0)),
    })),
  );
  const outcome = await made.full({ query: "a+", regex: true });
  assert.deepEqual(outcome.lines.slice(1), [
    "1 matching lines from offset 0",
    "line 2 · offset 5 · 3 chars @0 · aaa",
    "1 lines were not matched: the pattern ran over 1000 ms on each. Simplify the pattern.",
    "--- end of text ---",
  ]);
  assert.equal(outcome.details.unmatched, 1);
});

test("the matching budget stops the call at a line it names, the first line always decided", async () => {
  // Each line's evaluation takes the time the line names, in milliseconds.
  const clock = testClock();
  const options = evaluating(async (texts, stop) => {
    const positions: number[] = [];
    for (const text of texts) {
      clock.advance(Number(text));
      if (stop()) return { kind: "stopped", positions };
      positions.push(0);
    }
    return { kind: "done", positions };
  });
  const cases = [
    { output: "6000\n1\n", shown: 1, next: 5 },
    { output: "10\n4989\n1\n1\n", shown: 2, next: 8 },
    { output: "10\n4989\n", shown: 2, next: undefined },
  ];
  for (const { output, shown, next } of cases) {
    const outcome = await project(output, { clock, ...options }).full({ query: ".", regex: true });
    assert.equal(outcome.lines[1], `${shown} matching lines from offset 0`, output);
    const end =
      next === undefined
        ? ["--- end of text ---"]
        : [
            "SessionSearch stopped matching after 5000 ms.",
            `--- cut: continue with offset ${next} ---`,
          ];
    assert.deepEqual(outcome.lines.slice(2 + shown), end);
    assert.deepEqual([outcome.details.stopped, outcome.details.next], [next !== undefined, next]);
  }
});

test("a call closes its evaluator once, by either address and when the evaluation fails", async () => {
  for (const address of [TASK, "self:r1"]) {
    for (const message of [undefined, "the search worker exited (code 1)"]) {
      let closed = 0;
      const made = project(
        "aaa\n",
        evaluating(
          async (texts) =>
            message === undefined
              ? { kind: "done", positions: texts.map(() => 0) }
              : { kind: "failed", message },
          () => {
            closed += 1;
          },
        ),
      );
      const outcome = await made.full({ address, query: "a+", regex: true });
      assert.equal(outcome.isError, message !== undefined, outcome.text);
      if (message !== undefined) assert.equal(outcome.text, `SessionSearch failed: ${message}`);
      assert.equal(closed, 1, address);
    }
  }
});
