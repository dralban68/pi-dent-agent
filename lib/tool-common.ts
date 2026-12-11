import { spawn } from "node:child_process";
import type { ToolResult } from "./engine.ts";
import type { HostSession } from "./host.ts";
import type { TaskRegistry } from "./registry.ts";
import type { SettleStatus, TaskRow } from "./task-row.ts";
import { resolveCwdParam } from "./cwd-param.ts";
import { renderCardResult, type CardContext, type CardTheme } from "./tool-card.ts";
import { errorMessage, firstLine } from "./util.ts";

/**
 * Task-tool helpers (specs/bash-tool.md and specs/script-tool.md): tool errors,
 * process-tree termination, UTF-8 prefix bounds, progress entries, Script's
 * progress line splitter, the file-redirection lexical rule, and pre-start
 * rejections.
 */

/** Code points a line's progress entry keeps, and an excerpt line cuts at (specs/bash-tool.md#output-capture). */
export const LINE_CHARACTERS = 500;

/** Whether a top-level trailing redirection sends output to a file (specs/bash-tool.md#result-contract). */
export function isFileRedirected(command: string): boolean {
  const text = command.trimEnd();
  let quote: "'" | '"' | undefined;
  const operators: { start: number; end: number; target: string }[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    // Outside single quotes a backslash escapes the character after it.
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    const redirectStart = i;
    let start = i;
    if (/\d/.test(c) && (text.charAt(i + 1) === ">" || text.charAt(i + 1) === "&")) start += 1;
    if (
      text.charAt(start) === ">" &&
      text.charAt(start + 1) === "&" &&
      /\d/.test(text.charAt(start + 2))
    ) {
      const end = start + 3;
      operators.push({
        start: redirectStart,
        end,
        target: `&${text.charAt(start + 2)}`,
      });
      i = end - 1;
      continue;
    }
    const suffix = text.slice(start);
    const op = ["&>>", ">>", ">|", "&>", ">"].find((candidate) => suffix.startsWith(candidate));
    if (op === undefined) continue;
    let targetStart = start + op.length;
    while (/\s/.test(text.charAt(targetStart))) targetStart += 1;
    let end = targetStart;
    const q = text.charAt(targetStart);
    let target: string;
    if (q === "'" || q === '"') {
      end += 1;
      while (end < text.length && text.charAt(end) !== q) end += 1;
      target = text.slice(targetStart + 1, end);
      if (text.charAt(end) === q) end += 1;
    } else {
      while (end < text.length && !/[\s;&|]/.test(text.charAt(end))) end += 1;
      target = text.slice(targetStart, end);
    }
    if (target !== "") operators.push({ start: redirectStart, end, target });
    i = Math.max(i, end - 1);
  }
  let end = text.length;
  const trailing: typeof operators = [];
  for (let index = operators.length - 1; index >= 0; index -= 1) {
    const redirect = operators[index];
    if (redirect === undefined || text.slice(redirect.end, end).trim() !== "") break;
    trailing.unshift(redirect);
    end = redirect.start;
  }
  return trailing.some(({ target }) => target !== "/dev/null" && !/^&\d+$/.test(target));
}

/** A tool error result: the message as content, no details. */
export function textError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: {}, isError: true };
}

/**
 * Windows forced termination of a process and its descendants (taskkill /T /F).
 * `taskkill` may be missing or fail to start: the failure is reported through
 * `report`, or to stderr when the caller names no channel
 * (specs/bash-tool.md#timeout-delivery), and never escapes as an uncaught exception.
 */
export function killTreeWindows(pid: number, report?: (message: string) => void): void {
  const fail = (error: unknown): void => {
    const message = `process termination failed: ${errorMessage(error)}`;
    if (report === undefined) process.stderr.write(`${message}\n`);
    else report(message);
  };
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", fail);
  } catch (error) {
    fail(error);
  }
}

/**
 * A call's internal-failure reporters (specs/bash-tool.md#output-capture and
 * specs/bash-tool.md#timeout-delivery): each kind reports its first failure as the one warning
 * through the host's warning channel (`warn`, else `notify`, else stderr); a later failure of
 * the same kind is dropped, and the call's work never stops for a report.
 */
