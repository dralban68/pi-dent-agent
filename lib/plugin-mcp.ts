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
