import { mkdirSync, opendirSync, type Dir, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import type {
  ExtensionAPI,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { safeName } from "./util.ts";

// specs/script-tool.md#timeout-delivery, specs/bash-tool.md#output-capture, specs/agent-tool.md#child-session, specs/agent-tool.md#retention-sweep

export function ensureOutputDir(agentDir: string): void {
  try {
    mkdirSync(join(agentDir, "output"), { recursive: true });
    // ast-grep-ignore: no-empty-catch -- specs/script-tool.md#timeout-delivery
  } catch {
    // specs/script-tool.md#timeout-delivery
  }
}

export function outputPathsFor(agentDir: string, taskId: string): { outputPath: string } {
  return { outputPath: join(agentDir, "output", `${safeName(taskId)}.log`) };
}

/** The full-output hint for a task (specs/search-tool.md#full-output). */
export function fullOutputHint(taskId: string): string {
  return `use SessionSearch with action: "get", address: "${taskId}", fullOutput: true`;
}

/** The full-output hint for a task, when the session offers `SessionSearch` now (specs/search-tool.md#full-output). */
export function offeredHint(
  session: { activeTools(): readonly string[] } | undefined,
  taskId: string,
): string | undefined {
  let tools: readonly string[];
  try {
    tools = session?.activeTools() ?? [];
    // ast-grep-ignore: no-catch-return-silently -- a session the host has ended has no active tools, and the path stays in the text
  } catch {
    return;
  }
  return tools.includes("SessionSearch") ? fullOutputHint(taskId) : undefined;
}

export function withHint(path: string, hint: string | undefined): string {
  return hint === undefined ? path : `${path} (or ${hint})`;
}

const OUTPUT_LOG_NAME = /^[A-Za-z0-9._-]+\.log$/;

// specs/script-tool.md#timeout-delivery
const HINT_MAX_ENTRIES = 10000;
const HINT_MAX_DEPTH = 16;

interface HintScan {
  baseName: string;
  entries: number;
  found: string[];
}

function* readEntries(dir: string): Generator<Dirent> {
  let handle: Dir;
  try {
    handle = opendirSync(dir);
    // ast-grep-ignore: no-catch-return-silently -- hint scan: an unreadable directory adds no candidate
  } catch {
    return;
  }
  try {
    let entry = handle.readSync();
    while (entry !== null) {
      yield entry;
      entry = handle.readSync();
    }
    // ast-grep-ignore: no-empty-catch -- hint scan: a read error ends the directory's entries
  } catch {
  } finally {
    try {
      handle.closeSync();
      // ast-grep-ignore: no-empty-catch -- handle already closed
    } catch {}
  }
}

function countEntry(scan: HintScan): boolean {
  scan.entries++;
  return scan.entries <= HINT_MAX_ENTRIES;
}

// specs/script-tool.md#timeout-delivery
function scanDir(dir: string, depth: number, scan: HintScan): boolean {
  if (depth > HINT_MAX_DEPTH) return false;
  for (const entry of readEntries(dir)) {
    if (!countEntry(scan)) return false;
    if (scan.found.length > 1) return true;
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    let ok = true;
    if (entry.name === "output") ok = scanOutput(path, depth + 1, scan);
    else if (entry.name.endsWith(".agents")) ok = scanDir(path, depth + 1, scan);
    if (!ok) return false;
  }
  return true;
}

function scanOutput(dir: string, depth: number, scan: HintScan): boolean {
  if (depth > HINT_MAX_DEPTH) return false;
  for (const file of readEntries(dir)) {
    if (!countEntry(scan)) return false;
    if (file.name === scan.baseName && file.isFile()) scan.found.push(join(dir, file.name));
  }
  return true;
}

// specs/script-tool.md#timeout-delivery
export function readErrorHint(
  event: ToolResultEvent,
  root: string | undefined,
): ToolResultEventResult | undefined {
  try {
    if (event.toolName !== "read" || !event.isError || !root) return undefined;
    const requested = event.input.path;
    if (typeof requested !== "string") return undefined;
    const baseName = basename(requested);
    if (!OUTPUT_LOG_NAME.test(baseName)) return undefined;
    const content = event.content;
    if (!content.some((part) => part.type === "text" && part.text.includes("ENOENT"))) {
      return undefined;
    }
    let last = -1;
    content.forEach((part, i) => {
      if (part.type === "text") last = i;
    });
    const part = content[last];
    if (part?.type !== "text") return undefined;
    const scan: HintScan = { baseName, entries: 0, found: [] };
    if (!scanDir(root, 0, scan)) return undefined;
    const match = scan.found.length === 1 ? scan.found[0] : undefined;
    if (match === undefined) return undefined;
    const hinted = { ...part, text: `${part.text}\nDid you mean ${match}?` };
    return { content: [...content.slice(0, last), hinted, ...content.slice(last + 1)] };
    // ast-grep-ignore: no-catch-return-silently -- no hint: the failed read result stands unchanged
  } catch {
    return undefined;
  }
}

// specs/script-tool.md#timeout-delivery
export function registerReadErrorHint(
  pi: Pick<ExtensionAPI, "on">,
  root: () => string | undefined,
): void {
  pi.on("tool_result", async (event) => readErrorHint(event, root()));
}
