/** The preview `Task` `read` gives of a settled result kept in a file (specs/task-tool.md#read). */

import { fullOutputHint, offeredHint, withHint } from "../output-file.ts";
import type { TaskKind } from "../task-row.ts";

/** The header forms of a Bash excerpt, up to its path (specs/bash-tool.md#output-capture). */
const HEADER_FORMS = [
  /^\[Lines 1–\d+ of \d+ not shown$/,
  /^\[Line 1 of \d+ not shown$/,
  /^\[The output's end is shown \(\d+ lines?, \d+ bytes\), long lines cut to their last 500 characters$/,
  /^\[Lines 1–\d+ of \d+ not shown, long lines cut to their last 500 characters$/,
  /^\[Line 1 of \d+ not shown, long lines cut to their last 500 characters$/,
];

/**
 * Whether `line` is exactly a header line of a `bash` row for `resultPath`
 * (specs/task-tool.md#read); no other row kind and no other path qualifies.
 */
function isOwnHeaderLine(line: string, resultPath: string, taskId: string): boolean {
  const named = `; full output: ${resultPath}. Search it with rg or read it`;
  const tail = [`${named}.]`, `${named}, or ${fullOutputHint(taskId)}.]`].find((one) =>
    line.endsWith(one),
  );
  if (tail === undefined) return false;
  const head = line.slice(0, line.length - tail.length);
  return HEADER_FORMS.some((form) => form.test(head));
}

/** Whether `line` is exactly a `--- tool calls` line of a `script` row for `taskId` (specs/script-tool.md#result-contract). */
function isOwnToolCallsLine(line: string, taskId: string): boolean {
  const tail = `; read it with SessionSearch, session ${taskId} ---`;
  return /^--- tool calls: \d+; log: ./.test(line) && line.endsWith(tail);
}

/**
 * The preview of a settled result that spilled (specs/task-tool.md#read): each line cut
 * to 120 characters, but a `bash` row's own header line and a `script` row's own tool-calls
 * line kept whole, and no `Full output:` line when the preview already carries that header line.
 */
export function previewSpill(
  text: string,
  row: { kind: TaskKind; taskId: string; orphan: boolean },
  resultPath: string,
  session: Parameters<typeof offeredHint>[0],
): string {
  const { kind, taskId } = row;
  const header = (line: string) => kind === "bash" && isOwnHeaderLine(line, resultPath, taskId);
  const whole = (line: string) =>
    header(line) || (kind === "script" && isOwnToolCallsLine(line, taskId));
  const truncate = (line: string) =>
    line.length > 120 && !whole(line) ? line.slice(0, 120) : line;
  const lines = text.split("\n");
  const shown =
    lines.length <= 20
      ? lines.map(truncate)
      : [
          ...lines.slice(0, 10).map(truncate),
          `[... ${lines.length - 20} lines omitted ...]`,
          ...lines.slice(-10).map(truncate),
        ];
  if (shown.some(header)) return shown.join("\n");
  const hinted = (kind === "bash" || kind === "script") && !row.orphan;
  const hint = hinted ? offeredHint(session, taskId) : undefined;
  return [...shown, `Full output: ${withHint(resultPath, hint)}`].join("\n");
}
