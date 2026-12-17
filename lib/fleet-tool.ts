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
  removeFleetAttachments,
  shareFleetAttachments,
  type FleetAttachmentShare,
} from "./fleet-attachments.ts";
import { fleetPromptTexts } from "./fleet-texts.ts";
import { textError } from "./tool-common.ts";
import { errorMessage } from "./util.ts";

/**
 * The Fleet tool (specs/fleet-tool.md): parameter schema, registration and
 * execution-time validation.
 */

export const fleetParameterSchema = Type.Object(
  {
    action: StringEnum(["list", "send", "query", "status"] as const, {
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
    attachments: Type.Optional(
      Type.Array(Type.String(), {
        minItems: 1,
        description:
          "For send and query: files shared with the recipients, each a path, relative to the invoking session's cwd unless absolute; Fleet copies them and lists the copies' paths in the message.",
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
    "attachments",
    "target",
    "targets",
    "broadcast",
    "deliver",
    "abort",
  ]),
  query: new Set(["action", "subject", "body", "attachments", "target"]),
  status: new Set(["action", "messageId"]),
};

export interface FleetToolDeps {
  fleet: FleetCoordinator;
  hostProvider: () => HostSession | undefined;
  // specs/agent-tool.md#child-session: the invoking session's environment overrides, as Bash sees them.
  extraEnv?: () => Record<string, string> | undefined;
}

// specs/fleet-tool.md#attachments
async function withoutAttachmentCopies(folder: string | undefined, text: string): Promise<string> {
  if (folder === undefined) return text;
  const failure = await removeFleetAttachments(folder);
  return failure === undefined ? text : `${text}\n${failure}`;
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
      _toolCallId: string,
      params: FleetToolParams,
      signal: AbortSignal | undefined,
      _onUpdate,
      ctx,
    ): Promise<ToolResult> {
      const { fleet } = deps;
      const action = params.action;
      const allowed = typeof action === "string" ? FLEET_ALLOWED_FIELDS[action] : undefined;
      if (!allowed) {
        return textError(
          `action must be one of "list", "send", "query", or "status"; received ${JSON.stringify(action)}`,
        );
      }
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && !allowed.has(key)) {
          return textError(`field "${key}" is not valid for action "${action}"`);
        }
      }

      const host = deps.hostProvider();
      const callerSessionId = ctx?.sessionManager?.getSessionId?.() ?? host?.sessionId();
      const callerCwd = ctx?.cwd ?? host?.cwd() ?? process.cwd();
      const shareAttachments = (body: string, copy: boolean) =>
        shareFleetAttachments({
          entries: params.attachments,
          body,
          cwd: callerCwd,
          env: deps.extraEnv?.(),
          copy,
        });
      if (!callerSessionId && (action !== "list" || params.scope === "children")) {
        return textError(`no session ID for Fleet action "${action}"`);
      }
      // specs/session-store.md#membership-lifecycle and specs/fleet-tool.md#parameter-schema:
      // the caller's identity decides what it may do; a child session's query waits for the reply
      // (specs/fleet-tool.md#waited-query).
      const identity = fleet.classifyCaller(callerSessionId);
      if (action !== "list" && identity === "foreign") {
        return textError(`no live session identity for Fleet action "${action}"`);
      }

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

      if (action === "send") {
        if (typeof params.body !== "string" || params.body.trim() === "") {
          return textError('body is required and must be a non-empty string for action "send"');
        }
        // specs/fleet-tool.md#attachments
        if (params.attachments !== undefined && params.body.startsWith("/")) {
          return textError("attachments are not valid with a slash-command body");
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
          const resolved = fleet.resolveRecipient(params.target, callerSessionId);
          if ("error" in resolved) return textError(resolved.error);
          let unicast: FleetAttachmentShare;
          if (params.attachments === undefined) {
            unicast = { ok: true, body: params.body };
          } else {
            unicast = await shareAttachments(params.body, true);
          }
          if (!unicast.ok) return textError(unicast.error);
          const sent = fleet.enqueueSend({
            senderSessionId: callerSessionId,
            target: resolved.session,
            subject: params.subject,
            body: unicast.body,
            deliver,
            abort,
          });
          let text =
            sent.status === "rejected"
              ? `Fleet send to ${sent.target} rejected (messageId ${sent.messageId}): ${sent.rejectionReason ?? "rejected"}`
              : `Fleet message ${sent.messageId} (${sent.status}) to ${sent.target} (target state: ${sent.state}, deliver: ${deliver}). Do not resend — poll Fleet status with messageId ${sent.messageId}.`;
          if (sent.status === "rejected") {
            text = await withoutAttachmentCopies(unicast.folder, text);
          }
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

        const resolvedRecipients: FleetSessionRecord[] = [];
        const seenSessionIds = new Set<string>();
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
            const res = fleet.resolveRecipient(raw, callerSessionId);
            if ("error" in res) {
              failed.push({ target: raw, error: res.error });
              continue;
            }
            if (!seenSessionIds.has(res.session.sessionId)) {
              seenSessionIds.add(res.session.sessionId);
              resolvedRecipients.push(res.session);
            }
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
            if (!seenSessionIds.has(session.sessionId)) {
              seenSessionIds.add(session.sessionId);
              resolvedRecipients.push(session);
            }
          }
        }

        const recipients: Array<{
          target: string;
          messageId: number;
          state: string;
          status: string;
        }> = [];
        // specs/fleet-tool.md#attachments: one copy set serves every recipient.
        let copied: FleetAttachmentShare;
        if (params.attachments === undefined) {
          copied = { ok: true, body: params.body };
        } else {
          copied = await shareAttachments(params.body, resolvedRecipients.length > 0);
        }
        if (!copied.ok) return textError(copied.error);
        for (const recipient of resolvedRecipients) {
          const sent = fleet.enqueueSend({
            senderSessionId: callerSessionId,
            target: recipient,
            subject: params.subject,
            body: copied.body,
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
        let text = lines.length > 0 ? lines.join("\n") : "(no recipients matched)";
        if (recipients.length === 0) {
          text = await withoutAttachmentCopies(copied.folder, text);
        }
        return {
          content: [{ type: "text", text }],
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
        const resolved = fleet.resolveRecipient(params.target, callerSessionId);
        if ("error" in resolved) return textError(resolved.error);
        let shared: FleetAttachmentShare;
        if (params.attachments === undefined) {
          shared = { ok: true, body: params.body };
        } else {
          shared = await shareAttachments(params.body, true);
        }
        if (!shared.ok) return textError(shared.error);
        if (identity === "child") {
          // A child session's query waits for the reply (specs/fleet-tool.md#waited-query).
          let waited: ReturnType<FleetCoordinator["queryAndWait"]>;
          try {
            waited = fleet.queryAndWait({
              senderSessionId: callerSessionId,
              cwd: callerCwd,
              target: resolved.session,
              subject: params.subject,
              body: shared.body,
              signal,
            });
          } catch (error) {
            return textError(
              await withoutAttachmentCopies(
                shared.folder,
                `Fleet query failed: ${errorMessage(error)}`,
              ),
            );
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
            const failure = `${headline} failed: ${errorMessage(error)}`;
            if (waited.status === "rejected") {
              return textError(await withoutAttachmentCopies(shared.folder, failure));
            }
            return textError(failure);
          }
        }
        const queued = fleet.enqueueQuery({
          senderSessionId: callerSessionId,
          target: resolved.session,
          subject: params.subject,
          body: shared.body,
        });
        let text = `Fleet query ${queued.messageId} enqueued to ${queued.target} (correlationId: ${queued.correlationId}, target state: ${queued.state}). Do not poll for the reply — the target will deliver a followUp reply quoting correlationId ${queued.correlationId} when its child session settles.`;
        if (queued.status === "rejected") {
          text = await withoutAttachmentCopies(shared.folder, text);
        }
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
      const status = fleet.getMessageStatus(callerSessionId, params.messageId);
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

// specs/agent-tool.md#tools: a child session's tool list carries Fleet when its parent has it.
export function makeChildFleetTool(
  fleet: FleetCoordinator,
  hostProvider: () => HostSession | undefined,
  extraEnv: () => Record<string, string> | undefined,
): ToolDefinition {
  return makeFleetTool({ fleet, hostProvider, extraEnv });
}
