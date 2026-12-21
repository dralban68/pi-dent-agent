import { realpathSync } from "node:fs";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type ExtensionFactory,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type JsonObject,
} from "@earendil-works/pi-ai";
import {
  defaultBuiltinExtensions,
  droppedResourceOverrides,
  EXTENSION_SHUTDOWN_TIMEOUT_MS,
  extensionShutdown,
  type InheritedExtensions,
} from "./engine.ts";
import type { McpStatusProbe } from "./plugin-ui/mcp-failure.ts";
import { ProxyMcpRegistration } from "./plugin-ui/reconnect.ts";
import { type NestedCallOutcome, structuredFields } from "./script-tool-calls.ts";
import { errorCode, errorMessage, isPlainObject } from "./util.ts";
import { toJsonObject } from "./json.ts";
import { settingsFor } from "./settings.ts";
import { enforceDisabledTools, exactExclusions } from "./disabled.ts";

/**
 * Plugin UI tool proxy (specs/plugin-ui.md#tool-proxy).
 */

const PROXY_PROVIDER = "pi-dent-ui-proxy";
const PROXY_MODEL_ID = "proxy";
const PROXY_API = "pi-dent-ui-proxy-api";

/** The codes of a failure the proxy's callers receive (specs/plugin-ui.md#tool-proxy). */
type ProxyFailureCode = "proxy-failed" | "aborted" | "proxy-ended" | "tool-unavailable";

/** A failure the proxy's callers receive, its `code` beside the message (specs/plugin-ui.md#tool-proxy). */
const proxyError = (code: ProxyFailureCode, message: string): Error & { code: ProxyFailureCode } =>
  Object.assign(new Error(message), { code });

export interface PluginUiToolProxyOptions {
  cwd: string;
  isProjectTrusted: boolean;
  extensions: InheritedExtensions;
  excludeTools?: readonly string[];
  disabledTools?: ReadonlySet<string> | undefined;
  builtinExtensions?: readonly InlineExtension[];
  extraExtensionFactories?: readonly ExtensionFactory[];
  shutdownTimeoutMs?: number;
  /**
   * Report a failed abort or dispose of the proxy session, or a failed restore or message clear
   * after a proxied call (specs/plugin-ui.md#tool-proxy).
   */
  reportWarning: (message: string) => void;
}

interface PendingProxyCall {
  id: string;
  name: string;
  args: JsonObject;
}

interface QueuedProxyItem {
  name: string;
  args: unknown;
  signal: AbortSignal;
  session: AgentSession;
  resolve: (outcome: NestedCallOutcome) => void;
  reject: (error: Error) => void;
  onQueuedAbort: () => void;
}

function realPathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: "stop" | "toolUse",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: PROXY_API,
    provider: PROXY_PROVIDER,
    model: PROXY_MODEL_ID,
    usage: emptyUsage(),
    stopReason,
    timestamp: Date.now(),
  };
}

function extractOutcomeFromResult(rawResult: unknown, isError: boolean): NestedCallOutcome {
  if (!isPlainObject(rawResult)) {
    return { result: { content: [] }, isError };
  }
  const content = Array.isArray(rawResult.content) ? rawResult.content : [];
  const details = rawResult.details;
  return {
    result: {
      content,
      ...(details === undefined ? {} : { details }),
      ...structuredFields(rawResult),
    },
    isError,
  };
}

export class PluginUiToolProxy {
  private readonly options: PluginUiToolProxyOptions;
  private session: AgentSession | undefined;
  private startPromise: Promise<AgentSession> | undefined;
  private failedTools = new Map<string, string>();
  private mcp: ProxyMcpRegistration | undefined;
  private queue: QueuedProxyItem[] = [];
  private pumping = false;
  private disposed = false;
  private readonly lifetime = new AbortController();
  private callSeq = 0;

  private pendingCall: PendingProxyCall | undefined;
  private activeCallId: string | undefined;
  private capturedOutcome: NestedCallOutcome | undefined;

  constructor(options: PluginUiToolProxyOptions) {
    this.options = options;
  }

  isStarted(): boolean {
    return this.session !== undefined;
  }

  /** specs/plugin-ui.md#tool-proxy */
  async warm(): Promise<void> {
    await this.ensureStarted();
  }

