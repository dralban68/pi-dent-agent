/**
 * `SessionSearch` `get` with `fullOutput` (specs/search-tool.md#full-output): one page of a task's
 * output file, or its lines that match a query. `lib/output/read.ts` opens and reads the file.
 */

import type { ToolResult } from "../engine.ts";
import {
  LineScanner,
  openOutput,
  outputText,
  type NotOpened,
  type OutputFile,
  type OutputLine,
} from "../output/read.ts";
import {
  abortedResult,
  evaluateTexts,
  isAborted,
  queryOf,
  snippetOf,
  textError,
  type Call,
} from "../search-eval.ts";
import { MATCH_TEXT_CHARACTERS } from "../session-transcript.ts";
import { errorMessage } from "../util.ts";

/** The default `limit` of a `get`, in characters, and with a query in lines (specs/search-tool.md#parameter-schema). */
export const GET_LIMIT = 10000;
const MATCHES_LIMIT = 20;

/** The time budget of the matching, from its first evaluation (specs/search-tool.md#full-output). */
const MATCHING_MS = 5000;

const BATCH_LINES = 1024;

export interface OutputTarget {
  address: string;
  taskId: string;
  agentDirectory: string;
}

/** Parts 3 to 5 of a `get` result, for `page`, the text from `offset` on (specs/search-tool.md#get). */
export function pageLines(page: string, offset: number, length: number): string[] {
  const end = offset + page.length;
  const lines = [`--- text ${offset}..${end} of ${length} ---`];
  if (page !== "") lines.push(page);
  lines.push(end === length ? "--- end of text ---" : cutLine(end));
  return lines;
}

function cutLine(next: number): string {
  return `--- cut: continue with offset ${next} ---`;
}

function openingError(taskId: string, reason: NotOpened): string {
  if (reason.kind === "missing") {
    return `task ${taskId} has no output file: none was written, or it was removed`;
  }
  if (reason.kind === "refused") {
    return `the output file of task ${taskId} was refused: ${reason.path} is not a ${reason.expected}`;
  }
  return `cannot read the output file of task ${taskId}: ${reason.message}`;
}

/** One shown line of a `get` with `fullOutput` and `query` (specs/search-tool.md#full-output). */
interface Match {
  line: number;
  offset: number;
  length: number;
  at: number;
  snippet: string;
}

/** The matching of one call, fed the output's lines in order (specs/search-tool.md#full-output). */
class LineSearch {
  readonly matches: Match[] = [];
  unmatched = 0;
  partlySearched = 0;
  firstPartly = 0;
  stopped = false;
  next: number | undefined;
  private deadline: number | undefined;
  private readonly call: Call;
  private readonly limit: number;
  private readonly literal: RegExp | undefined;

  constructor(call: Call) {
    this.call = call;
    this.limit = call.settings.limit ?? MATCHES_LIMIT;
    const query = queryOf(call);
    call.query = query;
    if (query !== undefined && !query.regex) this.literal = new RegExp(query.pattern, query.flags);
  }

  async decide(lines: readonly OutputLine[]): Promise<string | undefined> {
    let at = 0;
    while (this.next === undefined) {
      const line = lines[at];
      if (line === undefined || isAborted(this.call)) return;
      const batch = await this.evaluate(lines, at, line);
      if (typeof batch === "string") return batch;
      at += batch;
    }
    return;
  }

  private async evaluate(
    lines: readonly OutputLine[],
    at: number,
    line: OutputLine,
  ): Promise<number | string> {
    const call = this.call;
    // The first line of a call is decided whatever the budget (specs/search-tool.md#full-output).
    const first = this.deadline === undefined;
    const deadline = (this.deadline ??= call.now() + MATCHING_MS);
    const late = (): boolean => !first && call.now() >= deadline;
    if (late()) {
      this.stopAt(line);
      return 0;
    }
    const size = first || this.literal !== undefined ? 1 : BATCH_LINES;
    const batch = lines.slice(at, at + size);
    const heads = batch.map((one) => one.head);
    const outcome = await evaluateTexts(call, heads, this.literal, () => isAborted(call) || late());
    if (outcome.kind === "failed") return outcome.message;
    for (const [index, one] of batch.entries()) {
      if (index >= outcome.positions.length) {
        if (!isAborted(call)) this.stopAt(one);
        break;
      }
      this.take(one, outcome.positions[index]);
      if (this.next !== undefined) break;
    }
    await call.pace();
    return batch.length;
  }

  private stopAt(line: OutputLine): void {
    this.stopped = true;
    this.next = line.start;
  }

