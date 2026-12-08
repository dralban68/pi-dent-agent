import { type McpStatusProbe, mcpToolError } from "./mcp-failure.ts";

const MCP_TOOL_REGISTRATION_TIMEOUT_MS = 12_000;
const MCP_TOOL_REGISTRATION_POLL_MS = 50;

export function mcpRegistrationDeadline(): number {
  return performance.now() + MCP_TOOL_REGISTRATION_TIMEOUT_MS;
}

export interface McpWaitOptions {
  /** Text a timeout message appends: the sanitised reconnect failure (specs/plugin-ui.md#tool-proxy). */
  failureDetails?: () => string | undefined;
  /** A host wait's read of its owning server's status (specs/plugin-ui.md#tool-functions). */
  probe?: () => McpStatusProbe;
}

/** Wait for a session's MCP tool registry, not a model prompt (specs/plugin-ui.md#tool-functions). */
export async function waitForMcpTool<T>(
  name: string,
  session: "host" | "proxy",
  find: (expired: boolean) => T | undefined,
  signal: AbortSignal,
  deadline: number,
  options: McpWaitOptions = {},
): Promise<T> {
  signal.throwIfAborted();
  const registered = find(performance.now() >= deadline);
  if (registered !== undefined) return registered;
  const timeoutMessage =
    session === "host"
      ? `MCP tool "${name}" was not registered in the host session within ${MCP_TOOL_REGISTRATION_TIMEOUT_MS} ms; /mcp shows whether its server is still connecting or needs sign-in.`
      : `MCP tool "${name}" was not registered in the plugin UI proxy session within ${MCP_TOOL_REGISTRATION_TIMEOUT_MS} ms; the host has it, but its server is slow to start or failed in the headless proxy.`;
  const timedOut = () => {
    const reason = options.failureDetails?.();
    const message = reason ? `${timeoutMessage} Reconnect failed: ${reason}.` : timeoutMessage;
    const server = options.probe?.().server;
    return mcpToolError(message, {
      code: "mcp-registration-timeout",
      ...(server === undefined ? {} : { server }),
    });
  };
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timedOut();

  return new Promise((resolve, reject) => {
    const onAbort = (): void => settle(() => reject(signal.reason));
    const check = (expired: boolean): void => {
      try {
        // A tool that registers between two polls beats a stale status
        // (specs/plugin-ui.md#tool-functions).
        const tool = find(expired);
        if (tool !== undefined) {
          settle(() => resolve(tool));
          return;
        }
        const rejection = options.probe?.().rejection;
        if (rejection !== undefined) {
          settle(() => reject(mcpToolError(rejection.message, rejection)));
        } else if (expired) {
          settle(() => reject(timedOut()));
        }
      } catch (error) {
        settle(() => reject(error));
      }
    };
    const poll = setInterval(() => check(false), MCP_TOOL_REGISTRATION_POLL_MS);
    const timeout = setTimeout(() => check(true), Math.ceil(remaining));
    function settle(finish: () => void): void {
      clearInterval(poll);
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      finish();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
