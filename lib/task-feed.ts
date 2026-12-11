import type { TaskRegistry } from "./registry.ts";
import { collectAllTasks, flattenTree, TASK_WIDGET_ID } from "./task-widget.ts";
import { AgentTaskRow, shownLabel, toolCallsOf } from "./task-row.ts";
import { sortedTags } from "./task-tags.ts";
import type { UsageSum } from "./usage.ts";

/**
 * Task feed (specs/task.md#task-feed): the whole task tree, settled rows included, as one
 * JSON widget line for an RPC client, in the task browser's order with no limit; the feed is
 * set on registry changes only, never on a timer.
 */

/** One `<task>` of the feed (specs/task.md#task-feed). */
export interface TaskFeedTask {
  taskId: string;
  depth: number;
  kind: string;
  background: boolean;
  status: string;
  orphan: boolean;
  startedAt: number;
  settledAt?: number;
  detail: string;
  label: string;
  usage?: UsageSum;
  /** Absent for a `bash` row and a rebuilt row, which has none; never 0 in their place. */
  toolCalls?: number;
  /** The row's tags, keys in ascending code-unit order; absent when the row has none. */
  tags?: Record<string, string>;
}

/** The task feed's `<task>` objects, one per member of the task tree (specs/task.md#task-feed). */
export function taskFeedTasks(registry: TaskRegistry): TaskFeedTask[] {
  return flattenTree(collectAllTasks(registry)).map(({ row, depth }) => {
    const toolCalls = toolCallsOf(row);
    return {
      taskId: row.taskId,
      depth,
      kind: row.kind,
      background: row.background,
      status: row.status,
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

/** The host surface the feed needs: set a widget's lines, or clear it with `undefined`. */
export interface FeedWidgetHost {
  setWidget(key: string, lines: string[] | undefined): void;
}

export interface FeedHandle {
  stop(): void;
}

/**
 * Starts the task feed for `registry` (specs/task.md#task-feed). It sets `pi-dent-tasks` to the
 * JSON line when the text changes, clears it when the content is empty, and clears it on
 * `stop`. Failures are silent and leave the widget as it is.
 */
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
    } catch {
      // A failed feed reports nothing and leaves the widget as it is.
    }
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
        // The UI may already be gone at shutdown.
      }
    },
  };
}
