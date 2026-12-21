import { Value } from "typebox/value";
import type { McpFailure } from "./plugin-ui/mcp-failure.ts";
import type { CallableTool } from "./script-tool-types.ts";

// specs/script-tool.md#calling-tool

// specs/script-tool.md#tool-declarations
type ToolCallContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "other"; kind: string };

// specs/script-tool.md#calling-tool
interface ToolCallValue {
  text: string;
  content: ToolCallContent[];
  details: unknown;
  structured: unknown;
}

export type ToolCallReply =
  | { ok: true; value: ToolCallValue }
  | { ok: false; error: ToolCallFailure };

// specs/plugin-ui.md#ui-feed
interface ToolCallFailure {
  name: string;
  message: string;
  code: string;
  server?: string;
}

export interface NestedCallOutcome {
  result: {
    content: readonly unknown[];
    details?: unknown;
    structuredContent?: unknown;
    structured?: unknown;
  };
  isError: boolean;
  // specs/plugin-ui.md#tool-functions
  mcpFailure?: McpFailure;
}

export type ExecuteTool = (
  name: string,
  args: unknown,
  options: { signal: AbortSignal },
) => Promise<NestedCallOutcome>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// specs/script-tool.md#calling-tool
function contentPart(part: unknown): ToolCallContent {
  if (!isRecord(part)) return { type: "other", kind: "" };
  if (part.type === "text" && typeof part.text === "string") {
    return { type: "text", text: part.text };
  }
  if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
    return { type: "image", data: part.data, mimeType: part.mimeType };
  }
  return { type: "other", kind: typeof part.type === "string" ? part.type : "" };
}

// specs/script-tool.md#calling-tool, step 2: the code a failing tool's details carry, when it has one.
function failureCodeOf(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  if (typeof details.code === "string") return details.code;
  return typeof details.failureCode === "string" ? details.failureCode : undefined;
}

/** The failed reply of a nested call, its code and message built here (specs/script-tool.md#calling-tool). */
export function toolCallFailure(
  code: string,
  message: string,
  name = "Error",
  server?: string,
): ToolCallReply {
  return {
    ok: false,
    error: { name, message, code, ...(server === undefined ? {} : { server }) },
  };
}

// specs/script-tool.md#calling-tool
function jsonForm(value: unknown): unknown {
  if (value === undefined) return undefined;
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
    // ast-grep-ignore: no-catch-return-silently -- specs/script-tool.md#calling-tool: a value JSON.stringify throws on has no JSON form (details undefined, structured null)
  } catch {
    return undefined;
  }
  return json === undefined ? undefined : JSON.parse(json);
}

// specs/script-tool.md#calling-tool
function validates(schema: unknown, value: unknown): boolean {
  if (typeof schema !== "boolean" && (typeof schema !== "object" || schema === null)) return false;
  try {
    return Value.Check(schema, value);
    // ast-grep-ignore: no-catch-return-silently -- specs/script-tool.md#calling-tool, step 3: a schema the validator cannot evaluate makes the call reject
  } catch {
    return false;
  }
}

// specs/script-tool.md#calling-tool: steps 2 to 4; step 1 runs in the script worker.
export async function callBoundTool(
  tool: CallableTool,
  args: unknown,
  executeTool: ExecuteTool,
  signal: AbortSignal,
): Promise<ToolCallReply> {
  const outcome = await executeTool(tool.name, args, { signal });
  const content = outcome.result.content.map(contentPart);
  const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  if (outcome.isError) {
    const failure = outcome.mcpFailure;
    return toolCallFailure(
      failure?.code ?? failureCodeOf(outcome.result.details) ?? "tool-error",
      text === "" ? `tool ${tool.name} failed` : text,
      "ToolError",
      failure?.server,
    );
  }
  const raw = outcome.result.structuredContent ?? outcome.result.structured;
  const structured = raw === undefined || raw === null ? null : (jsonForm(raw) ?? null);
  if (tool.outputSchema !== undefined) {
    if (
      outcome.result.structuredContent === undefined ||
      !validates(tool.outputSchema, structured)
    ) {
      return toolCallFailure(
        "output-schema-mismatch",
        `tool ${tool.name} returned structured content that does not match its output schema`,
      );
    }
  }
  return {
    ok: true,
    value: {
      text,
      content,
      details: jsonForm(outcome.result.details),
      structured,
    },
  };
}
