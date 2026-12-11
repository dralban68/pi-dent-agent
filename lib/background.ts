import type { ToolResult } from "./engine.ts";
import type { HostSession } from "./host.ts";
import type { TaskRegistry, TaskRow } from "./registry.ts";
import type { SettleStatus } from "./task-row.ts";
import { settleBackgroundFailure } from "./tool-common.ts";

/** The foreground result of a settled run: its text, its details, and `isError` when the run failed. */
export function settledResult(
  text: string,
  details: Record<string, unknown>,
  isError: boolean,
): ToolResult {
  return { content: [{ type: "text", text }], details, ...(isError ? { isError: true } : {}) };
}

/** Settle a finished run's row with its status, result text and output path. */
export function settleRunRow(
  registry: TaskRegistry,
  row: TaskRow,
  status: SettleStatus,
  result: string,
  resultPath: string,
): void {
  registry.settle(row, { status, result, resultPath });
}

/** The dependencies the Bash and Script tools share: the registry, the host and the call's environment. */
export interface BackgroundToolDeps {
  registry: () => TaskRegistry;
  hostProvider: () => HostSession | undefined;
  cohortFor: (toolCallId: string) => string;
  /**
   * The agent directory of the session that invokes the task (specs/agent-tool.md#child-session); the output file goes under its `output/` (specs/script-tool.md#timeout-delivery).
   */
  agentDir: (host: HostSession) => string;
  /** Extra environment variables for the run, merged over the base environment (never mutating it). */
  extraEnv?: () => Record<string, string> | undefined;
}

/**
 * Settle a background run with `settle` once `promise` resolves; a failure settles the row as failed,
 * so no rejection escapes.
 */
export function settleInBackground<T>(
  promise: Promise<T>,
  registry: TaskRegistry,
  row: TaskRow,
  tool: "Bash" | "Script",
  settle: (outcome: T) => void,
): void {
  void promise.then(settle).catch((error: unknown) => {
    // No unhandled rejection from a background run.
    settleBackgroundFailure(registry, row, tool, error);
  });
}
