import type {
  ExtensionAPI,
  ExtensionFactory,
  McpServerConfig,
} from "@earendil-works/pi-coding-agent";
import type { PluginEntry } from "./plugins.ts";
import { type Diagnostic, errorMessage } from "./util.ts";

// specs/plugin.md#mcp-servers

export type PluginMcpHost = Pick<ExtensionAPI, "registerMcpServer" | "unregisterMcpServer">;

export interface PluginMcpHandle {
  register(): void;
  dispose(): Promise<void>;
}

export interface PluginMcpSessionPlan {
  sources: readonly string[];
  register: boolean;
}

const MCP_DISABLED_ENTRY = "-builtin:mcp";

// specs/plugin.md#mcp-servers
// Why: the built-in MCP extension registers tools only once a server connects, so the inherited
// sources may not name it yet.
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

// specs/plugin.md#mcp-servers: the factory loads the host's MCP extension without loading
// pi-dent-agent itself.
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
