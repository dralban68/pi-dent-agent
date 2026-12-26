import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "./engine.ts";
import type { HostSession } from "./host.ts";
import {
  type FleetCoordinator,
  type FleetSessionRecord,
  fleetListSession,
  formatFleetList,
} from "./fleet.ts";
import {
  isPluginAddress,
  pluginAddressOf,
  pluginCallNamespace,
  pluginNamespaceOf,
} from "./fleet-plugin.ts";
import { fleetPromptTexts } from "./fleet-texts.ts";
import type { LivePluginCatalog } from "./plugins.ts";
import { textError } from "./tool-common.ts";
import { errorMessage } from "./util.ts";

/**
 * The Fleet tool (specs/fleet-tool.md): parameter schema, registration and
 * execution-time validation.
 */

export const fleetParameterSchema = Type.Object(
  {
    action: StringEnum(["list", "send", "query", "status", "inbox", "ack"] as const, {
      description: "The sub-command to run.",
    }),
    scope: Type.Optional(
      StringEnum(["children", "repo", "machine"] as const, {
        description:
          "For list only: machine (default; fleet sessions on this machine), repo (fleet sessions of the current Git repository, worktrees shared), or children (the live agents this session spawned).",
      }),
    ),
    format: Type.Optional(
      StringEnum(["compact", "full", "json"] as const, {
        description:
          "For list only: compact (default; one line per session), full (detailed activity), or json (machine-readable).",
      }),
    ),
    subject: Type.Optional(
      Type.String({
        description: "For send and query: short subject for the message envelope.",
      }),
    ),
    body: Type.Optional(
      Type.String({
        description:
          "Required for send and query (non-empty). The message text queued for the target session (or passed as task on a query).",
      }),
    ),
    target: Type.Optional(
      Type.String({
        description:
          "Required for query; for send, pass exactly one of target, targets, or broadcast. One recipient session ID or unique session-ID prefix.",
      }),
    ),
    targets: Type.Optional(
      Type.Array(Type.String(), {
        minItems: 1,
        description:
          "For send only (exclusive with target and broadcast): several recipient session IDs or unique session-ID prefixes; resolved recipients are deduplicated.",
      }),
    ),
    broadcast: Type.Optional(
      StringEnum(["repo", "machine"] as const, {
        description:
          "For send only (exclusive with target and targets): fan-out scope across the current repo or every session on this machine.",
      }),
    ),
    deliver: Type.Optional(
      StringEnum(["steer", "followUp"] as const, {
        description: "For send only: steer or followUp (default followUp).",
      }),
    ),
    abort: Type.Optional(
      Type.Boolean({
        description:
          "For send only: abort the target's active turn before injecting; true is valid only with deliver: steer, false (default) is a no-op with any delivery mode.",
      }),
    ),
    messageId: Type.Optional(
      Type.Number({
        description:
          "Required for status: the messageId returned by a prior send or query. Only messages the caller sent are visible.",
      }),
    ),
    messageIds: Type.Optional(
      Type.Array(Type.Number(), {
        description:
          "Required for ack (plugin scripts only): the messageIds to acknowledge, integers.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type FleetToolParams = Static<typeof fleetParameterSchema>;

const FLEET_ALLOWED_FIELDS: Record<string, ReadonlySet<string>> = {
  list: new Set(["action", "scope", "format"]),
  send: new Set([
    "action",
    "subject",
    "body",
    "target",
    "targets",
    "broadcast",
    "deliver",
    "abort",
  ]),
  query: new Set(["action", "subject", "body", "target"]),
  status: new Set(["action", "messageId"]),
  inbox: new Set(["action"]),
  ack: new Set(["action", "messageIds"]),
};

export interface FleetToolDeps {
  fleet: FleetCoordinator;
  hostProvider: () => HostSession | undefined;
  // specs/fleet-tool.md#plugin-target: the caller's live catalog; without one, no namespace resolves.
  catalog?: LivePluginCatalog | undefined;
}

/** A resolved recipient: a session, or a plugin address (specs/fleet-tool.md#plugin-target). */
type Recipient =
  | { kind: "session"; session: FleetSessionRecord }
  | { kind: "plugin"; address: string };

/** What an enqueue reports (specs/fleet-tool.md#result). */
interface SentMessage {
  messageId: number;
  target: string;
  state: string;
  status: "pending" | "delivered" | "rejected";
  rejectionReason?: string | undefined;
}

// specs/fleet-tool.md#plugin-target: a plugin address is known from a message it sent, else from the live catalog.
function resolveRecipientTarget(
  fleet: FleetCoordinator,
  catalog: LivePluginCatalog | undefined,
  rawTarget: string,
  callerSessionId: string | undefined,
): { recipient: Recipient } | { error: string } {
  const target = rawTarget.trim();
  if (!isPluginAddress(target)) {
    const resolved = fleet.resolveRecipient(rawTarget, callerSessionId);
    if ("error" in resolved) return { error: resolved.error };
    return { recipient: { kind: "session", session: resolved.session } };
  }
  // Why: a closed store refuses a plugin target as it refuses a session target, before any lookup.
  if (fleet.isClosed()) return { error: "fleet store is closed" };
  if (fleet.plugins.hasSent(target)) return { recipient: { kind: "plugin", address: target } };
  const namespace = pluginNamespaceOf(target);
  try {
    const looked = catalog?.resolve(namespace);
    if (looked?.kind === "resolved") return { recipient: { kind: "plugin", address: target } };
    if (looked?.kind === "failed") {
      return { error: `unknown plugin "${namespace}": ${looked.error}` };
    }
    return { error: `unknown plugin "${namespace}"` };
  } catch (error) {
    return { error: `unknown plugin "${namespace}": ${errorMessage(error)}` };
  }
}

function recipientKey(recipient: Recipient): string {
  return recipient.kind === "session" ? recipient.session.sessionId : recipient.address;
}

// oxlint-disable-next-line max-lines-per-function -- accepted size debt: Fleet tool definition
export function makeFleetTool(deps: FleetToolDeps) {
  return defineTool({
    name: "Fleet",
    label: "Fleet",
    renderShell: "self",
    description:
      "Coordinate with the other sessions on this machine and the agents you spawned: `list` sessions and their recent activity; `send` a message to one, several, or all (`followUp` waits until the target is idle, `steer` enters its running turn); `query` one, where an isolated child session of the target answers and the reply arrives later as a message here; `status` reports delivery of a message you sent.",
    ...fleetPromptTexts(),
    parameters: fleetParameterSchema,
    // oxlint-disable-next-line max-lines-per-function -- accepted size debt: Fleet tool execute
    async execute(
      toolCallId: string,
      params: FleetToolParams,
      signal: AbortSignal | undefined,
      _onUpdate,
      ctx,
    ): Promise<ToolResult> {
      const { fleet, catalog } = deps;
      const action = params.action;
      const allowed = typeof action === "string" ? FLEET_ALLOWED_FIELDS[action] : undefined;
      if (!allowed) {
        return textError(
          `action must be one of "list", "send", "query", "status", "inbox", or "ack"; received ${JSON.stringify(action)}`,
        );
      }
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && !allowed.has(key)) {
          return textError(`field "${key}" is not valid for action "${action}"`);
        }
      }

      // specs/fleet-tool.md#plugin-caller: a plugin call sends as its plugin address.
      const pluginNamespace = pluginCallNamespace(toolCallId);
      const pluginSender =
        pluginNamespace === undefined ? undefined : pluginAddressOf(pluginNamespace);

      // specs/fleet-tool.md#inbox
      if (action === "inbox" || action === "ack") {
        if (pluginSender === undefined) {
          return textError(`Fleet action "${action}" is available to plugin scripts only`);
        }
        return action === "inbox"
          ? pluginInbox(fleet, pluginSender)
          : pluginAck(fleet, pluginSender, params.messageIds);
      }

      const host = deps.hostProvider();
      const callerSessionId = ctx?.sessionManager?.getSessionId?.() ?? host?.sessionId();
      const callerCwd = ctx?.cwd ?? host?.cwd() ?? process.cwd();
      // specs/fleet-tool.md#plugin-caller: a plugin call needs no session ID, except for `list` of scope children.
      const needsSession =
        pluginSender === undefined
          ? action !== "list" || params.scope === "children"
          : action === "list" && params.scope === "children";
      if (!callerSessionId && needsSession) {
        return textError(`no session ID for Fleet action "${action}"`);
      }
      // specs/session-store.md#membership-lifecycle and specs/fleet-tool.md#parameter-schema:
      // the caller's identity decides what it may do; a child session's query waits for the reply
      // (specs/fleet-tool.md#waited-query).
      const identity =
        pluginSender === undefined && callerSessionId !== undefined
          ? fleet.classifyCaller(callerSessionId)
          : undefined;
      if (action !== "list" && identity === "foreign") {
        return textError(`no live session identity for Fleet action "${action}"`);
      }
      const sender = pluginSender ?? callerSessionId;

      if (action === "list") {
        const scope = params.scope ?? "machine";
        if (scope !== "children" && scope !== "repo" && scope !== "machine") {
          return textError(
            `scope must be "children", "repo", or "machine"; received ${JSON.stringify(params.scope)}`,
          );
        }
        const format = params.format;
        if (
          format !== undefined &&
          format !== "compact" &&
          format !== "full" &&
          format !== "json"
        ) {
          return textError(
            `format must be "compact", "full", or "json"; received ${JSON.stringify(format)}`,
          );
        }
        const sessions =
          scope === "children"
            ? fleet.listSessions(scope, callerCwd, callerSessionId)
            : fleet.listSessions(scope, callerCwd);
        const text = formatFleetList(sessions, scope, format);
        return {
          content: [{ type: "text", text }],
          details: {
            action: "list",
            scope,
            format: format ?? "compact",
            snapshot: true,
            sessions: sessions.map((session) => fleetListSession(session)),
          },
        };
      }

      // Only `list` runs without a sender; every other action needs one (specs/fleet-tool.md#parameter-schema).
      if (sender === undefined) {
        return textError(`no session ID for Fleet action "${action}"`);
      }

      const enqueueTo = (
        recipient: Recipient,
        input: {
          subject: string | undefined;
          body: string;
          deliver: "steer" | "followUp";
          abort: boolean;
        },
      ): SentMessage => {
        if (recipient.kind === "plugin") {
          return fleet.plugins.enqueueSend({
            senderSessionId: sender,
            address: recipient.address,
            bootId: fleet.bootId,
            subject: input.subject,
            body: input.body,
            deliver: input.deliver,
            abort: input.abort,
          });
        }
        return fleet.enqueueSend({
          senderSessionId: sender,
          target: recipient.session,
          subject: input.subject,
          body: input.body,
          deliver: input.deliver,
          abort: input.abort,
        });
      };

      if (action === "send") {
        if (typeof params.body !== "string" || params.body.trim() === "") {
          return textError('body is required and must be a non-empty string for action "send"');
        }
        if (params.subject !== undefined && typeof params.subject !== "string") {
          return textError("subject must be a string when provided");
        }
        const deliver = params.deliver ?? "followUp";
        if (deliver !== "steer" && deliver !== "followUp") {
          return textError(
            `deliver must be "steer" or "followUp"; received ${JSON.stringify(params.deliver)}`,
          );
        }
        if (params.abort !== undefined && typeof params.abort !== "boolean") {
          return textError("abort must be a boolean when provided");
        }
        if (params.abort === true && deliver !== "steer") {
          return textError('abort: true is valid only with deliver: "steer"');
        }
        const abort = params.abort === true;

        const hasTarget = params.target !== undefined;
        const hasTargets = params.targets !== undefined;
        const hasBroadcast = params.broadcast !== undefined;
        if (Number(hasTarget) + Number(hasTargets) + Number(hasBroadcast) !== 1) {
          return textError(
            "send requires exactly one recipient mode: target, targets, or broadcast",
          );
        }

        if (hasTarget) {
          if (typeof params.target !== "string" || params.target.trim() === "") {
            return textError("target must be a non-empty string");
          }
          const resolved = resolveRecipientTarget(fleet, catalog, params.target, callerSessionId);
          if ("error" in resolved) return textError(resolved.error);
          const sent = enqueueTo(resolved.recipient, {
            subject: params.subject,
            body: params.body,
            deliver,
            abort,
          });
          const text =
            sent.status === "rejected"
              ? `Fleet send to ${sent.target} rejected (messageId ${sent.messageId}): ${sent.rejectionReason ?? "rejected"}`
              : `Fleet message ${sent.messageId} (${sent.status}) to ${sent.target} (target state: ${sent.state}, deliver: ${deliver}). Do not resend — poll Fleet status with messageId ${sent.messageId}.`;
          return {
            content: [{ type: "text", text }],
            details: {
              action: "send",
              messageId: sent.messageId,
              target: sent.target,
              state: sent.state,
              status: sent.status,
              deliver,
              ...(sent.rejectionReason === undefined
                ? {}
                : { rejectionReason: sent.rejectionReason }),
            },
            ...(sent.status === "rejected" ? { isError: true } : {}),
          };
        }

        const resolvedRecipients: Recipient[] = [];
        const seenRecipients = new Set<string>();
        const addRecipient = (recipient: Recipient): void => {
          const key = recipientKey(recipient);
          if (seenRecipients.has(key)) return;
          seenRecipients.add(key);
          resolvedRecipients.push(recipient);
        };
        const failed: Array<{ target: string; messageId?: number; error: string }> = [];

        if (hasTargets) {
          if (!Array.isArray(params.targets) || params.targets.length === 0) {
            return textError("targets must be a non-empty array of recipient strings");
          }
          for (const raw of params.targets) {
            if (typeof raw !== "string" || raw.trim() === "") {
              failed.push({ target: String(raw), error: "target must be a non-empty string" });
              continue;
            }
            const res = resolveRecipientTarget(fleet, catalog, raw, callerSessionId);
            if ("error" in res) {
              failed.push({ target: raw, error: res.error });
              continue;
            }
            addRecipient(res.recipient);
          }
        } else {
          const bScope = params.broadcast;
          if (bScope !== "repo" && bScope !== "machine") {
            return textError(
              `broadcast must be "repo" or "machine"; received ${JSON.stringify(bScope)}`,
            );
          }
          for (const session of fleet.listSessions(bScope, callerCwd)) {
            if (session.sessionId === callerSessionId) continue;
            addRecipient({ kind: "session", session });
          }
        }

        const recipients: Array<{
          target: string;
          messageId: number;
          state: string;
          status: string;
        }> = [];
        for (const recipient of resolvedRecipients) {
          const sent = enqueueTo(recipient, {
            subject: params.subject,
            body: params.body,
            deliver,
            abort,
          });
          if (sent.status === "rejected") {
            failed.push({
              target: sent.target,
              messageId: sent.messageId,
              error: sent.rejectionReason ?? "rejected",
            });
            continue;
          }
          recipients.push({
            target: sent.target,
            messageId: sent.messageId,
            state: sent.state,
            status: sent.status,
          });
        }

        const lines = [
          ...recipients.map(
            (r) =>
              `sent messageId=${r.messageId} target=${r.target} state=${r.state} status=${r.status}`,
          ),
          ...failed.map((f) => `failed target=${f.target}: ${f.error}`),
        ];
        return {
          content: [
            { type: "text", text: lines.length > 0 ? lines.join("\n") : "(no recipients matched)" },
          ],
          details: {
            action: "send",
            deliver,
            recipients,
            failed,
          },
          // specs/fleet-tool.md#result: only a call where every recipient failed is a tool error.
          ...(recipients.length === 0 && failed.length > 0 ? { isError: true } : {}),
        };
      }

      if (action === "query") {
        if (typeof params.body !== "string" || params.body.trim() === "") {
          return textError('body is required and must be a non-empty string for action "query"');
        }
        if (typeof params.target !== "string" || params.target.trim() === "") {
          return textError("target must be a non-empty string");
        }
        if (params.subject !== undefined && typeof params.subject !== "string") {
          return textError("subject must be a string when provided");
        }
        // specs/fleet-tool.md#plugin-target: refused before the address is looked up.
        if (isPluginAddress(params.target.trim())) {
          return textError(`plugin address "${params.target.trim()}" takes no queries`);
        }
        const resolved = fleet.resolveRecipient(params.target, callerSessionId);
        if ("error" in resolved) return textError(resolved.error);
        if (pluginSender !== undefined) {
          // specs/fleet-tool.md#plugin-caller: never a waited query; the reply goes to the plugin's inbox.
          const queued = fleet.enqueueQuery({
            senderSessionId: pluginSender,
            target: resolved.session,
            subject: params.subject,
            body: params.body,
          });
          const text = `Fleet query ${queued.messageId} enqueued to ${queued.target} (correlationId: ${queued.correlationId}, target state: ${queued.state}). The reply arrives in the inbox of ${pluginSender} with correlationId ${queued.correlationId}.`;
          return {
            content: [{ type: "text", text }],
            details: {
              action: "query",
              messageId: queued.messageId,
              correlationId: queued.correlationId,
              target: queued.target,
              state: queued.state,
            },
          };
        }
        if (identity === "child") {
          // A child session's query waits for the reply (specs/fleet-tool.md#waited-query).
          let waited: ReturnType<FleetCoordinator["queryAndWait"]>;
          try {
            waited = fleet.queryAndWait({
              senderSessionId: sender,
              cwd: callerCwd,
              target: resolved.session,
              subject: params.subject,
              body: params.body,
              signal,
            });
          } catch (error) {
            return textError(`Fleet query failed: ${errorMessage(error)}`);
          }
          const headline = `Fleet query ${waited.messageId} to ${waited.target}`;
          try {
            const reply = await waited.reply;
            return {
              content: [
                {
                  type: "text",
                  text: `${headline} answered (correlationId: ${waited.correlationId}).\n${reply}`,
                },
              ],
              details: {
                action: "query",
                messageId: waited.messageId,
                correlationId: waited.correlationId,
                target: waited.target,
                state: waited.state,
                reply,
              },
            };
          } catch (error) {
            return textError(`${headline} failed: ${errorMessage(error)}`);
          }
        }
        const queued = fleet.enqueueQuery({
          senderSessionId: sender,
          target: resolved.session,
          subject: params.subject,
          body: params.body,
        });
        const text = `Fleet query ${queued.messageId} enqueued to ${queued.target} (correlationId: ${queued.correlationId}, target state: ${queued.state}). Do not poll for the reply — the target will deliver a followUp reply quoting correlationId ${queued.correlationId} when its child session settles.`;
        return {
          content: [{ type: "text", text }],
          details: {
            action: "query",
            messageId: queued.messageId,
            correlationId: queued.correlationId,
            target: queued.target,
            state: queued.state,
          },
        };
      }

      if (typeof params.messageId !== "number" || !Number.isInteger(params.messageId)) {
        return textError('messageId is required and must be an integer for action "status"');
      }
      const status = fleet.getMessageStatus(sender, params.messageId);
      const parts = [`messageId=${status.messageId}`, `status=${status.status}`];
      if (status.target !== undefined) parts.push(`target=${status.target}`);
      if (status.deliveredAt !== undefined) parts.push(`deliveredAt=${status.deliveredAt}`);
      if (status.rejectionReason !== undefined) parts.push(`reason=${status.rejectionReason}`);
      return {
        content: [{ type: "text", text: parts.join(" ") }],
        details: {
          action: "status",
          ...status,
        },
      };
    },
  });
}

// specs/fleet-tool.md#inbox
function pluginInbox(fleet: FleetCoordinator, address: string): ToolResult {
  const messages = fleet.plugins.list(address);
  return {
    content: [{ type: "text", text: `${messages.length} unacknowledged messages for ${address}` }],
    details: { action: "inbox", address, messages },
  };
}

// specs/fleet-tool.md#inbox
function pluginAck(
  fleet: FleetCoordinator,
  address: string,
  messageIds: readonly number[] | undefined,
): ToolResult {
  if (
    !Array.isArray(messageIds) ||
    messageIds.length === 0 ||
    !messageIds.every((id) => Number.isInteger(id))
  ) {
    return textError(
      'messageIds is required and must be a non-empty array of integers for action "ack"',
    );
  }
  const { acked, ignored } = fleet.plugins.ack(address, messageIds);
  const ignoredText = ignored.length > 0 ? `; ignored ${ignored.join(", ")}` : "";
  return {
    content: [
      { type: "text", text: `acknowledged ${acked.length} messages for ${address}${ignoredText}` },
    ],
    details: { action: "ack", address, acked, ignored },
  };
}

// specs/agent-tool.md#tools: a child session's tool list carries Fleet when its parent has it.
export function makeChildFleetTool(
  fleet: FleetCoordinator,
  hostProvider: () => HostSession | undefined,
  catalog?: LivePluginCatalog | undefined,
): ToolDefinition {
  return makeFleetTool({ fleet, hostProvider, catalog });
}
