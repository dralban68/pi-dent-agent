/**
 * Session transcript per specs/session-transcript.md: specs/session-transcript.md#reading,
 * specs/session-transcript.md#transcript-items, specs/session-transcript.md#current-lineage,
 * specs/session-transcript.md#session-tree, specs/session-transcript.md#item-address, and
 * specs/session-transcript.md#transcript-order.
 */

import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseDateTime } from "./schedule-time.ts";
import { isPlainObject } from "./util.ts";

/** specs/session-transcript.md#reading */
const LINE_BYTE_LIMIT = 16777216;

/** specs/session-transcript.md#transcript-items */
export const MATCH_TEXT_CHARACTERS = 100000;

const HEADER_CHUNK_BYTES = 65536;

const READ_CHUNK_BYTES = 1048576;

/**
 * Why: `ignoreBOM` keeps a byte-order mark in the decoded text, so a line that
 * starts with one is not JSON and is skipped (specs/session-transcript.md#reading).
 */
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** specs/session-transcript.md#item-address */
const SAFE = "[A-Za-z0-9._-]";

/** specs/agent-tool.md#child-session */
const SAFE_NAME = new RegExp(`^${SAFE}+$`);

/** specs/session-transcript.md#item-address: `self` is a `stem-path`, so the two productions merge. */
const SESSION_KEY = new RegExp(`^(?:${SAFE}+(?:/${SAFE}+)*|~${SAFE}{1,13}(?:/${SAFE}+)*)$`);

/** `entry-id`: the usable entry ID of specs/session-transcript.md#reading. */
const ENTRY_ID = /^[A-Za-z0-9_-]+$/;

/** `part` (specs/session-transcript.md#item-address). */
const PART = /^(?:0|[1-9][0-9]*|error)$/;

// specs/session-transcript.md#reading

/** specs/session-transcript.md#reading */
export interface SessionHeader {
  sessionId: string;
  /** specs/session-transcript.md#transcript-items: milliseconds since the Unix epoch. */
  time: number;
  bytes: number;
}

/** specs/session-transcript.md#transcript-items */
export interface TranscriptEntryRef {
  /** specs/session-transcript.md#reading */
  line: number;
  /** specs/session-transcript.md#reading */
  entryId: string;
  /** specs/session-transcript.md#transcript-items: milliseconds since the Unix epoch. */
  time: number;
  /** specs/session-transcript.md#reading */
  value: Record<string, unknown>;
}

/** specs/session-transcript.md#current-lineage */
export interface LineageEntry {
  /** specs/session-transcript.md#reading */
  line: number;
  /** specs/session-transcript.md#reading */
  entryId: string;
  /** specs/session-transcript.md#reading */
  parentId: string | null;
}

/** specs/session-transcript.md#reading, specs/session-transcript.md#transcript-items, specs/session-transcript.md#current-lineage */
export interface SessionEntry extends TranscriptEntryRef, LineageEntry {
  /** specs/session-transcript.md#reading */
  type: string;
  offset: number;
  bytes: number;
}

/** specs/session-transcript.md#reading */
export interface SessionRead {
  /** specs/session-transcript.md#reading */
  header: SessionHeader | undefined;
  /** specs/session-transcript.md#reading, specs/session-transcript.md#transcript-items, specs/session-transcript.md#current-lineage */
  entries: SessionEntry[];
  consumed: number;
  lines: number;
  tailOffset: number;
  /** specs/session-transcript.md#transcript-items */
  lastTime: number | undefined;
}

/** specs/session-transcript.md#reading, specs/session-transcript.md#transcript-items */
export interface SessionReadOptions {
  from?: number | undefined;
  line?: number | undefined;
  /** specs/session-transcript.md#transcript-items */
  previousTime?: number | undefined;
  /** specs/session-transcript.md#reading */
  seenIds?: Iterable<string> | undefined;
  /** specs/session-transcript.md#reading: default to the end of the file. */
  to?: number | undefined;
  /** specs/session-index.md#catch-up: default no bound. */
  maxBytes?: number | undefined;
  onEntry?: ((value: Record<string, unknown>) => void) | undefined;
}

/** specs/session-transcript.md#reading */
export interface SessionHeaderValue extends Record<string, unknown> {
  type: "session";
  id: string;
}

