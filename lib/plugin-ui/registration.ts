const MCP_TOOL_REGISTRATION_TIMEOUT_MS = 12_000;
const MCP_TOOL_REGISTRATION_POLL_MS = 50;

export function isMcpServerToolName(name: string): boolean {
  return /^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+$/.test(name);
}

export function mcpRegistrationDeadline(): number {
  return performance.now() + MCP_TOOL_REGISTRATION_TIMEOUT_MS;
}

/** Wait for a session's MCP tool registry, not a model prompt (specs/plugin-ui.md#tool-functions). */
export async function waitForMcpTool<T>(
  name: string,
  session: "host" | "proxy",
  find: () => T | undefined,
  signal: AbortSignal,
  deadline: number,
): Promise<T> {
  signal.throwIfAborted();
  const registered = find();
  if (registered !== undefined) return registered;
  const timedOut = new Error(
    `MCP tool "${name}" was not registered in the ${session} session within ${MCP_TOOL_REGISTRATION_TIMEOUT_MS} ms; /mcp shows whether its server is still connecting or needs sign-in.`,
  );
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timedOut;

  return new Promise((resolve, reject) => {
    const onAbort = (): void => settle(() => reject(signal.reason));
    const check = (expired: boolean): void => {
      try {
        const tool = find();
        if (tool !== undefined) {
          settle(() => resolve(tool));
        } else if (expired) {
          settle(() => reject(timedOut));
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