interface FailureReporter {
  /** A host callback or excerpt failure of the captured output (specs/bash-tool.md#output-capture). */
  outputEvent(message: string): void;
  /** A failure to start process termination (specs/bash-tool.md#timeout-delivery). */
  termination(message: string): void;
}

export function failureReporter(
  host: { notify(message: string): void; warn?(message: string): void },
  prefix: string,
): FailureReporter {
  return { outputEvent: warnOnce(host, prefix), termination: warnOnce(host, prefix) };
}

/** The first `message` only, as `${prefix}${message}`; a channel that throws still reaches stderr. */
function warnOnce(
  host: { notify(message: string): void; warn?(message: string): void },
  prefix: string,
): (message: string) => void {
  let reported = false;
  return (message: string): void => {
    if (reported) return;
    reported = true;
    const text = `${prefix}${message}`;
    try {
      const warn = host.warn ?? host.notify;
      warn(text);
    } catch (error) {
      process.stderr.write(`${text} (warning failed: ${errorMessage(error)})\n`);
    }
  };
}

/**
 * Signal one process group: `kill` fails as a whole, so `ESRCH` (no member) and
 * `EPERM` (no member signalable) both mean the signal reached no process.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: the boolean says whether the signal reached a process
  } catch {
    return false;
  }
}

/** The longest prefix of `text` of at most `maxBytes` UTF-8 bytes, at a code point boundary. */
export function prefixBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const parts: string[] = [];
  let bytes = 0;
  for (const ch of text) {
    const charBytes = Buffer.byteLength(ch);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    parts.push(ch);
  }
  return parts.join("");
}

/** The first `limit` code points of `text`, never splitting a surrogate pair. */
export function prefixPoints(text: string, limit: number): string {
  const points: string[] = [];
  for (const point of text) {
    if (points.length >= limit) break;
    points.push(point);
  }
  return points.join("");
}

/** The number of Unicode code points in `text`. */
export function pointCount(text: string): number {
  let count = text.length;
  const pairs = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
  while (pairs.exec(text) !== null) count -= 1;
  return count;
}

/** The cut note of a progress entry (specs/bash-tool.md#output-capture). */
function omissionNote(count: number): string {
  return ` … [${count} ${count === 1 ? "character" : "characters"} omitted]`;
}

/**
 * A progress entry (specs/bash-tool.md#output-capture): the first code points of a line's display
 * text, from its `head` (the line's first `LINE_CHARACTERS` code points) and its `count` of code
 * points; a final `\r` the line `endsCR` with is dropped, and a cut line gets its omission note.
 */
export function progressEntry(head: string, count: number, endsCR: boolean): string {
  const displayed = endsCR ? count - 1 : count;
  const kept = endsCR && count <= LINE_CHARACTERS ? head.slice(0, -1) : head;
  return kept + (displayed > LINE_CHARACTERS ? omissionNote(displayed - LINE_CHARACTERS) : "");
}

/**
 * Script's progress lines (specs/script-tool.md#timeout-delivery): a line is the text
 * between two `\n` characters, a final `\n` starting no further line, and the
 * text after the last `\n` is the unterminated last line. Each line becomes its
 * progress entry as it completes, so a chunk costs O(chunk) and the pending
 * line keeps only an entry's worth of text — its first 500 code points, a final
 * `\r` excepted, and its length (specs/bash-tool.md#output-capture).
 */
export class ProgressLines {
  /** The first `LINE_CHARACTERS` code points of the pending line. */
  private head = "";
  /** The code points of the pending line. */
  private count = 0;
  /** The last code unit of the pending line, for the line's final `\r`. */
  private tail = "";

  /** The entries of the lines `chunk` completed, in order. */
  push(chunk: string): string[] {
    const entries: string[] = [];
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf("\n", start);
      if (newline < 0) {
        this.add(chunk.slice(start));
        return entries;
      }
      this.add(chunk.slice(start, newline));
      entries.push(this.entry());
      this.head = "";
      this.count = 0;
      this.tail = "";
      start = newline + 1;
    }
  }

  /** The entry of the unterminated last line; `undefined` when there is none. */
  last(): string | undefined {
    return this.count === 0 ? undefined : this.entry();
  }

  /** Append text to the pending line, keeping only its entry's part. */
  private add(text: string): void {
    if (text === "") return;
    const room = LINE_CHARACTERS - this.count;
    if (room > 0) this.head += prefixPoints(text, room);
    this.count += pointCount(text);
    this.tail = text.slice(-1);
  }

  /** The pending line's entry: its display text, cut, with the omission note. */
  private entry(): string {
    return progressEntry(this.head, this.count, this.tail === "\r");
  }
}