/** specs/session-transcript.md#reading */
export function parseSessionLine(line: Uint8Array | string): Record<string, unknown> | undefined {
  const bytes = typeof line === "string" ? Buffer.byteLength(line, "utf8") : line.length;
  if (bytes === 0 || bytes > LINE_BYTE_LIMIT) return;
  const text = typeof line === "string" ? line : UTF8.decode(line);
  let value: unknown;
  try {
    value = JSON.parse(text);
    // ast-grep-ignore: no-catch-return-silently -- specs/session-transcript.md#reading
  } catch {
    return;
  }
  return isPlainObject(value) ? value : undefined;
}

/** specs/session-transcript.md#reading */
export function isUsableEntryId(id: string): boolean {
  return ENTRY_ID.test(id);
}

/** specs/session-transcript.md#reading */
export function isSessionHeader(value: Record<string, unknown>): value is SessionHeaderValue {
  return value.type === "session" && typeof value.id === "string";
}

/** specs/session-transcript.md#reading: `bytes[0]` lies at file offset `options.from`. */
export function readSessionBytes(bytes: Uint8Array, options: SessionReadOptions = {}): SessionRead {
  const from = options.from ?? 0;
  const seen = new Set<string>(options.seenIds ?? []);
  const entries: SessionEntry[] = [];
  let header: SessionHeader | undefined;
  let previousInstant = options.previousTime;
  let lastTime: number | undefined;
  let consumed = from;
  let tailOffset = from;
  let lines = 0;
  let line = options.line ?? 1;
  let cursor = 0;
  while (cursor < bytes.length) {
    const lf = bytes.indexOf(0x0a, cursor);
    if (lf < 0) break;
    const lineBytes = bytes.subarray(cursor, lf);
    const offset = from + cursor;
    cursor = lf + 1;
    lines += 1;
    consumed = from + cursor;
    tailOffset = offset;
    const value = parseSessionLine(lineBytes);
    if (value !== undefined) {
      const instant = instantOf(value);
      const time = instant ?? previousInstant ?? 0;
      if (instant !== undefined) previousInstant = instant;
      lastTime = time;
      if (offset === 0 && isSessionHeader(value)) {
        header = { sessionId: value.id, time, bytes: lineBytes.length };
        seen.add(value.id);
      } else {
        options.onEntry?.(value);
        const id = value.id;
        if (typeof id === "string" && ENTRY_ID.test(id) && !seen.has(id)) {
          seen.add(id);
          entries.push({
            line,
            entryId: id,
            time,
            value,
            type: typeof value.type === "string" ? value.type : "",
            parentId: typeof value.parentId === "string" ? value.parentId : null,
            offset,
            bytes: lineBytes.length,
          });
        }
      }
    }
    line += 1;
  }
  return { header, entries, consumed, lines, tailOffset, lastTime };
}

/** specs/session-transcript.md#reading */
export function readSessionText(text: string, options: SessionReadOptions = {}): SessionRead {
  return readSessionBytes(Buffer.from(text, "utf8"), options);
}

/** specs/session-transcript.md#reading: `options.from` is a file byte offset, so `consumed`, entry offsets and line numbers are absolute file positions. */
export function readSessionFile(
  path: string,
  options: SessionReadOptions = {},
): SessionRead | undefined {
  const from = options.from ?? 0;
  let fd: number;
  try {
    fd = openSync(path, "r");
    // ast-grep-ignore: no-catch-return-silently -- probe: undefined means unreadable
  } catch {
    return;
  }
  let window: Buffer;
  try {
    window = readWindow(fd, from, options.to, options.maxBytes);
    // ast-grep-ignore: no-catch-return-silently -- probe: undefined means unreadable
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
  const consumed = consumedBytes(window, options.maxBytes);
  return readSessionBytes(window.subarray(0, consumed), { ...options, from });
}

/** specs/session-index.md#catch-up, specs/session-transcript.md#reading */
export function readSessionLineAt(
  path: string,
  offset: number,
  bytes: number,
): Record<string, unknown> | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
    // ast-grep-ignore: no-catch-return-silently -- probe: undefined means unreadable
  } catch {
    return;
  }
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, offset);
    if (read !== bytes) return;
    return parseSessionLine(buffer.subarray(0, read));
    // ast-grep-ignore: no-catch-return-silently -- probe: undefined means unreadable
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
}