  private take(line: OutputLine, at: number | undefined): void {
    if (at !== undefined && at >= 0) {
      if (this.matches.length === this.limit) {
        this.next = line.start;
        return;
      }
      const { number, start: offset, length } = line;
      this.matches.push({ line: number, offset, length, at, snippet: snippetOf(line.head, at) });
      return;
    }
    if (at === undefined) this.unmatched += 1;
    if (line.length === line.head.length) return;
    if (this.partlySearched === 0) this.firstPartly = line.start;
    this.partlySearched += 1;
  }

  /** The result lines after the header (specs/search-tool.md#full-output). */
  lines(): string[] {
    const from = `from offset ${this.call.settings.offset}`;
    const shown = this.matches.length;
    const lines = [shown === 0 ? `(no matching lines ${from})` : `${shown} matching lines ${from}`];
    for (const { line, offset, length, at, snippet } of this.matches) {
      lines.push(`line ${line} · offset ${offset} · ${length} chars @${at} · ${snippet}`);
    }
    if (this.unmatched > 0) {
      lines.push(
        `${this.unmatched} lines were not matched: the pattern ran over 1000 ms on each. Simplify the pattern.`,
      );
    }
    if (this.partlySearched > 0) {
      lines.push(
        `${this.partlySearched} lines were searched only in their first ${MATCH_TEXT_CHARACTERS} characters, the first at offset ${this.firstPartly}. Read the rest without query.`,
      );
    }
    if (this.stopped) lines.push(`SessionSearch stopped matching after ${MATCHING_MS} ms.`);
    lines.push(this.next === undefined ? "--- end of text ---" : cutLine(this.next));
    return lines;
  }

  details(): Record<string, unknown> {
    const { matches, unmatched, partlySearched, stopped, next } = this;
    const details: Record<string, unknown> = { matches, unmatched, partlySearched, stopped };
    if (next !== undefined) details.next = next;
    return details;
  }
}

/** The result of a call on its open output file (specs/search-tool.md#full-output). */
async function outputResult(
  call: Call,
  target: OutputTarget,
  file: OutputFile,
): Promise<ToolResult> {
  const { offset, query, limit } = call.settings;
  const search = query === undefined ? undefined : new LineSearch(call);
  const scanner = new LineScanner(offset, search === undefined ? 0 : MATCH_TEXT_CHARACTERS);
  const pageEnd = offset + (limit ?? GET_LIMIT);
  let page = "";
  const collecting = (): boolean => search !== undefined && search.next === undefined;
  for await (const text of outputText(file)) {
    const base = scanner.length;
    if (search === undefined && base < pageEnd) {
      page += text.slice(Math.max(0, offset - base), pageEnd - base);
    }
    const ended = scanner.push(text, collecting());
    const failure = await search?.decide(ended);
    if (failure !== undefined) return textError(`SessionSearch failed: ${failure}`);
    await call.pace();
    if (isAborted(call)) return abortedResult();
  }
  const last = scanner.end(collecting());
  const failure = await search?.decide(last);
  if (failure !== undefined) return textError(`SessionSearch failed: ${failure}`);
  if (isAborted(call)) return abortedResult();
  const { length, lines } = scanner;
  if (offset > length) {
    return textError(`offset ${offset} is past the end of the text (${length} characters)`);
  }
  const header = `${target.address} · full output of task ${target.taskId} · ${lines} lines · ${file.size} bytes`;
  const body = search === undefined ? pageLines(page, offset, length) : search.lines();
  const { address, taskId } = target;
  const details = {
    action: "get",
    fullOutput: true,
    address,
    taskId,
    lines,
    bytes: file.size,
    length,
    offset,
    ...(search === undefined ? { end: offset + page.length } : search.details()),
  };
  return { content: [{ type: "text", text: [header, ...body].join("\n") }], details };
}

/** One `get` call with `fullOutput` (specs/search-tool.md#full-output). */
export async function fullOutput(call: Call, target: OutputTarget): Promise<ToolResult> {
  if (isAborted(call)) return abortedResult();
  const opened = await openOutput(target.agentDirectory, target.taskId);
  if (opened.kind !== "open") {
    if (isAborted(call)) return abortedResult();
    return textError(openingError(target.taskId, opened));
  }
  try {
    if (isAborted(call)) return abortedResult();
    return await outputResult(call, target, opened.file);
  } catch (error) {
    if (isAborted(call)) return abortedResult();
    return textError(openingError(target.taskId, { kind: "failed", message: errorMessage(error) }));
  } finally {
    await opened.file.handle.close();
  }
}
