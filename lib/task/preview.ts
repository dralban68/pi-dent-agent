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
 * `line` with `hint` in place of its own, when it is exactly a header line of a `bash` row for
 * `resultPath` (specs/task-tool.md#read); no other row kind and no other path qualifies.
 */
function ownHeaderLine(
  line: string,
  resultPath: string,
  taskId: string,
  hint: string | undefined,
): string | undefined {
  const named = `; full output: ${resultPath}. Search it with rg or read it`;
  const tail = [`${named}.]`, `${named}, or ${fullOutputHint(taskId)}.]`].find((one) =>
    line.endsWith(one),
  );
  if (tail === undefined) return;
  const head = line.slice(0, line.length - tail.length);
  if (!HEADER_FORMS.some((form) => form.test(head))) return;
  return `${head}${named}${hint === undefined ? "" : `, or ${hint}`}.]`;
}

/** Whether `line` is exactly a `--- tool calls` line of a `script` row for `taskId` (specs/script-tool.md#result-contract). */
function isOwnToolCallsLine(line: string, taskId: string): boolean {
  const tail = `; read it with SessionSearch, session ${taskId} ---`;
  return /^--- tool calls: \d+; log: ./.test(line) && line.endsWith(tail);
}

/**
 * The preview of a settled result that spilled (specs/task-tool.md#read): each line cut
 * to 120 characters, but a `bash` row's own header line and a `script` row's own tool-calls
 * line uncut, and no `Full output:` line when the preview already carries that header line. Both
 * lines that name the file carry the hint by one rule.
 */
export function previewSpill(
  text: string,
  row: { kind: TaskKind; taskId: string; orphan: boolean },
  resultPath: string,
  session: Parameters<typeof offeredHint>[0],
): string {
  const { kind, taskId } = row;
  const hinted = (kind === "bash" || kind === "script") && !row.orphan;
  const hint = hinted ? offeredHint(session, taskId) : undefined;
  let named = false;
  const show = (line: string): string => {
    const header = kind === "bash" ? ownHeaderLine(line, resultPath, taskId, hint) : undefined;
    if (header !== undefined) {
      named = true;
      return header;
    }
    return kind === "script" && isOwnToolCallsLine(line, taskId) ? line : line.slice(0, 120);
  };
  const lines = text.split("\n");
  const shown =
    lines.length <= 20
      ? lines.map(show)
      : [
          ...lines.slice(0, 10).map(show),
          `[... ${lines.length - 20} lines omitted ...]`,
          ...lines.slice(-10).map(show),
        ];
  if (named) return shown.join("\n");
  return [...shown, `Full output: ${withHint(resultPath, hint)}`].join("\n");
}