/** specs/session-transcript.md#reading: shorter when the file ends first; callers report undefined as unreadable (specs/search-tool.md#coverage) or as bytes they cannot digest (specs/session-index.md#schema). */
export function readAt(fd: number, offset: number, length: number): Buffer | undefined {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    let read: number;
    try {
      read = readSync(fd, buffer, filled, length - filled, offset + filled);
      // ast-grep-ignore: no-catch-return-silently -- the caller reports undefined as unreadable
    } catch {
      return;
    }
    if (read === 0) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

function readWindow(
  fd: number,
  from: number,
  to: number | undefined,
  maxBytes: number | undefined,
): Buffer {
  const parts: Buffer[] = [];
  let position = from;
  let scanned = 0;
  for (;;) {
    let want = READ_CHUNK_BYTES;
    if (to !== undefined) {
      const remaining = to - position;
      if (remaining <= 0) break;
      if (remaining < want) want = remaining;
    }
    const chunk = Buffer.alloc(want);
    const read = readSync(fd, chunk, 0, want, position);
    if (read <= 0) break;
    const slice = chunk.subarray(0, read);
    parts.push(slice);
    const base = scanned;
    position += read;
    scanned += read;
    if (maxBytes !== undefined) {
      const lf = slice.indexOf(0x0a);
      if (lf >= 0 && base + lf >= maxBytes) break;
    }
  }
  return Buffer.concat(parts);
}

/** specs/session-transcript.md#reading, the local region of specs/session-index.md#catch-up */
export function consumedBytes(bytes: Uint8Array, maxBytes: number | undefined): number {
  let cut = 0;
  let index = 0;
  for (;;) {
    const lf = bytes.indexOf(0x0a, index);
    if (lf < 0) break;
    const end = lf + 1;
    if (maxBytes !== undefined && end > maxBytes) {
      if (cut === 0) cut = end;
      break;
    }
    cut = end;
    index = end;
  }
  return cut;
}

/** specs/session-transcript.md#reading */
export function readSessionHeaderFile(path: string): SessionHeader | undefined {
  const first = firstLineBytes(path);
  if (first === undefined) return;
  const value = parseSessionLine(first);
  if (value === undefined || !isSessionHeader(value)) return;
  return { sessionId: value.id, time: instantOf(value) ?? 0, bytes: first.length };
}

/** specs/session-transcript.md#transcript-items */
function instantOf(value: Record<string, unknown>): number | undefined {
  const timestamp = value.timestamp;
  return typeof timestamp === "string" ? parseDateTime(timestamp) : undefined;
}

/** specs/session-transcript.md#reading */
function firstLineBytes(path: string): Uint8Array | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
    // ast-grep-ignore: no-catch-return-silently -- specs/session-transcript.md#reading
  } catch {
    return;
  }
  try {
    const chunk = Buffer.alloc(HEADER_CHUNK_BYTES);
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, chunk, 0, chunk.length, null);
        // ast-grep-ignore: no-catch-return-silently -- specs/session-transcript.md#reading
      } catch {
        return;
      }
      if (read === 0) return;
      const slice = chunk.subarray(0, read);
      const lf = slice.indexOf(0x0a);
      if (lf >= 0) {
        parts.push(Buffer.from(slice.subarray(0, lf)));
        return Buffer.concat(parts);
      }
      parts.push(Buffer.from(slice));
      total += read;
      if (total > LINE_BYTE_LIMIT) return;
    }
  } finally {
    closeSync(fd);
  }
}

// specs/session-transcript.md#transcript-items

/** specs/session-transcript.md#transcript-items */
export type ItemKind =
  | "user"
  | "system"
  | "assistant"
  | "thinking"
  | "tool_call"
  | "tool_result"
  | "injected"
  | "summary"
  | "error";

/** specs/session-transcript.md#transcript-items */
export interface TranscriptItem {
  kind: ItemKind;
  /** specs/session-transcript.md#transcript-items */
  part: string | undefined;
  text: string;
  /** specs/session-transcript.md#transcript-items */
  label: string | undefined;
  /** specs/session-transcript.md#transcript-items */
  toolCallId: string | undefined;
  /** specs/session-transcript.md#transcript-items */
  isError: boolean;
  /** specs/session-transcript.md#transcript-items */
  taskId?: string | undefined;
  /** specs/session-transcript.md#reading */
  line: number;
  /** specs/session-transcript.md#reading */
  entryId: string;
  /** specs/session-transcript.md#transcript-items: milliseconds since the Unix epoch. */
  time: number;
  length: number;
  matchText: string;
}

