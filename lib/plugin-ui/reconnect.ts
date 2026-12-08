import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../util.ts";
import type { McpStatusProbe } from "./mcp-failure.ts";
import { waitForMcpTool } from "./registration.ts";

type Runner = AgentSession["extensionRunner"];
type McpCommand = NonNullable<ReturnType<Runner["getCommand"]>>;
type ServerStatus = { label: string; description?: string | undefined };
interface Attempt {
  failure?: string;
  /** Set once the attempt ended, so a later waiter may decide on its outcome. */
  done?: boolean;
}

const STATUS_POLL_MS = 200;
/** The longest a registered MCP call's status read may take (specs/plugin-ui.md#tool-functions). */
const STATUS_READ_MS = 1_000;

/** Whether a label's `mcp__<label>__` prefix leaves a tool name it alone explains. */
function namesTool(label: string, name: string): boolean {
  const normalised = label.replace(/[^A-Za-z0-9_]/g, "_");
  // A replaced name ending in `_` hides where the label's own tail stops and a tool name begins.
  if (normalised.endsWith("_")) return false;
  const prefix = `mcp__${normalised}__`;
  // `__` in the remainder means a longer server name continues past this label.
  return name.startsWith(prefix) && !name.slice(prefix.length).includes("__");
}

function owningServer(
  servers: readonly ServerStatus[],
  name: string,
  owner: string | null | undefined,
): ServerStatus | undefined {
  if (owner === null) return undefined;
  // Pi's 64-character names with a hash suffix can truncate the server segment itself.
  if (owner === undefined && name.length === 64 && /_[0-9a-f]{8}$/.test(name)) return undefined;
  const matches = servers.filter(({ label }) =>
    owner === undefined
      ? name.startsWith(`mcp__${label.replace(/[^A-Za-z0-9_]/g, "_")}__`)
      : label === owner,
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  // A single prefix match still names no server when a longer name could explain the tool
  // (specs/plugin-ui.md#tool-proxy).
  return match === undefined || (owner === undefined && !namesTool(match.label, name))
    ? undefined
    : match;
}

function needsReconnect(server: ServerStatus): boolean {
  return (
    server.description === "needs sign-in" || server.description?.startsWith("failed:") === true
  );
}

// Only return known categories and status codes: the error can include URLs, headers or stdio stderr.
function reconnectFailure(message: string): string {
  const status = /\bMCP HTTP request failed with status ([45]\d\d)\b/.exec(message)?.[1];
  if (status) return `server returned HTTP ${status}`;
  if (/requires sign-in/i.test(message)) return "server requires sign-in";
  if (/timed? ?out|deadline/i.test(message)) return "connection timed out";
  if (/fetch failed|ECONN|ENOTFOUND|network/i.test(message)) return "network connection failed";
  return "server connection failed";
}

/** Reconnect through the pinned host's headless MCP command (specs/plugin-ui.md#tool-proxy). */
export class ProxyMcpRegistration {
  private readonly runner: Runner;
  private readonly command: McpCommand | undefined;
  private readonly inFlight = new Map<string, Attempt>();
  private startupReady = false;
  private probePending = false;
  private probeAfter = 0;
  private servers: readonly ServerStatus[] = [];
  private probeFailure: string | undefined;

  constructor(session: AgentSession) {
    this.runner = session.extensionRunner;
    this.command = this.runner
      .getRegisteredCommands()
      .find((entry) => entry.name === "mcp" && entry.sourceInfo.path === "builtin:mcp");
  }

  async wait(
    session: AgentSession,
    name: string,
    owner: string | null | undefined,
    signal: AbortSignal,
    deadline: number,
  ): Promise<void> {
    let attempt: Attempt | undefined;
    // The label once a status read named it: a reconnect empties the cache of its server.
    let named: string | undefined;
    const waiting = () => !signal.aborted && performance.now() < deadline;
    const find = (expired: boolean) => {
      const tool = session.getToolDefinition(name);
      if (!tool && !attempt && !expired && owner !== null && waiting()) {
        this.refreshStatus();
        attempt = this.reconnect(name, owner, waiting);
      }
      return tool;
    };
    await waitForMcpTool(name, "proxy", find, signal, deadline, {
      failureDetails: () => (attempt ? attempt.failure : this.probeFailure),
      probe: () => {
        named = owningServer(this.servers, name, owner)?.label ?? named;
        return named === undefined ? {} : { server: named };
      },
    });
  }

  /**
   * The owning server's status during a host registration wait: one shared reconnect attempt, then
   * a rejection while the server still needs sign-in or has failed (specs/plugin-ui.md#tool-functions).
   */
  probeOwner(
    tool: string,
    owner: string | undefined,
    waiting: () => boolean,
  ): () => McpStatusProbe {
    let attempt: Attempt | undefined;
    let server: string | undefined;
    let rejection: McpStatusProbe["rejection"];
    return () => {
      const known = server === undefined ? {} : { server };
      if (rejection !== undefined) return { ...known, rejection };
      if (!waiting()) return known;
      this.refreshStatus();
      // A reconnect clears the cached status of its server until the read that follows lands.
      const current = owningServer(this.servers, tool, owner);
      if (current === undefined) return known;
      server = current.label;
      if (!needsReconnect(current)) return { server };
      if (attempt === undefined) {
        attempt = this.reconnect(tool, owner, waiting);
        return { server };
      }
      if (attempt.done !== true) return { server };
      rejection = this.statusRejection(
        tool,
        current,
        "is not registered in the host session",
        attempt,
      );
      return { server, rejection };
    };
  }

  /**
   * The rejection of a tool whose owning server needs sign-in or has failed, its message free of the
   * server's own output; `outcome` completes `tool "<name>" `.
   */
  private statusRejection(
    tool: string,
    server: ServerStatus,
    outcome: string,
    attempt?: Attempt,
  ): NonNullable<McpStatusProbe["rejection"]> {
    if (server.description === "needs sign-in") {
      return {
        code: "mcp-needs-sign-in",
        server: server.label,
        message: `MCP server "${server.label}" needs sign-in; tool "${tool}" ${outcome}.`,
      };
    }
    const reason = attempt?.failure ?? reconnectFailure(server.description ?? "");
    return {
      code: "mcp-server-failed",
      server: server.label,
      message: `MCP server "${server.label}" failed: ${reason}; tool "${tool}" ${outcome}.`,
    };
  }

  /**
   * The rejection of a registered proxied MCP call whose owning server needs sign-in or has failed
   * (specs/plugin-ui.md#tool-functions). One status read, bounded by STATUS_READ_MS, and no
   * reconnect; `undefined` when the read is late or unreadable, or names no such server.
   */
  async failureOf(
    tool: string,
    owner: string | null | undefined,
  ): Promise<NonNullable<McpStatusProbe["rejection"]> | undefined> {
    const command = this.command;
    if (!command || owner === null) return undefined;
    const read = this.readStatus(command).then(
      () => true,
      () => false,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), STATUS_READ_MS);
    });
    const readable = await Promise.race([read, bound]).finally(() => clearTimeout(timer));
    if (!readable) return undefined;
    const server = owningServer(this.servers, tool, owner);
    if (server === undefined || !needsReconnect(server)) return undefined;
    return this.statusRejection(tool, server, "failed");
  }

  private refreshStatus(): void {
    const command = this.command;
    if (!command || this.probePending || performance.now() < this.probeAfter) return;
    this.probePending = true;
    void this.readStatus(command)
      .then(
        () => {
          this.probeFailure = undefined;
        },
        () => {
          this.probeFailure = "could not read the proxy MCP server status";
        },
      )
      .finally(() => {
        this.probePending = false;
        this.probeAfter = performance.now() + STATUS_POLL_MS;
      });
  }

  private async readStatus(command: McpCommand): Promise<void> {
    // In headless pi, bare /mcp only reports status after startup's shared `pending` settles.
    // Do not dispatch reconnect (which awaits the same promise) while startup is pending.
    if (!this.startupReady) {
      await command.handler("", this.runner.createCommandContext());
      this.startupReady = true;
    }
    this.servers = (await command.getArgumentCompletions?.("reconnect ")) ?? [];
  }

  private reconnect(
    tool: string,
    owner: string | undefined,
    waiting: () => boolean,
  ): Attempt | undefined {
    const command = this.command;
    const candidate = owningServer(this.servers, tool, owner);
    if (!command || !candidate) return undefined;
    const shared = this.inFlight.get(candidate.label);
    if (shared) return shared;
    if (!needsReconnect(candidate)) return undefined;

    // Completions are synchronous in the pinned builtin. Revalidate an actionable cached state:
    // a turn or extension may have started a connection since the last shared probe.
    const current = command.getArgumentCompletions?.("reconnect ");
    this.servers = Array.isArray(current) ? current : [];
    this.probeAfter = performance.now() + STATUS_POLL_MS;
    const server = owningServer(this.servers, tool, owner);
    if (!server || !needsReconnect(server) || !waiting()) return undefined;

    const attempt: Attempt = {};
    this.inFlight.set(server.label, attempt);
    void this.runReconnect(command, server.label, attempt, waiting);
    return attempt;
  }

  private async runReconnect(
    command: McpCommand,
    server: string,
    attempt: Attempt,
    waiting: () => boolean,
  ): Promise<void> {
    try {
      const context = this.runner.createCommandContext();
      Object.defineProperty(context, "ui", {
        value: {
          ...context.ui,
          notify(message: string, level?: string) {
            if (level === "error") attempt.failure = reconnectFailure(message);
          },
        },
      });
      if (waiting()) await command.handler(`reconnect ${server}`, context);
    } catch (error) {
      attempt.failure = reconnectFailure(errorMessage(error));
    } finally {
      // Don't let a later call act on the state from before this reconnect.
      this.servers = this.servers.filter(({ label }) => label !== server);
      this.probeAfter = 0;
      this.inFlight.delete(server);
      attempt.done = true;
    }
  }
}
