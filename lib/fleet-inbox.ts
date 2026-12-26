import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

/**
 * The rows to and from a plugin address in the local session store (specs/session-store.md#messages,
 * specs/fleet-tool.md#plugin-address): stored for the address's inbox, never delivered to a session.
 */

export interface PluginInboxMessage {
  messageId: number;
  from: string;
  subject?: string | undefined;
  body: string;
  at: number;
  correlationId?: string | undefined;
}

/** The envelope text of a message (specs/fleet-tool.md#delivery-modes). */
export function formatEnvelope(
  senderSessionId: string,
  subject: string | null | undefined,
  body: string,
): string {
  const header = subject
    ? `[Fleet from ${senderSessionId} — ${subject}]`
    : `[Fleet from ${senderSessionId}]`;
  return `${header}\n${body}`;
}

function textColumn(row: Record<string, SQLOutputValue>, column: string): string {
  const value = row[column];
  return typeof value === "string" ? value : "";
}

function numberColumn(row: Record<string, SQLOutputValue>, column: string): number {
  const value = row[column];
  return typeof value === "number" ? value : 0;
}

export class PluginInboxStore {
  readonly db: DatabaseSync;
  // Why: the store's own write transaction, so a row and its acknowledgement commit like the others.
  readonly transact: <T>(write: () => T) => T;

  constructor(db: DatabaseSync, transact: <T>(write: () => T) => T) {
    this.db = db;
    this.transact = transact;
  }

  enqueueSend(input: {
    senderSessionId: string;
    address: string;
    bootId: string;
    subject?: string | undefined;
    body: string;
    deliver: "steer" | "followUp";
    abort: boolean;
  }): { messageId: number; target: string; state: "inbox"; status: "pending" } {
    const messageId = this.insertRow({
      senderSessionId: input.senderSessionId,
      targetSessionId: input.address,
      bootId: input.bootId,
      subject: input.subject,
      body: input.body,
      deliver: input.deliver,
      abort: input.abort,
      correlationId: null,
    });
    return { messageId, target: input.address, state: "inbox", status: "pending" };
  }

  /** Stores a row whose target is a plugin address: a send, or the reply to a plugin's query (specs/fleet-tool.md#plugin-caller). */
  insertRow(input: {
    senderSessionId: string;
    targetSessionId: string;
    bootId: string;
    subject?: string | undefined;
    body: string;
    deliver: "steer" | "followUp";
    abort: boolean;
    correlationId: string | null;
  }): number {
    // specs/session-store.md#messages: the envelope is rendered at enqueue, unless the body is a command.
    const deliverText = input.body.startsWith("/")
      ? null
      : formatEnvelope(input.senderSessionId, input.subject, input.body);
    return this.transact(() => {
      const result = this.db
        .prepare(
          `INSERT INTO fleet_messages
				 (sender_session_id, target_session_id, boot_id, kind, subject, body, deliver, abort, correlation_id, status, rejection_reason, created_at, delivered_at, deliver_text)
				 VALUES (?, ?, ?, 'send', ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?)`,
        )
        .run(
          input.senderSessionId,
          input.targetSessionId,
          input.bootId,
          input.subject ?? null,
          input.body,
          input.deliver,
          input.abort ? 1 : 0,
          input.correlationId,
          Date.now(),
          deliverText,
        );
      return Number(result.lastInsertRowid);
    });
  }

  /** The reply to a plugin's query: a row to the plugin's address (specs/fleet-tool.md#plugin-caller). */
  reply(
    query: { sender_session_id: string; boot_id: string; subject: string | null },
    from: string,
    correlationId: string,
    text: string,
  ): void {
    this.insertRow({
      senderSessionId: from,
      targetSessionId: query.sender_session_id,
      bootId: query.boot_id,
      subject: query.subject ? `Re: ${query.subject}` : `Query reply ${correlationId}`,
      body: text,
      deliver: "followUp",
      abort: false,
      correlationId,
    });
  }

  /** Whether a plugin address is known: it has sent a stored message (specs/fleet-tool.md#plugin-target). */
  hasSent(address: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS present FROM fleet_messages WHERE sender_session_id = ? LIMIT 1")
        .get(address) !== undefined
    );
  }

  /** The pending messages for the address, in ascending messageId order, changing none (specs/fleet-tool.md#inbox). */
  list(address: string): PluginInboxMessage[] {
    const rows = this.db
      .prepare(
        "SELECT message_id, sender_session_id, subject, body, created_at, correlation_id FROM fleet_messages WHERE target_session_id = ? AND status = 'pending' ORDER BY message_id ASC",
      )
      .all(address);
    return rows.map((row) => {
      const subject = row.subject;
      const correlationId = row.correlation_id;
      return {
        messageId: numberColumn(row, "message_id"),
        from: textColumn(row, "sender_session_id"),
        ...(typeof subject === "string" ? { subject } : {}),
        body: textColumn(row, "body"),
        at: numberColumn(row, "created_at"),
        ...(typeof correlationId === "string" ? { correlationId } : {}),
      };
    });
  }

  /**
   * Marks each listed message that is pending for the address delivered, in one transaction
   * (specs/fleet-tool.md#inbox). Repeated IDs count once, in first-occurrence order.
   */
  ack(address: string, messageIds: readonly number[]): { acked: number[]; ignored: number[] } {
    return this.transact(() => {
      const acked: number[] = [];
      const ignored: number[] = [];
      for (const messageId of new Set(messageIds)) {
        const res = this.db
          .prepare(
            "UPDATE fleet_messages SET status = 'delivered', delivered_at = ? WHERE message_id = ? AND target_session_id = ? AND status = 'pending'",
          )
          .run(Date.now(), messageId, address);
        (Number(res.changes) > 0 ? acked : ignored).push(messageId);
      }
      return { acked, ignored };
    });
  }
}