interface ItemFields {
  kind: ItemKind;
  part: string | undefined;
  text: string;
  label: string | undefined;
  toolCallId: string | undefined;
  isError: boolean;
  taskId?: string | undefined;
}

/** specs/session-transcript.md#transcript-items */
export function entryItems(entry: TranscriptEntryRef): TranscriptItem[] {
  const value = entry.value;
  const type = value.type;
  if (type === "message") return messageItems(entry, value.message);
  if (type === "custom_message") {
    return listOf(
      buildItem(entry, {
        kind: "injected",
        part: undefined,
        text: contentText(value.content),
        label: labelOf(value.customType),
        toolCallId: undefined,
        isError: false,
      }),
    );
  }
  if (type === "compaction") {
    return listOf(
      buildItem(entry, textFields("summary", undefined, stringOf(value.summary) ?? "")),
    );
  }
  return [];
}

/** specs/session-transcript.md#transcript-order */
export function sessionItems(entries: readonly SessionEntry[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const entry of entries) {
    for (const item of entryItems(entry)) items.push(item);
  }
  return items;
}

/** specs/session-transcript.md#transcript-items */
export function pairedItem(
  item: TranscriptItem,
  items: readonly TranscriptItem[],
): TranscriptItem | undefined {
  const id = item.toolCallId;
  if (id === undefined) return;
  if (item.kind !== "tool_call" && item.kind !== "tool_result") return;
  const otherKind: ItemKind = item.kind === "tool_call" ? "tool_result" : "tool_call";
  const own = items
    .filter((other) => other.kind === item.kind && other.toolCallId === id)
    .toSorted(compareFileOrder);
  const first = own[0];
  if (first === undefined || compareFileOrder(first, item) !== 0) return;
  const opposite = items
    .filter((other) => other.kind === otherKind && other.toolCallId === id)
    .toSorted(compareFileOrder);
  return opposite[0];
}

/** specs/session-transcript.md#transcript-items */
export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  const elements = arrayOf(value);
  if (elements === undefined) return "";
  const texts: string[] = [];
  for (const element of elements) {
    if (!isPlainObject(element)) continue;
    const type = element.type;
    if (type === "text") {
      const text = stringOf(element.text);
      if (text !== undefined) texts.push(text);
      continue;
    }
    if (type === "image") {
      const mimeType = stringOf(element.mimeType);
      texts.push(mimeType === undefined ? "[image]" : `[image ${mimeType}]`);
    }
  }
  return texts.join("\n");
}

/** specs/session-transcript.md#transcript-items */
export function argumentText(value: unknown): string {
  if (value === undefined) return "";
  if (isPlainObject(value)) {
    const blocks: string[] = [];
    for (const key of Object.keys(value)) blocks.push(`${key}: ${argumentValueText(value[key])}`);
    return blocks.join("\n");
  }
  return JSON.stringify(value) ?? "";
}

function argumentValueText(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? "";
}

/** specs/session-transcript.md#transcript-items */
function systemPromptText(message: Record<string, unknown>): string {
  const parts: string[] = [];
  const content = contentText(message.content);
  if (content.length > 0) parts.push(content);
  const sections = message.sections;
  if (isPlainObject(sections)) {
    for (const value of Object.values(sections)) {
      if (typeof value === "string" && value.length > 0) parts.push(value);
    }
  }
  return parts.join("\n\n");
}

function messageItems(entry: TranscriptEntryRef, message: unknown): TranscriptItem[] {
  if (!isPlainObject(message)) return [];
  const role = message.role;
  if (role === "user") {
    return listOf(buildItem(entry, textFields("user", undefined, contentText(message.content))));
  }
  if (role === "system") {
    return listOf(buildItem(entry, textFields("system", undefined, systemPromptText(message))));
  }
  if (role === "toolResult") {
    return listOf(
      buildItem(entry, {
        kind: "tool_result",
        part: undefined,
        text: contentText(message.content),
        label: labelOf(message.toolName),
        toolCallId: stringOf(message.toolCallId),
        isError: message.isError === true,
        taskId: isPlainObject(message.details) ? stringOf(message.details.taskId) : undefined,
      }),
    );
  }
  if (role === "assistant") return assistantItems(entry, message);
  return [];
}

