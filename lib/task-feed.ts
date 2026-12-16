import type { TaskRegistry } from "./registry.ts";
import { collectAllTasks, flattenTree, TASK_WIDGET_ID } from "./task-widget.ts";
import { AgentTaskRow, shownLabel, toolCallsOf } from "./task-row.ts";
import { sortedTags } from "./task-tags.ts";
import type { UsageSum } from "./usage.ts";

// specs/task.md#task-feed

export interface TaskFeedTask {
  taskId: string;
  depth: number;
  kind: string;
  background: boolean;
  status: string;
  consumed: boolean;
  orphan: boolean;
  startedAt: number;
  settledAt?: number;
  detail: string;
  label: string;
  usage?: UsageSum;
  toolCalls?: number;
  tags?: Record<string, string>;
}

// specs/task.md#task-feed
export function taskFeedTasks(registry: TaskRegistry): TaskFeedTask[] {
  return flattenTree(collectAllTasks(registry)).map(({ row, depth }) => {
    const toolCalls = toolCallsOf(row);
    return {
      taskId: row.taskId,
      depth,
      kind: row.kind,
      background: row.background,
      status: row.status,
      consumed: row.consumed,
      orphan: row.orphan,
      startedAt: row.startedAt,
      ...(row.settledAt === undefined ? {} : { settledAt: row.settledAt }),
      detail: row.displayDetail(),
      label: shownLabel(row.label),
      ...(row instanceof AgentTaskRow && row.usage !== undefined
        ? { usage: { ...row.usage } }
        : {}),
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(Object.keys(row.tags).length === 0 ? {} : { tags: sortedTags(row.tags) }),
    };
  });
}

export interface FeedWidgetHost {
  setWidget(key: string, lines: string[] | undefined): void;
}

export interface FeedHandle {
  stop(): void;
}

// specs/task.md#task-feed
export function startTaskFeed(registry: TaskRegistry, host: FeedWidgetHost): FeedHandle {
  let last: string | undefined;
  let stopped = false;

  const sync = (): void => {
    if (stopped) return;
    try {
      const tasks = taskFeedTasks(registry);
      if (tasks.length === 0) {
        if (last === undefined) return;
        host.setWidget(TASK_WIDGET_ID, undefined);
        last = undefined;
        return;
      }
      const text = JSON.stringify({ piDent: "tasks/2", tasks });
      if (text === last) return;
      host.setWidget(TASK_WIDGET_ID, [text]);
      last = text;
      // ast-grep-ignore: no-empty-catch -- specs/task.md#task-feed
    } catch {}
  };

  const unsubscribe = registry.subscribe(sync);
  sync();

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      if (last === undefined) return;
      last = undefined;
      try {
        host.setWidget(TASK_WIDGET_ID, undefined);
        // ast-grep-ignore: no-empty-catch -- teardown: widget clear at session shutdown
      } catch {
        // Why: the UI may already be gone at shutdown.
      }
    },
  };
}
