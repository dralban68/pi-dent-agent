import { isPlainObject } from "../util.ts";

/**
 * The machine-readable MCP failure a plugin UI tool call reports
 * (specs/plugin-ui.md#tool-functions): only `code` and `server` are contract.
 */

export type McpFailureCode = "mcp-needs-sign-in" | "mcp-server-failed" | "mcp-registration-timeout";

export interface McpFailure {
  code: McpFailureCode;
  /** The server label `/mcp` lists; a timeout of a server the status read does not name omits it. */
  server?: string;
}

/** A `ToolError` carrying its failure's `code` and, when known, `server` as own properties. */
export interface McpToolError extends Error {
  code: McpFailureCode;
  server?: string;
}

/** What one probe of a host wait's owning server reports (specs/plugin-ui.md#tool-functions). */
export interface McpStatusProbe {
  server?: string;
  /** The rejection, once the server still needs sign-in or has failed. */
  rejection?: { code: McpFailureCode; server: string; message: string };
}

/** How many `cause` links a thrown value is followed through (specs/plugin-ui.md#ui-feed). */
export const MAX_CAUSE_DEPTH = 8;

export function isMcpFailureCode(value: unknown): value is McpFailureCode {
  return (
    value === "mcp-needs-sign-in" ||
    value === "mcp-server-failed" ||
    value === "mcp-registration-timeout"
  );
}

/**
 * A value's own field, `undefined` when it has none or its getter throws
 * (specs/plugin-ui.md#ui-feed).
 */
function ownField(value: object, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(value, key) ? Reflect.get(value, key) : undefined;
    // ast-grep-ignore: no-catch-return-silently -- specs/plugin-ui.md#ui-feed: a throwing getter reads as absent
  } catch {
    return undefined;
  }
}

/** A value's `cause`, `undefined` when it has none or its getter throws. */
function causeOf(value: object): unknown {
  try {
    return Reflect.get(value, "cause");
    // ast-grep-ignore: no-catch-return-silently -- a throwing cause getter reads as no cause
  } catch {
    return undefined;
  }
}

/**
 * The MCP failure fields of a thrown value, its own or those of the first value on its `cause`
 * chain whose own `code` is an MCP failure code (specs/plugin-ui.md#ui-feed).
 */
export function mcpFailureFields(thrown: unknown): McpFailure | undefined {
  // A chain that loops stops at the value it repeats, so the walk always ends.
  const seen = new Set<object>();
  let value: unknown = thrown;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
    if (!isPlainObject(value) || seen.has(value)) return undefined;
    seen.add(value);
    const code = ownField(value, "code");
    if (isMcpFailureCode(code)) {
      const server = ownField(value, "server");
      return { code, ...(typeof server === "string" && server !== "" ? { server } : {}) };
    }
    value = causeOf(value);
  }
  return undefined;
}

/** Build the rejection a tool call settles with (specs/plugin-ui.md#tool-functions). */
export function mcpToolError(message: string, failure: McpFailure): McpToolError {
  return Object.assign(new Error(message), {
    name: "ToolError",
    code: failure.code,
    ...(failure.server === undefined ? {} : { server: failure.server }),
  });
}