function assistantItems(
  entry: TranscriptEntryRef,
  message: Record<string, unknown>,
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const content = arrayOf(message.content);
  if (content !== undefined) {
    for (let index = 0; index < content.length; index += 1) {
      const element = content[index];
      if (!isPlainObject(element)) continue;
      const part = String(index);
      const type = element.type;
      if (type === "text" || type === "thinking") {
        const source = type === "text" ? element.text : element.thinking;
        pushItem(
          items,
          buildItem(
            entry,
            textFields(type === "text" ? "assistant" : "thinking", part, stringOf(source) ?? ""),
          ),
        );
        continue;
      }
      if (type === "toolCall") {
        pushItem(
          items,
          buildItem(entry, {
            kind: "tool_call",
            part,
            text: argumentText(element.arguments),
            label: labelOf(element.name),
            toolCallId: stringOf(element.id),
            isError: false,
          }),
        );
      }
    }
  }
  const errorMessage = stringOf(message.errorMessage);
  if (errorMessage !== undefined) {
    pushItem(items, buildItem(entry, textFields("error", "error", errorMessage)));
  }
  return items;
}

/** specs/session-transcript.md#transcript-items */
function textFields(kind: ItemKind, part: string | undefined, text: string): ItemFields {
  return { kind, part, text, label: undefined, toolCallId: undefined, isError: false };
}

/** specs/session-transcript.md#transcript-items */
function buildItem(entry: TranscriptEntryRef, fields: ItemFields): TranscriptItem | undefined {
  const always = fields.kind === "tool_call" || fields.kind === "tool_result";
  if (!always && !/\S/.test(fields.text)) return;
  return {
    ...fields,
    line: entry.line,
    entryId: entry.entryId,
    time: entry.time,
    length: fields.text.length,
    matchText: fields.text.slice(0, MATCH_TEXT_CHARACTERS),
  };
}

function pushItem(items: TranscriptItem[], item: TranscriptItem | undefined): void {
  if (item !== undefined) items.push(item);
}

function listOf(item: TranscriptItem | undefined): TranscriptItem[] {
  return item === undefined ? [] : [item];
}