  /**
   * The proxy session's MCP status reads (specs/plugin-ui.md#tool-functions).
   */
  async mcpStatus(): Promise<ProxyMcpRegistration> {
    const session = await this.ensureStarted();
    this.mcp ??= new ProxyMcpRegistration(session);
    return this.mcp;
  }

  /**
   * The rejection of a registered MCP call (specs/plugin-ui.md#tool-functions).
   */
  async mcpRejection(
    name: string,
    owner: string | null | undefined,
  ): Promise<McpStatusProbe["rejection"]> {
    if (this.session === undefined) return undefined;
    this.mcp ??= new ProxyMcpRegistration(this.session);
    return this.mcp.failureOf(name, owner);
  }

  /** Execute one proxied tool call once ready (specs/plugin-ui.md#tool-proxy). */
  async call(
    name: string,
    args: unknown,
    signal: AbortSignal,
    mcpDeadline: number | undefined,
    mcpServer?: string | null,
  ): Promise<NestedCallOutcome> {
    const preparation = AbortSignal.any([signal, this.lifetime.signal]);
    const throwIfPrepared = (): void => {
      if (!preparation.aborted) return;
      throw this.disposed
        ? proxyError("proxy-ended", "Plugin UI proxy session ended")
        : proxyError("aborted", "Tool call aborted");
    };
    throwIfPrepared();
    // specs/config-file.md#disabled-tools
    if (this.options.disabledTools?.has(name)) {
      throw proxyError("tool-unavailable", `tool ${name} is unavailable in a plugin UI call`);
    }
    let session: AgentSession;
    try {
      session = await this.ensureStarted();
    } catch (error) {
      throwIfPrepared();
      const ended = errorCode(error) === "proxy-ended";
      throw proxyError(
        ended ? "proxy-ended" : "proxy-failed",
        `Proxy session failed to start: ${errorMessage(error)}`,
      );
    }
    throwIfPrepared();
    const failedExtError = this.failedTools.get(name);
    if (failedExtError !== undefined) {
      return {
        result: {
          content: [
            {
              type: "text",
              text: `Extension for tool "${name}" failed to load in proxy: ${failedExtError}`,
            },
          ],
          details: { code: "proxy-failed" },
        },
        isError: true,
      };
    }

    if (mcpDeadline !== undefined) {
      this.mcp ??= new ProxyMcpRegistration(session);
      try {
        await this.mcp.wait(session, name, mcpServer, preparation, mcpDeadline);
      } catch (error) {
        throwIfPrepared();
        throw error;
      }
      throwIfPrepared();
    }

    return new Promise<NestedCallOutcome>((resolve, reject) => {
      const item: QueuedProxyItem = {
        name,
        args,
        signal,
        session,
        resolve,
        reject,
        onQueuedAbort: () => {
          const idx = this.queue.indexOf(item);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(proxyError("aborted", "Tool call aborted"));
          }
        },
      };
      signal.addEventListener("abort", item.onQueuedAbort, { once: true });
      this.queue.push(item);
      void this.pump();
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort(proxyError("proxy-ended", "Plugin UI proxy session ended"));
    const queued = this.queue.splice(0);
    for (const item of queued) {
      item.signal.removeEventListener("abort", item.onQueuedAbort);
      item.reject(proxyError("proxy-ended", "Plugin UI proxy session ended"));
    }
    const pendingStart = this.startPromise;
    const session = this.session;
    this.session = undefined;
    if (session) {
      await this.shutdownSession(session, true);
    } else if (pendingStart) {
      // Why: an in-flight startSession() must observe `this.disposed` and shut down cleanly.
      // ast-grep-ignore: no-empty-promise-catch -- the start failure goes to the callers awaiting ensureStarted
      await pendingStart.catch(() => {});
    }
  }

  private async shutdownSession(session: AgentSession, extensionsBound: boolean): Promise<void> {
    try {
      await session.abort();
    } catch (error) {
      this.reportWarning(
        `Plugin UI proxy failed to abort the proxy session: ${errorMessage(error)}`,
      );
    }
    if (extensionsBound) {
      await extensionShutdown(
        session,
        this.options.shutdownTimeoutMs ?? EXTENSION_SHUTDOWN_TIMEOUT_MS,
      );
    }
    try {
      session.dispose();
    } catch (error) {
      this.reportWarning(
        `Plugin UI proxy failed to dispose the proxy session: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * A failure this proxy reports as a warning of the parent session (specs/plugin-ui.md#tool-proxy).
   * A reporter that throws reports nowhere and is not written to stderr either, and it cannot stop
   * the step that reports (a failed host notify call is not reported, specs/AGENTS.md).
   */
  private reportWarning(message: string): void {
    try {
      this.options.reportWarning(message);
      // ast-grep-ignore: no-empty-catch -- specs/AGENTS.md nothing-silent exemption: failed host notify
    } catch {}
  }

  private async ensureStarted(): Promise<AgentSession> {
    if (this.disposed) throw proxyError("proxy-ended", "Plugin UI proxy session ended");
    if (this.session) return this.session;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startSession().catch((error: unknown) => {
      this.startPromise = undefined;
      throw error;
    });
    return this.startPromise;
  }

  private async startSession(): Promise<AgentSession> {
    const { cwd, isProjectTrusted, extensions } = this.options;
    // specs/plugin-ui.md#tool-proxy
    const settingsManager = settingsFor(cwd, isProjectTrusted);

    const providerFactory: ExtensionFactory = (pi) => {
      pi.registerProvider(PROXY_PROVIDER, {
        baseUrl: "http://127.0.0.1:0",
        api: PROXY_API,
        apiKey: "unused",
        models: [
          {
            id: PROXY_MODEL_ID,
            name: PROXY_MODEL_ID,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 4096,
          },
        ],
        streamSimple: (_model, context) => {
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const last = context.messages[context.messages.length - 1];
            if (last && last.role === "toolResult") {
              if (this.capturedOutcome === undefined && this.activeCallId !== undefined) {
                this.capturedOutcome = extractOutcomeFromResult(last, last.isError);
              }
              stream.push({
                type: "done",
                reason: "stop",
                message: makeAssistantMessage([{ type: "text", text: "ok" }], "stop"),
              });
              return;
            }
            const call = this.pendingCall;
            this.pendingCall = undefined;
            if (!call) {
              stream.push({
                type: "done",
                reason: "stop",
                message: makeAssistantMessage([{ type: "text", text: "noop" }], "stop"),
              });
              return;
            }
            stream.push({
              type: "done",
              reason: "toolUse",
              message: makeAssistantMessage(
                [{ type: "toolCall", id: call.id, name: call.name, arguments: call.args }],
                "toolUse",
              ),
            });
          });
          return stream;
        },
      });
    };

    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: getAgentDir(),
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: [...extensions.sources],
      extensionFactories: [
        ...(this.options.builtinExtensions ?? defaultBuiltinExtensions()),
        ...(this.options.extraExtensionFactories ?? []),
        (pi) => enforceDisabledTools(pi, this.options.disabledTools ?? new Set()),
        providerFactory,
      ],
      ...droppedResourceOverrides(),
      systemPrompt: "Plugin UI tool proxy.",
    });

    await loader.reload();
    const loaded = loader.getExtensions();
    this.recordLoadFailures(extensions, loaded);

    const excluded = [
      ...(this.options.excludeTools ?? []),
      ...exactExclusions(this.options.disabledTools),
    ];
    const runtime = await ModelRuntime.create({ refreshOnCreate: false });
    const sessionManager = SessionManager.inMemory(cwd);
    const created = await createAgentSession({
      cwd,
      modelRuntime: runtime,
      resourceLoader: loader,
      sessionManager,
      settingsManager,
      // specs/config-file.md#disabled-tools
      ...(excluded.length > 0 ? { excludeTools: excluded } : {}),
    });
    const session = created.session;
    if (this.disposed) {
      await this.shutdownSession(session, false);
      throw proxyError("proxy-ended", "Plugin UI proxy session ended");
    }

    let extensionsBound = false;
    try {
      await session.bindExtensions({});
      extensionsBound = true;
      const proxyModel = session.modelRuntime
        .getModels()
        .find((m) => m.provider === PROXY_PROVIDER && m.id === PROXY_MODEL_ID);
      if (!proxyModel) {
        throw proxyError("proxy-failed", "Proxy provider model was not registered");
      }
      await session.setModel(proxyModel);

      session.subscribe((event) => {
        if (event.type === "tool_execution_end" && event.toolCallId === this.activeCallId) {
          this.capturedOutcome = extractOutcomeFromResult(event.result, event.isError);
        }
      });

      if (this.disposed) {
        throw proxyError("proxy-ended", "Plugin UI proxy session ended");
      }
    } catch (error) {
      await this.shutdownSession(session, extensionsBound);
      throw error;
    }

    this.session = session;
    return session;
  }

  private recordLoadFailures(
    extensions: InheritedExtensions,
    loaded: {
      readonly extensions: readonly { readonly path: string; readonly resolvedPath: string }[];
      readonly errors: readonly { readonly path: string; readonly error: string }[];
    },
  ): void {
    const loadedKeys = new Set<string>();
    for (const ext of loaded.extensions) {
      loadedKeys.add(realPathSafe(ext.path));
      loadedKeys.add(realPathSafe(ext.resolvedPath));
    }
    const sourceErrors = new Map<string, string>();
    for (const err of loaded.errors) {
      const key = realPathSafe(err.path);
      if (!loadedKeys.has(key) && !sourceErrors.has(key)) {
        sourceErrors.set(key, err.error);
      }
    }
    for (const source of extensions.sources) {
      const key = realPathSafe(source);
      if (!loadedKeys.has(key) && !sourceErrors.has(key)) {
        sourceErrors.set(key, `extension "${source}" was not loaded`);
      }
    }
    this.failedTools.clear();
    for (const tool of extensions.tools) {
      const err = sourceErrors.get(realPathSafe(tool.source));
      if (err !== undefined) {
        this.failedTools.set(tool.name, err);
      }
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.disposed && this.queue.length > 0) {
        const item = this.queue.shift();
        if (!item) continue;
        item.signal.removeEventListener("abort", item.onQueuedAbort);
        if (item.signal.aborted) {
          item.reject(proxyError("aborted", "Tool call aborted"));
          continue;
        }
        try {
          const outcome = await this.runOne(item);
          item.resolve(outcome);
        } catch (error) {
          item.reject(
            error instanceof Error ? error : proxyError("proxy-failed", errorMessage(error)),
          );
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runOne(item: QueuedProxyItem): Promise<NestedCallOutcome> {
    const { session } = item;
    const callId = `ui-proxy-${++this.callSeq}`;
    let restoreLoadout: (() => void) | undefined;
    let captured: NestedCallOutcome | undefined;

    const onAbort = (): void => {
      void session.abort();
    };
    item.signal.addEventListener("abort", onAbort, { once: true });

    try {
      if (this.disposed) throw proxyError("proxy-ended", "Plugin UI proxy session ended");
      if (item.signal.aborted) throw proxyError("aborted", "Tool call aborted");
      // Why: pi declares no codemode or deferred tool to a provider by default, whatever its source.
      const exposure = session.getToolDefinition(item.name)?.exposure;
      if (exposure === "codemode" || exposure === "deferred") {
        const active = session.getActiveToolNames();
        if (!active.includes(item.name)) {
          restoreLoadout = () =>
            session.setActiveToolsByName(
              session.getActiveToolNames().filter((name) => name !== item.name),
            );
          session.setActiveToolsByName([...active, item.name]);
        }
      }
      this.pendingCall = { id: callId, name: item.name, args: toJsonObject(item.args) };
      this.activeCallId = callId;
      this.capturedOutcome = undefined;
      await session.prompt(`proxy:${callId}`);
    } catch (error) {
      if (item.signal.aborted) throw proxyError("aborted", "Tool call aborted");
      throw error;
    } finally {
      item.signal.removeEventListener("abort", onAbort);
      // Why: the proxy outlives the call; a held outcome would pin its result until the next call.
      captured = this.capturedOutcome;
      this.capturedOutcome = undefined;
      this.pendingCall = undefined;
      this.activeCallId = undefined;
      try {
        if (!this.disposed) restoreLoadout?.();
      } catch (error) {
        this.reportWarning(
          `Plugin UI proxy failed to restore tools after "${item.name}": ${errorMessage(error)}`,
        );
      }
      try {
        session.agent.state.messages = [];
      } catch (error) {
        this.reportWarning(
          `Plugin UI proxy failed to clear messages after "${item.name}": ${errorMessage(error)}`,
        );
      }
    }

    if (item.signal.aborted) throw proxyError("aborted", "Tool call aborted");
    if (captured !== undefined) return captured;
    return {
      result: {
        content: [{ type: "text", text: `Proxy tool "${item.name}" produced no result` }],
      },
      isError: true,
    };
  }
}
