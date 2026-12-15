import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, safeName } from "./util.ts";

// specs/script-tool.md#tool-log

function toolLogPathFor(agentDir: string, taskId: string): string {
  return join(agentDir, `script-${safeName(taskId)}.jsonl`);
}

export interface LoggedOutcome {
  content: unknown;
  details?: unknown;
  isError: boolean;
}

export interface ToolLogOptions {
  agentDir: string;
  taskId: string;
  cwd: string;
  // specs/script-tool.md#tool-log
  source: string;
  runStart: () => number;
  reportFailure: (line: string) => void;
  onCreated?: ((path: string) => void) | undefined;
  now?: () => number;
}

const ABORTED_CONTENT = [{ type: "text", text: "aborted: the script run settled" }];

export class ScriptToolLog {
  readonly path: string;
  // specs/script-tool.md#tool-log
  calls = 0;
  private readonly options: ToolLogOptions;
  private state: "none" | "open" | "failed" = "none";
  private created = false;
  private entries = 0;
  private lastId: string | null = null;
  private readonly open = new Map<string, string>();

  constructor(options: ToolLogOptions) {
    this.options = options;
    this.path = toolLogPathFor(options.agentDir, options.taskId);
  }

  // specs/script-tool.md#tool-log
  get createdPath(): string | undefined {
    return this.created ? this.path : undefined;
  }

  // specs/script-tool.md#tool-log
  start(name: string, args: unknown): string {
    this.calls++;
    const callId = `call-${this.calls}`;
    this.open.set(callId, name);
    if (this.state === "none") this.create();
    this.append({
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name, arguments: args }],
    });
    return callId;
  }

  settle(callId: string, outcome: LoggedOutcome): void {
    const name = this.open.get(callId);
    if (name === undefined) return;
    this.open.delete(callId);
    this.append({
      role: "toolResult",
      toolCallId: callId,
      toolName: name,
      content: outcome.content,
      details: outcome.details,
      isError: outcome.isError,
    });
  }

  // specs/script-tool.md#tool-log
  abort(callId: string): void {
    this.settle(callId, { content: ABORTED_CONTENT, isError: true });
  }

  private timestamp(): string {
    return new Date(this.options.now?.() ?? Date.now()).toISOString();
  }

  private create(): void {
    const { agentDir, taskId, cwd, source, runStart } = this.options;
    const header = {
      type: "session",
      id: taskId,
      timestamp: new Date(runStart()).toISOString(),
      cwd,
    };
    try {
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(this.path, `${JSON.stringify(header)}\n`);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.created = true;
    this.state = "open";
    this.options.onCreated?.(this.path);
    this.append({ role: "user", content: source });
  }

  private append(message: Record<string, unknown>): void {
    if (this.state !== "open") return;
    const id = `entry-${this.entries + 1}`;
    const entry = {
      type: "message",
      id,
      parentId: this.lastId,
      timestamp: this.timestamp(),
      message,
    };
    try {
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.entries++;
    this.lastId = id;
  }

  private fail(error: unknown): void {
    this.state = "failed";
    this.options.reportFailure(`pi-dent: tool log write failed: ${errorMessage(error)}`);
  }
}