/** specs/session-transcript.md#transcript-items */
function labelOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function arrayOf(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

// specs/session-transcript.md#current-lineage

/** specs/session-transcript.md#current-lineage */
export function leafEntry<T extends LineageEntry>(entries: readonly T[]): T | undefined {
  let leaf: T | undefined;
  for (const entry of entries) {
    if (leaf === undefined || entry.line > leaf.line) leaf = entry;
  }
  return leaf;
}

/** specs/session-transcript.md#current-lineage */
export function currentLineage<T extends LineageEntry>(entries: readonly T[]): T[] {
  const leaf = leafEntry(entries);
  if (leaf === undefined) return [];
  const byId = new Map<string, T>();
  for (const entry of entries) {
    if (!byId.has(entry.entryId)) byId.set(entry.entryId, entry);
  }
  const path: T[] = [leaf];
  const onPath = new Set<string>([leaf.entryId]);
  let current: T = leaf;
  for (;;) {
    const parentId = current.parentId;
    if (parentId === null || onPath.has(parentId)) break;
    const parent = byId.get(parentId);
    if (parent === undefined) break;
    path.push(parent);
    onPath.add(parentId);
    current = parent;
  }
  return path.toReversed();
}

// specs/session-transcript.md#session-tree

/** specs/session-transcript.md#session-tree */
export interface SessionMember {
  /** specs/session-transcript.md#session-tree: absolute path, symbolic links not resolved. */
  path: string;
  /** specs/session-transcript.md#session-tree */
  key: string;
  /** specs/session-transcript.md#session-tree */
  header: SessionHeader | undefined;
  /** specs/session-transcript.md#session-tree */
  stems: string[];
}

/** specs/session-transcript.md#project */
export interface ProjectMember {
  /** specs/session-transcript.md#project */
  key: string;
  /** specs/session-transcript.md#project */
  members: SessionMember[];
}

/**
 * specs/session-transcript.md#session-tree: `headerOf` answers a file's header, `pace` is awaited before each member is visited, and `rootAgentDirectory` overrides the `<stem>.agents` directory (specs/agent-tool.md#child-session).
 */
export async function sessionTreeAsync(
  rootPath: string,
  rootAgentDirectory: string | undefined,
  headerOf: HeaderProvider,
  pace: () => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<SessionMember[]> {
  const members: SessionMember[] = [];
  await walkSessionTreeAsync(
    resolve(rootPath),
    [],
    sessionTreeKey,
    members,
    rootAgentDirectory,
    headerOf,
    pace,
    shouldStop,
  );
  return members;
}

/** specs/session-transcript.md#session-tree */
export type HeaderProvider = (path: string) => SessionHeader | undefined;

/** specs/session-transcript.md#project: in ascending order of each file's `<stem>`, with a turn of the event loop between members (see `sessionTreeAsync`). */
export async function projectMembersAsync(
  mainSessionPath: string,
  headerOf: HeaderProvider,
  pace: () => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<ProjectMember[]> {
  const mainPath = resolve(mainSessionPath);
  if (!isFile(mainPath)) return [];
  const directory = dirname(mainPath);
  const main = realPath(mainPath);
  let names: string[];
  try {
    names = readdirSync(directory);
    // ast-grep-ignore: no-catch-return-silently -- a scan of stored session files: an unlistable sessions directory has no project members, as specs/session-transcript.md#session-tree leaves an unreadable agent directory with no children
  } catch {
    return [];
  }
  const members: ProjectMember[] = [];
  // specs/session-transcript.md#project: a member is a regular file, never a symbolic link, so its path with links
  // resolved is the directory's resolved path and its name; a link to the main session's file is no member either way.
  const realDirectory = realPath(directory);
  for (const name of names.toSorted(compareStrings)) {
    if (shouldStop()) return members;
    if (!name.endsWith(".jsonl")) continue;
    const stem = name.slice(0, -".jsonl".length);
    if (!isChildStem(stem)) continue;
    const path = join(directory, name);
    if (join(realDirectory, name) === main) continue;
    if (!isRegularFile(path)) continue;
    await pace();
    const header = headerOf(path);
    if (header === undefined) continue;
    if (!SAFE_NAME.test(header.sessionId)) continue;
    const key = `~${header.sessionId.slice(0, 13)}`;
    const tree: SessionMember[] = [];
    await walkSessionTreeAsync(
      path,
      [],
      (stems) => (stems.length === 0 ? key : [key, ...stems].join("/")),
      tree,
      undefined,
      headerOf,
      pace,
      shouldStop,
    );
    members.push({ key, members: tree });
  }
  return members;
}

/** specs/session-transcript.md#project */
export function sessionsDirectory(sessionPath: string): string {
  return dirname(resolve(sessionPath));
}

/** specs/session-transcript.md#session-tree */
function sessionTreeKey(stems: string[]): string {
  return stems.length === 0 ? "self" : stems.join("/");
}

/** specs/session-transcript.md#session-tree: yields to the event loop before each member. */
async function walkSessionTreeAsync(
  path: string,
  stems: string[],
  keyOf: (stems: string[]) => string,
  out: SessionMember[],
  rootAgentDirectory: string | undefined,
  headerOf: HeaderProvider,
  pace: () => Promise<void>,
  shouldStop: () => boolean,
): Promise<void> {
  if (shouldStop()) return;
  await pace();
  out.push({ path, key: keyOf(stems), header: headerOf(path), stems });
  const directory = rootAgentDirectory ?? agentDirectory(path);
  for (const child of childSessionFiles(directory, headerOf)) {
    await walkSessionTreeAsync(
      child.path,
      [...stems, child.stem],
      keyOf,
      out,
      undefined,
      headerOf,
      pace,
      shouldStop,
    );
  }
}

/** specs/agent-tool.md#child-session */
function agentDirectory(sessionPath: string): string {
  return join(dirname(sessionPath), `${sessionStem(sessionPath)}.agents`);
}

function sessionStem(sessionPath: string): string {
  const name = basename(sessionPath);
  return name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
}

/** specs/session-transcript.md#session-tree */
function isChildStem(stem: string): boolean {
  return stem !== "self" && SAFE_NAME.test(stem);
}

/** specs/session-transcript.md#session-tree: sorted by `<stem>` in UTF-16 code units. */
function childSessionFiles(
  agentDirectoryPath: string,
  headerOf: HeaderProvider = readSessionHeaderFile,
): { path: string; stem: string }[] {
  let names: string[];
  try {
    if (!lstatSync(agentDirectoryPath).isDirectory()) return [];
    names = readdirSync(agentDirectoryPath);
    // ast-grep-ignore: no-catch-return-silently -- specs/session-transcript.md#session-tree: a missing or unreadable agent directory has no children, and neither is reported as a failure
  } catch {
    return [];
  }
  const children: { path: string; stem: string }[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const stem = name.slice(0, -".jsonl".length);
    if (!isChildStem(stem)) continue;
    const path = join(agentDirectoryPath, name);
    if (!isRegularFile(path)) continue;
    if (headerOf(path) === undefined) continue;
    children.push({ path, stem });
  }
  return children.toSorted((a, b) => compareStrings(a.stem, b.stem));
}

function isRegularFile(path: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(path);
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a name that cannot be examined is no regular file
  } catch {
    return false;
  }
  return stat.isFile();
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
    // ast-grep-ignore: no-catch-return-silently -- probe whose miss is the answer: a path that cannot be examined is no file
  } catch {
    return false;
  }
}

/** specs/session-transcript.md#transcript-order */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// specs/session-transcript.md#item-address

/** specs/session-transcript.md#item-address */
export interface ItemAddress {
  /** specs/session-transcript.md#item-address */
  sessionKey: string;
  entryId: string;
  part?: string | undefined;
}

/** specs/session-transcript.md#item-address */
export function parseItemAddress(text: string): ItemAddress | undefined {
  const colon = text.indexOf(":");
  if (colon < 0) return;
  const sessionKey = text.slice(0, colon);
  if (!SESSION_KEY.test(sessionKey)) return;
  const rest = text.slice(colon + 1);
  const dot = rest.indexOf(".");
  const entryId = dot < 0 ? rest : rest.slice(0, dot);
  if (!ENTRY_ID.test(entryId)) return;
  if (dot < 0) return { sessionKey, entryId };
  const part = rest.slice(dot + 1);
  if (!PART.test(part)) return;
  return { sessionKey, entryId, part };
}

/** specs/session-transcript.md#item-address */
export function formatItemAddress(address: ItemAddress): string {
  const part = address.part;
  const suffix = part === undefined ? "" : `.${part}`;
  return `${address.sessionKey}:${address.entryId}${suffix}`;
}

/** specs/session-transcript.md#item-address */
export function itemAddress(sessionKey: string, item: TranscriptItem): ItemAddress {
  return { sessionKey, entryId: item.entryId, part: item.part };
}

/** specs/session-transcript.md#item-address */
export function resolveItem(
  items: readonly TranscriptItem[],
  address: ItemAddress,
): TranscriptItem | undefined {
  for (const item of items) {
    if (item.entryId !== address.entryId) continue;
    if (item.part !== address.part) continue;
    return item;
  }
  return;
}

// specs/session-transcript.md#transcript-order

/** specs/session-transcript.md#transcript-order */
export interface SessionItem {
  sessionKey: string;
  sessionPath: string;
  /** specs/session-transcript.md#transcript-order: optional, and the comparator resolves `sessionPath` when it is absent. */
  resolvedPath?: string | undefined;
  item: TranscriptItem;
}

/** specs/session-transcript.md#transcript-order */
export function compareFileOrder(a: TranscriptItem, b: TranscriptItem): number {
  if (a.line !== b.line) return a.line - b.line;
  return compareParts(a.part, b.part);
}

/** specs/session-transcript.md#transcript-items and specs/session-transcript.md#transcript-order: an item without a part precedes every part; one entry never yields both. */
export function compareParts(a: string | undefined, b: string | undefined): number {
  const rankA = partRank(a);
  const rankB = partRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA !== 1 || a === undefined || b === undefined) return 0;
  return Number(a) - Number(b);
}

/** specs/session-transcript.md#transcript-order */
export function compareTranscriptOrder(a: SessionItem, b: SessionItem): number {
  if (a.item.time !== b.item.time) return a.item.time - b.item.time;
  if (a.sessionKey !== b.sessionKey) return compareStrings(a.sessionKey, b.sessionKey);
  const pathA = placedPath(a);
  const pathB = placedPath(b);
  if (pathA !== pathB) return compareStrings(pathA, pathB);
  return compareFileOrder(a.item, b.item);
}

/** specs/session-transcript.md#transcript-order */
function placedPath(placed: SessionItem): string {
  return placed.resolvedPath ?? realPath(placed.sessionPath);
}

function partRank(part: string | undefined): number {
  if (part === undefined) return 0;
  return part === "error" ? 2 : 1;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