/** The label fallback of specs/bash-tool.md#timeout-delivery: the first line of `text` without leading white space, 80 characters. */
export function labelFallback(text: string): string {
  return firstLine(text.trimStart(), 80);
}

/** A pre-start rejection (specs/bash-tool.md#timeout-delivery): the row is consumed and settles `failed`. */
export function rejectCall(registry: TaskRegistry, row: TaskRow, message: string): ToolResult {
  registry.consume(row);
  registry.settle(row, { status: "failed", result: message });
  return textError(message);
}

/**
 * The invoking session and the working directory of a Bash or Script call (specs/bash-tool.md#validation,
 * specs/script-tool.md#validation): no session, or a cwd parameter that is not an existing directory, is
 * the call's rejection `error`. `sessionCwd` is the session's working directory, `cwd` the call's.
 */
export function resolveInvocation(
  host: HostSession | undefined,
  cwdParam: string | undefined,
  tool: "Bash" | "Script",
): { host: HostSession; sessionCwd: string; cwd: string } | { error: string } {
  if (!host) return { error: `pi-dent: no invoking session for the ${tool} call` };
  const sessionCwd = host.cwd();
  const resolvedCwd = resolveCwdParam(cwdParam, sessionCwd);
  if ("error" in resolvedCwd) return { error: resolvedCwd.error };
  return { host, sessionCwd, cwd: resolvedCwd.cwd ?? sessionCwd };
}

/** Settle a background run whose promise failed, so no rejection escapes. */
function settleBackgroundFailure(
  registry: TaskRegistry,
  row: TaskRow,
  tool: "Bash" | "Script",
  error: unknown,
): void {
  registry.settle(row, { status: "failed", result: `${tool} error: ${errorMessage(error)}` });
}

/** The foreground result of a settled run: its text, its details, and `isError` when the run failed. */
export function settledResult(
  text: string,
  details: Record<string, unknown>,
  isError: boolean,
): ToolResult {
  return { content: [{ type: "text", text }], details, ...(isError ? { isError: true } : {}) };
}

/** Settle a finished run's row with its status, result text and output path. */
export function settleRunRow(
  registry: TaskRegistry,
  row: TaskRow,
  status: SettleStatus,
  result: string,
  resultPath: string,
): void {
  registry.settle(row, { status, result, resultPath });
}

/** The dependencies the Bash and Script tools share: the registry, the host and the call's environment. */
export interface BackgroundToolDeps {
  registry: () => TaskRegistry;
  hostProvider: () => HostSession | undefined;
  cohortFor: (toolCallId: string) => string;
  /**
   * The agent directory of the session that invokes the task (specs/agent-tool.md#child-session); the output file goes under its `output/` (specs/script-tool.md#timeout-delivery).
   */
  agentDir: (host: HostSession) => string;
  /** Extra environment variables for the run, merged over the base environment (never mutating it). */
  extraEnv?: () => Record<string, string> | undefined;
}

/**
 * Settle a background run with `settle` once `promise` resolves; a failure settles the row as failed,
 * so no rejection escapes.
 */
export function settleInBackground<T>(
  promise: Promise<T>,
  registry: TaskRegistry,
  row: TaskRow,
  tool: "Bash" | "Script",
  settle: (outcome: T) => void,
): void {
  void promise.then(settle).catch((error: unknown) => {
    // No unhandled rejection from a background run.
    settleBackgroundFailure(registry, row, tool, error);
  });
}

/** The result card of a `Bash` or `Script` call (tool-card.md). */
export function renderToolCardResult(
  result: { content: readonly { type: string; text?: string }[] },
  _options: unknown,
  theme: CardTheme,
  context: CardContext,
) {
  return renderCardResult(result, theme, context);
}
