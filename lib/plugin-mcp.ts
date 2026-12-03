import type {
  ExtensionAPI,
  ExtensionFactory,
  McpServerConfig,
} from "@earendil-works/pi-coding-agent";
import type { PluginEntry } from "./plugins.ts";
import { type Diagnostic, errorMessage } from "./util.ts";

/**
 * Plugin-declared HTTPS MCP server registration (specs/plugin.md#mcp-servers).
 * Registers admitted plugins' valid `mcpServers` with the host's MCP support
 * (`registerMcpServer`) at session start and unregisters them on session shutdown.
 */

/** The host surface the registrar needs, so tests can fake it. */
export type PluginMcpHost = Pick<ExtensionAPI, "registerMcpServer" | "unregisterMcpServer">;

export interface PluginMcpHandle {
  /** Register all admitted plugins' MCP servers once per active session. */
  register(): void;
  /** Unregister every registration made in this session so a later one registers cleanly. */
  dispose(): Promise<void>;
}

export interface PluginMcpSessionPlan {
  /** Loader extension paths: the inherited sources plus `builtin:mcp` when required. */
  sources: readonly string[];
  /** Whether the session must register plugin MCP servers. */
  register: boolean;
}

/** The settings entry that disables pi's built-in MCP support. */
const MCP_DISABLED_ENTRY = "-builtin:mcp";

/**
 * What a session that would register plugin MCP servers must load
 * (specs/plugin.md#mcp-servers): the built-in MCP extension registers tools only once a server
 * connects, so the inherited sources may not name it yet. When settings disable it, the servers
 * MUST NOT register and the reason is reported once.
 */
export function planPluginMcpSession(
  plugins: readonly PluginEntry[],
  inheritedSources: readonly string[],
  extensionPaths: readonly string[] | undefined,
  report: (message: string) => void,
): PluginMcpSessionPlan {
  if (!plugins.some((plugin) => (plugin.mcpServers?.length ?? 0) > 0))
    return { sources: inheritedSources, register: false };
  if (extensionPaths?.includes(MCP_DISABLED_ENTRY)) {
    report(
      `plugins: MCP servers skipped: pi's built-in MCP support is disabled in settings (${MCP_DISABLED_ENTRY})`,
    );
    return { sources: inheritedSources, register: false };
  }
  if (inheritedSources.includes("builtin:mcp"))
    return { sources: inheritedSources, register: true };
  return { sources: [...inheritedSources, "builtin:mcp"], register: true };
}

export function createPluginMcpRegistrar(
  host: PluginMcpHost,
  plugins: readonly PluginEntry[],
  reportDiagnostic: (diagnostic: Diagnostic) => void,
): PluginMcpHandle {
  let registered = false;
  const names: string[] = [];

  return {
    register(): void {
      if (registered) return;
      registered = true;
      for (const plugin of plugins) {
        for (const server of plugin.mcpServers ?? []) {
          // specs/plugin.md#mcp-servers: the host allows only letters, digits, "_" and "-"
          // in a server name, so the qualified identity joins with "-".
          const registeredName = `${plugin.name}-${server.name}`;
          if (names.includes(registeredName)) {
            reportDiagnostic({
              level: "warning",
              message: `plugins: MCP server "${registeredName}" skipped: the name is already taken by another plugin server`,
            });
            continue;
          }
          const config: McpServerConfig = {
            url: server.url,
            ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
            ...(server.oauth === undefined
              ? {}
              : {
                  oauth: {
                    clientId: server.oauth.clientId,
                    ...(server.oauth.scope === undefined ? {} : { scope: server.oauth.scope }),
                    ...(server.oauth.callbackUrl === undefined
                      ? {}
                      : { callbackUrl: server.oauth.callbackUrl }),
                  },
                }),
            ...(server.description === undefined ? {} : { description: server.description }),
          };
          try {
            host.registerMcpServer(registeredName, config);
          } catch (error) {
            reportDiagnostic({
              level: "warning",
              message: `plugins: MCP server "${registeredName}" failed to register: ${errorMessage(error)}`,
            });
            continue;
          }
          names.push(registeredName);
        }
      }
    },

    async dispose(): Promise<void> {
      registered = false;
      const active = names.splice(0);
      for (const name of active) {
        try {
          host.unregisterMcpServer(name);
        } catch (error) {
          reportDiagnostic({
            level: "warning",
            message: `plugins: failed to unregister MCP server "${name}": ${errorMessage(error)}`,
          });
        }
      }
    },
  };
}

/**
 * Inline extension factory that registers admitted plugins' `mcpServers` into
 * an isolated `AgentSession` (child session or plugin UI tool proxy) that loads
 * the host's MCP extension without loading `pi-dent-agent` itself
 * (specs/plugin.md#mcp-servers).
 */
export function pluginMcpExtensionFactory(
  plugins: readonly PluginEntry[],
  reportDiagnostic: (diagnostic: Diagnostic) => void,
): ExtensionFactory {
  return (pi) => {
    const registrar = createPluginMcpRegistrar(pi, plugins, reportDiagnostic);
    pi.on("session_start", () => {
      registrar.register();
    });
    pi.on("session_shutdown", async () => {
      await registrar.dispose();
    });
  };
}
