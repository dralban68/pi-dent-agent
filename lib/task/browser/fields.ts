import { localStampIn } from "../../billing-text.ts";
import type { BrowserTheme } from "../../task-browser.ts";
import {
  type AgentTaskRow,
  ExtensionTaskRow,
  plainText,
  shownLabel,
  type TaskCounts,
  type TaskRow,
} from "../../task-row.ts";
import { formatUsage } from "../../usage.ts";
import { shortenSessionDir } from "../../util.ts";

/**
 * The `<name>: <value>` lines of the task browser's details sections: the `Agent` section
 * (specs/task-browser.md#agent-details) and the `Script`, `Bash`, and `Extension` sections
 * (specs/task-browser.md#script-bash), shared with the task detail feed (specs/task.md#task-detail-feed).
 */

/** `<datetime>` per specs/task-browser.md#common-rendering: `YYYY-MM-DD HH:MM:SS` in the local zone. */
function dateTime(ms: number, zone: string): string {
  const stamp = localStampIn(ms, zone);
  return `${stamp.slice(0, 10)} ${stamp.slice(11, 19)}`;
}

function deliveryValue(row: TaskRow, theme: BrowserTheme): string {
  return `${row.delivery}${row.orphan ? ` · ${theme.fg("warning", "orphan")}` : ""}`;
}

/** A row value stripped of escapes and control characters, the agent directory as `$PI_DENT_SESSION_DIR` (specs/agent-tool.md#child-session). */
export const shownPath = (path: string): string => shortenSessionDir(plainText(path));

/** One `<name>: <value>` line of a details section (specs/task-browser.md#agent-details, specs/task-browser.md#script-bash). */
export interface DetailField {
  name: string;
  value: string;
}

export const fieldLine = (field: DetailField): string => `${field.name}: ${field.value}`;

/** The `Agent` section fields of specs/task-browser.md#agent-details, absent values omitted. */
export function agentFields(row: AgentTaskRow, theme: BrowserTheme, zone: string): DetailField[] {
  const fields: DetailField[] = [];
  if (row.agent !== undefined) fields.push({ name: "agent", value: plainText(row.agent) });
  if (row.model !== undefined) fields.push({ name: "model", value: plainText(row.model) });
  fields.push({ name: "delivery", value: deliveryValue(row, theme) });
  fields.push({ name: "started", value: dateTime(row.startedAt, zone) });
  if (row.settledAt !== undefined)
    fields.push({ name: "settled", value: dateTime(row.settledAt, zone) });
  if (row.usage !== undefined) fields.push({ name: "usage", value: formatUsage(row.usage) });
  if (row.sessionPath !== undefined)
    fields.push({ name: "session", value: shownPath(row.sessionPath) });
  if (row.resultPath !== undefined)
    fields.push({ name: "result", value: shownPath(row.resultPath) });
  return fields;
}

/** `<counts>` of specs/task-browser.md#script-bash: each count as `<name> <value>`, in key order, joined by ` · `. */
function countsValue(counts: TaskCounts): string {
  return Object.entries(counts)
    .map(([name, value]) => `${plainText(name)} ${String(value)}`)
    .join(" · ");
}

/** The `extension`, `key`, and `counts` lines of an `extension` row (specs/task-browser.md#script-bash), absent fields omitted. */
function extensionFields(row: ExtensionTaskRow): DetailField[] {
  const fields: DetailField[] = [{ name: "extension", value: plainText(row.extension) }];
  if (row.key !== undefined) fields.push({ name: "key", value: plainText(row.key) });
  if (row.counts !== undefined) fields.push({ name: "counts", value: countsValue(row.counts) });
  return fields;
}

/** The section fields of specs/task-browser.md#script-bash, shared by `script`, `bash`, and `extension` rows. */
export function scriptFields(row: TaskRow, theme: BrowserTheme, zone: string): DetailField[] {
  const fields: DetailField[] = [
    { name: "label", value: shownLabel(row.label) },
    ...(row instanceof ExtensionTaskRow ? extensionFields(row) : []),
    { name: "delivery", value: deliveryValue(row, theme) },
    { name: "started", value: dateTime(row.startedAt, zone) },
  ];
  if (row.settledAt !== undefined)
    fields.push({ name: "settled", value: dateTime(row.settledAt, zone) });
  if (row.resultPath !== undefined)
    fields.push({ name: "result", value: shownPath(row.resultPath) });
  return fields;
}
