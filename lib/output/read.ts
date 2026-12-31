/**
 * Reads the output file of one task (specs/search-tool.md#full-output): a checked, read-only open,
 * the decoded text in bounded steps, and its lines with the start of each. It knows nothing of
 * the tool that asks.
 */

import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { outputPathsFor } from "../output-file.ts";
import { errorCode, errorMessage } from "../util.ts";

const CHUNK_BYTES = 262144;

// Why: without O_NONBLOCK the open of a FIFO put in the file's place waits for a writer.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface OutputFile {
  handle: FileHandle;
  size: number;
}

/** Why no output file was opened (specs/search-tool.md#full-output). */
export type NotOpened =
  | { kind: "missing" }
  | { kind: "refused"; path: string; expected: "directory" | "regular file" }
  | { kind: "failed"; message: string };

function notOpened(error: unknown): NotOpened {
  if (errorCode(error) === "ENOENT") return { kind: "missing" };
  return { kind: "failed", message: errorMessage(error) };
}

async function checkPath(
  agentDir: string,
  outputPath: string,
): Promise<{ kind: "checked"; stat: BigIntStats } | NotOpened> {
  try {
    for (const path of [agentDir, dirname(outputPath)]) {
      const stat = await lstat(path);
      if (!stat.isDirectory()) return { kind: "refused", path, expected: "directory" };
    }
    const stat = await lstat(outputPath, { bigint: true });
    if (!stat.isFile()) return { kind: "refused", path: outputPath, expected: "regular file" };
    return { kind: "checked", stat };
  } catch (error) {
    return notOpened(error);
  }
}

/** The open file, when it is the regular file the path named before the open and still names (specs/search-tool.md#full-output). */
async function checkHandle(
  handle: FileHandle,
  before: BigIntStats,
  agentDir: string,
  outputPath: string,
): Promise<{ kind: "open"; file: OutputFile } | NotOpened> {
  const held = await handle.stat({ bigint: true });
  if (!held.isFile()) return { kind: "refused", path: outputPath, expected: "regular file" };
  const named = await checkPath(agentDir, outputPath);
  if (named.kind !== "checked") return named;
  for (const stat of [before, named.stat]) {
    if (stat.dev !== held.dev || stat.ino !== held.ino) {
      return { kind: "failed", message: "the file was replaced while it was opened" };
    }
  }
  return { kind: "open", file: { handle, size: Number(held.size) } };
}

/** Open the output file of `taskId` in `agentDir` for reading (specs/search-tool.md#full-output). */
export async function openOutput(
  agentDir: string,
  taskId: string,
): Promise<{ kind: "open"; file: OutputFile } | NotOpened> {
  const { outputPath } = outputPathsFor(agentDir, taskId);
  const checked = await checkPath(agentDir, outputPath);
  if (checked.kind !== "checked") return checked;
  let handle: FileHandle;
  try {
    handle = await open(outputPath, OPEN_FLAGS);
  } catch (error) {
    return notOpened(error);
  }
  let opened: { kind: "open"; file: OutputFile } | NotOpened;
  try {
    opened = await checkHandle(handle, checked.stat, agentDir, outputPath);
  } catch (error) {
    opened = notOpened(error);
  }
  if (opened.kind !== "open") await handle.close();
  return opened;
}

/** The text of the file up to its size, in bounded pieces (specs/search-tool.md#full-output). */
export async function* outputText(file: OutputFile): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, file.size));
  let at = 0;
  while (at < file.size) {
    const want = Math.min(buffer.length, file.size - at);
    const { bytesRead } = await file.handle.read(buffer, 0, want, at);
    if (bytesRead === 0) throw new Error("the file became shorter while it was read");
    at += bytesRead;
    yield decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
  }
  yield decoder.decode();
}

/** One line of an output (specs/search-tool.md#full-output). */
export interface OutputLine {
  number: number;
  start: number;
  length: number;
  head: string;
}

export class LineScanner {
  length = 0;
  lines = 0;
  private start = 0;
  private head = "";
  private readonly from: number;
  private readonly headLimit: number;

  constructor(from: number, headLimit: number) {
    this.from = from;
    this.headLimit = headLimit;
  }

  push(text: string, collect: boolean): OutputLine[] {
    const base = this.length;
    const ended: OutputLine[] = [];
    let at = 0;
    for (;;) {
      const newline = text.indexOf("\n", at);
      if (newline < 0) break;
      this.lines += 1;
      if (collect && base + newline >= this.from) {
        this.grow(text, at, newline);
        ended.push(this.line(base + newline));
      }
      this.start = base + newline + 1;
      this.head = "";
      at = newline + 1;
    }
    if (collect) this.grow(text, at, text.length);
    this.length += text.length;
    return ended;
  }

  end(collect: boolean): OutputLine[] {
    if (this.length === this.start) return [];
    this.lines += 1;
    return collect && this.length > this.from ? [this.line(this.length)] : [];
  }

  private grow(text: string, from: number, to: number): void {
    const room = this.headLimit - this.head.length;
    if (room > 0) this.head += text.slice(from, Math.min(to, from + room));
  }

  private line(end: number): OutputLine {
    return { number: this.lines, start: this.start, length: end - this.start, head: this.head };
  }
}
