import { basename, isAbsolute } from "node:path";
import { mayBeFile, realPath } from "../fs-probe.ts";
import { AgentTaskRow, type TaskRegistry } from "../registry.ts";
import { hostTagsOfCall, inTaskScope } from "../task-tags.ts";

/** The task rows a `resume` value names, and the text of one that names none (specs/agent-tool.md#resume). */

const TASK_ID = /^[0-9a-f]{8}$/;
const STEM_TASK_ID = /-([0-9a-f]{8})$/;
/** specs/agent-tool.md#resume */
const RESUMABLE_LIST_CAP = 5;
const RESUMABLE_SUMMARY_MAX = 60;

type ResumableRow = AgentTaskRow & { sessionPath: string };

function isResumableRow(row: unknown): row is ResumableRow {
  return row instanceof AgentTaskRow && row.sessionPath !== undefined;
}

/** The registry and the `Agent` call whose task scope limits what `resume` names (specs/task-registry.md#tags). */
interface ResumeScope {
  registry: TaskRegistry;
  toolCallId: string;
}

function agentRowWithSession(scope: ResumeScope, taskId: string): ResumableRow | undefined {
  const row = scope.registry.get(taskId);
  return isResumableRow(row) && inTaskScope(scope.toolCallId, row.tags) ? row : undefined;
}

/**
 * specs/agent-tool.md#resume
 */
function resolveResumeRow(scope: ResumeScope, value: string): ResumableRow | undefined {
  if (TASK_ID.test(value)) return agentRowWithSession(scope, value);
  const taskId = STEM_TASK_ID.exec(value)?.[1];
  if (taskId === undefined) return undefined;
  const row = agentRowWithSession(scope, taskId);
  return row !== undefined && basename(row.sessionPath, ".jsonl") === value ? row : undefined;
}

/** specs/agent-tool.md#resume */
export function unresolvedResumeText(scope: ResumeScope, value: string): string {
  const scoped = hostTagsOfCall(scope.toolCallId) !== undefined;
  const head = scoped
    ? `resume must name an agent task this plugin started, by task ID or absolute session file path; received ${JSON.stringify(value)}.`
    : `resume must be an absolute path to an Agent session file or the task ID of an agent task of this session; received ${JSON.stringify(value)}.`;
  // specs/agent-tool.md#resume
  const rows = scope.registry
    .list()
    .map((row, index) => ({ row, index }))
    .filter(
      (entry): entry is { row: ResumableRow; index: number } =>
        isResumableRow(entry.row) &&
        inTaskScope(scope.toolCallId, entry.row.tags) &&
        entry.row.status !== "running" &&
        mayBeFile(entry.row.sessionPath),
    )
    .toSorted((a, b) => b.row.startedAt - a.row.startedAt || b.index - a.index);
  const seen = new Set<string>();
  const resumable: ResumableRow[] = [];
  for (const { row } of rows) {
    const file = realPath(row.sessionPath);
    if (seen.has(file)) continue;
    seen.add(file);
    resumable.push(row);
  }
  if (resumable.length === 0) {
    return `${head}\nThis ${scoped ? "plugin" : "session"} has no resumable agent tasks.`;
  }
  const lines = resumable.slice(0, RESUMABLE_LIST_CAP).map((row) => {
    const first = (row.task ?? "").split("\n", 1)[0] ?? "";
    const summary =
      first === ""
        ? "task"
        : first.length > RESUMABLE_SUMMARY_MAX
          ? `${first.slice(0, RESUMABLE_SUMMARY_MAX)}…`
          : first;
    return `- ${row.taskId} · ${row.agent ?? "dynamic"} · ${summary}`;
  });
  const left = resumable.length - RESUMABLE_LIST_CAP;
  if (left > 0) {
    lines.push(`(${left} more not listed; only the ${RESUMABLE_LIST_CAP} newest are listed)`);
  }
  return `${head}\nResumable agent tasks, newest first:\n${lines.join("\n")}`;
}

/** What a `resume` continues: a session file, and the row naming it (specs/agent-tool.md#resume). */
interface ResumeTarget {
  path: string;
  row?: ResumableRow;
}

/**
 * The session file a `resume` value names, undefined when it names none the call may continue
 * (specs/agent-tool.md#resume). Why: a scoped call gets the real path it was checked by, so a
 * symbolic link changed during a later wait cannot lead to another plugin's session.
 */
export function resumeTarget(scope: ResumeScope, value: string): ResumeTarget | undefined {
  const scoped = hostTagsOfCall(scope.toolCallId) !== undefined;
  if (!isAbsolute(value)) {
    const row = resolveResumeRow(scope, value);
    if (row === undefined) return undefined;
    return { path: scoped ? realPath(row.sessionPath) : row.sessionPath, row };
  }
  if (!scoped) return { path: value };
  const path = realPath(value);
  const row = scope.registry
    .list()
    .filter(isResumableRow)
    .findLast(
      (candidate) =>
        inTaskScope(scope.toolCallId, candidate.tags) && realPath(candidate.sessionPath) === path,
    );
  return row === undefined ? undefined : { path, row };
}
