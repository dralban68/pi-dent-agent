import { parseDateTime } from "../../schedule-time.ts";

/**
 * Session-file parsing and its incremental reader (specs/task-browser.md#session-events): the
 * session events of one entry line and of a whole file, and the reader that parses only the
 * appended lines. Shared by the details page and the task detail feed
 * (specs/task.md#task-detail-feed).
 */

export interface SessionEvent {
  /** `<entry position>:<block index>`. */
  key: string;
  /** The entry's ISO timestamp. */
  time: string;
  kind: string;
  summary: string;
  content: string;
  isError: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

function json(value: unknown, indent?: number): string {
  return (indent === undefined ? JSON.stringify(value) : JSON.stringify(value, null, indent)) ?? "";
}

/** The text of a message (specs/task-browser.md#session-events): string content, else text blocks and `[<type>]` lines. */
function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (isObject(block) && block.type === "text" && typeof block.text === "string")
        return block.text;
      return `[${isObject(block) ? str(block.type) : ""}]`;
    })
    .join("\n");
}

function assistantEvents(
  entryIndex: number,
  message: Record<string, unknown>,
  time: string,
): SessionEvent[] {
  // A string `message.content` is one `text` block (specs/task-browser.md#session-events).
  const content =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block, blockIndex): SessionEvent[] => {
    const key = `${entryIndex}:${blockIndex}`;
    const type = isObject(block) ? str(block.type) : "";
    const event = (kind: string, summary: string, text: string): SessionEvent => ({
      key,
      time,
      kind,
      summary,
      content: text,
      isError: false,
    });
    // A blank `text` or `thinking` block yields no session event (specs/task-browser.md#session-events).
    if (isObject(block) && (type === "text" || type === "thinking")) {
      const text = str(type === "text" ? block.text : block.thinking);
      if (text.trim() === "") return [];
      return [event(type === "text" ? "assistant" : "thinking", firstLine(text), text)];
    }
    if (isObject(block) && type === "toolCall") {
      const args = block.arguments;
      return [event(`call ${str(block.name)}`, json(args), json(args, 2))];
    }
    return [event(type, "", json(block, 2))];
  });
}

/** The session events of one entry line at `entryIndex` (specs/task-browser.md#session-events). */
function entryEvents(line: string, entryIndex: number): SessionEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
    // ast-grep-ignore: no-catch-return-silently -- specs/task-browser.md#session-events: a line that is no session entry yields no session event, and no failure is reported
  } catch {
    return [];
  }
  if (!isObject(parsed)) return [];
  const type = parsed.type;
  const time = parsed.timestamp;
  if (typeof type !== "string" || type === "session") return [];
  // A `timestamp` that is not a date-time yields no session event (specs/task-browser.md#session-events,
  // specs/schedule-tool.md#time-values).
  if (typeof time !== "string" || parseDateTime(time) === undefined) return [];
  const key = `${entryIndex}:0`;
  if (type !== "message") {
    return [{ key, time, kind: type, summary: "", content: json(parsed, 2), isError: false }];
  }
  const message = isObject(parsed.message) ? parsed.message : {};
  // A `message` without a string `role` has `<kind>` `message` (specs/task-browser.md#session-events).
  const role = typeof message.role === "string" ? message.role : undefined;
  if (role === "assistant") return assistantEvents(entryIndex, message, time);
  const content = messageText(message);
  const kind =
    role === undefined
      ? "message"
      : role === "toolResult"
        ? `result ${str(message.toolName)}`
        : role;
  return [
    {
      key,
      time,
      kind,
      summary: firstLine(content),
      content,
      isError: role === "toolResult" && message.isError === true,
    },
  ];
}

/** Session events of a session file (specs/task-browser.md#session-events), derived from its lines in file order. */
export function deriveSessionEvents(text: string): SessionEvent[] {
  const events: SessionEvent[] = [];
  text.split(/\r?\n/).forEach((line, entryIndex) => {
    events.push(...entryEvents(line, entryIndex));
  });
  return events;
}

export interface SessionStep {
  /** The events read so far no longer hold: the file shrank, or it cannot be read. */
  restarted: boolean;
  /** The events this read appended, in file order. */
  added: SessionEvent[];
}

/**
 * Incremental session-file reader (specs/task-browser.md#session-events): parses only the appended complete lines of
 * the file. Shared by the details page and the task detail feed (specs/task.md#task-detail-feed).
 */
export class SessionEventReader {
  /** Consumed length, partial line, and entry index of the file read so far. */
  private offset = 0;
  private partial = "";
  private entry = 0;

  /** Forget the file: the next read parses it from the start. */
  reset(): void {
    this.offset = 0;
    this.partial = "";
    this.entry = 0;
  }

  /**
   * One read of the file's `text`, `undefined` when it cannot be read. A shorter file is
   * re-read from the start. `final` also parses a trailing line without a newline.
   */
  next(text: string | undefined, final: boolean): SessionStep {
    if (text === undefined) {
      this.reset();
      return { restarted: true, added: [] };
    }
    // A trailing U+FFFD may be a half-written multi-byte character that completes on the
    // next read; consuming it now shifts every later index and garbles the appended text.
    // Hold it back: re-read it whole once the file grows, or at settlement (specs/task-browser.md#session-events).
    let usable = text;
    if (!final && text.endsWith("\uFFFD")) usable = text.slice(0, -1);
    let restarted = false;
    if (usable.length < this.offset) {
      this.reset();
      restarted = true;
    }
    const appended = this.partial + usable.slice(this.offset);
    this.offset = usable.length;
    if (appended === "") return { restarted, added: [] };
    const end = appended.lastIndexOf("\n");
    let complete: string;
    if (end < 0) {
      if (!final) {
        this.partial = appended;
        return { restarted, added: [] };
      }
      complete = appended;
      this.partial = "";
    } else {
      const rest = appended.slice(end + 1);
      if (final && rest !== "") {
        complete = appended;
        this.partial = "";
      } else {
        complete = appended.slice(0, end);
        this.partial = rest;
      }
    }
    return { restarted, added: this.parseLines(complete.split("\n")) };
  }

  private parseLines(lines: string[]): SessionEvent[] {
    const added: SessionEvent[] = [];
    lines.forEach((line, index) => {
      added.push(...entryEvents(line.replace(/\r$/, ""), this.entry + index));
    });
    this.entry += lines.length;
    return added;
  }
}
