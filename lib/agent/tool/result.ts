import { existsSync } from "node:fs";
import type { ToolResult } from "../../engine.ts";
import { isPlainObject } from "../../util.ts";

/** The continuation line of a foreground result (specs/agent-tool.md#result-contract). */
function continuationLine(taskId: string): string {
  return `(To continue this agent, call Agent with resume: "${taskId}".)`;
}

// specs/agent-tool.md#result-contract
function continuableTaskId(result: ToolResult): string | undefined {
  const details = result.details;
  if (!isPlainObject(details) || typeof details.taskId !== "string") return undefined;
  const records = details.results;
  const last: unknown = Array.isArray(records) ? records.at(-1) : undefined;
  if (!isPlainObject(last) || typeof last.sessionPath !== "string") return undefined;
  return existsSync(last.sessionPath) ? details.taskId : undefined;
}

/**
 * A foreground result with the continuation line appended when its session file exists, marked
 * with `details.continuation` so the renderer hides that line and no other
 * (specs/agent-tool.md#result-contract).
 */
export function withContinuationLine(result: ToolResult): ToolResult {
  const taskId = continuableTaskId(result);
  const first = result.content[0];
  if (taskId === undefined || first?.type !== "text" || !isPlainObject(result.details)) {
    return result;
  }
  return {
    ...result,
    content: [
      { ...first, text: `${first.text}\n\n${continuationLine(taskId)}` },
      ...result.content.slice(1),
    ],
    details: { ...result.details, continuation: true },
  };
}

/**
 * `shown` carries `structuredContent` built from `base`, the result before the continuation line:
 * `text` without that line, `resume` the task ID the line names (specs/agent-tool.md#result-contract).
 */
export function withStructuredText(base: ToolResult, shown: ToolResult = base): ToolResult {
  const text = base.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const details = shown.details;
  const resume =
    isPlainObject(details) && details.continuation === true && typeof details.taskId === "string"
      ? details.taskId
      : undefined;
  return {
    ...shown,
    structuredContent: { text: text.join("\n"), ...(resume === undefined ? {} : { resume }) },
  };
}

// specs/agent-tool.md#registration
export function withoutContinuationLine(text: string, result: ToolResult): string {
  const details = result.details;
  if (!isPlainObject(details) || details.continuation !== true) return text;
  if (typeof details.taskId !== "string") return text;
  const suffix = `\n\n${continuationLine(details.taskId)}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}
