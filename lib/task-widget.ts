import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { AgentTaskRow, type TaskRegistry, type TaskRow } from "./registry.ts";
import { identityPaint, type TaskPaint } from "./task-row.ts";

export { formatElapsed, type TaskPaint } from "./task-row.ts";

/** specs/task.md#task-tree-widget */

export const TASK_WIDGET_ID = "pi-dent-tasks";

/** specs/task.md#task-tree, specs/task.md#task-tree-widget; siblings are displayed nodes only. */
export interface TaskTreeNode {
  row: TaskRow;
  children: TaskTreeNode[];
}

const childRows = (row: TaskRow): TaskRow[] =>
  row instanceof AgentTaskRow && row.children ? row.children.list() : [];

/** specs/task.md#task-tree-widget */
const displayed = (row: TaskRow): boolean =>
  row.status === "running" || (row.status === "interrupted" && !row.consumed);

const running = (row: TaskRow): boolean => row.status === "running";

const everything = (): boolean => true;

/** specs/task.md#task-tree */
function walkTaskTree(rows: readonly TaskRow[], keep: (row: TaskRow) => boolean): TaskTreeNode[] {
  const nodes: TaskTreeNode[] = [];
  for (const row of rows) {
    const children = walkTaskTree(childRows(row), keep);
    if (keep(row)) nodes.push({ row, children });
    else nodes.push(...children);
  }
  return nodes;
}

/** specs/task.md#task-tree, specs/task.md#task-tree-widget */
export function collectTaskTree(registry: TaskRegistry): TaskTreeNode[] {
  return walkTaskTree(registry.list(), displayed);
}

/** specs/task.md#task-tree-widget */
function hasDisplayedTask(registry: TaskRegistry): boolean {
  return collectTaskTree(registry).length > 0;
}

/** specs/task.md#task-tree-widget */
export function hasRunningTask(registry: TaskRegistry): boolean {
  return walkTaskTree(registry.list(), running).length > 0;
}

/** specs/task.md#task-tree-widget, specs/task.md#task-feed */
export function flattenTree(
  roots: TaskTreeNode[],
): Array<{ row: TaskRow; prefix: string; depth: number }> {
  const out: Array<{ row: TaskRow; prefix: string; depth: number }> = [];
  const draw = (nodes: TaskTreeNode[], depth: number, columns?: string): void => {
    nodes.forEach((node, i) => {
      const later = i < nodes.length - 1;
      out.push({
        row: node.row,
        prefix: columns === undefined ? "" : `${columns}${later ? "├─ " : "└─ "}`,
        depth,
      });
      draw(
        node.children,
        depth + 1,
        columns === undefined ? "" : `${columns}${later ? "│  " : "   "}`,
      );
    });
  };
  draw(roots, 0);
  return out;
}

/** specs/task-browser.md#list-page */
export function collectAllTasks(registry: TaskRegistry): TaskTreeNode[] {
  return walkTaskTree(registry.list(), everything);
}

/** specs/task-browser.md#list-page */
export function collectRunningTasks(registry: TaskRegistry): TaskTreeNode[] {
  return walkTaskTree(registry.list(), running);
}

const MAX_LINES = 10;

/** specs/task.md#task-tree-widget */
export function renderTaskTree(
  roots: TaskTreeNode[],
  now: number,
  width: number,
  paint: TaskPaint = identityPaint,
): string[] | undefined {
  if (roots.length === 0) return undefined;
  const lines = flattenTree(roots).map(({ row, prefix }) =>
    truncateToWidth(`${prefix}${row.renderLine(now, paint)}`, width),
  );
  if (lines.length > MAX_LINES) {
    const shown = lines.slice(0, MAX_LINES - 1);
    shown.push(truncateToWidth(`… ${lines.length - shown.length} more`, width));
    return shown;
  }
  return lines;
}

interface TaskWidgetTui {
  requestRender(): void;
}

export type TaskWidgetFactory = (tui: TaskWidgetTui, paint: TaskPaint) => Component;

export interface TaskWidgetHost {
  setWidget(key: string, factory: TaskWidgetFactory | undefined): void;
}

export interface TaskWidgetHandle {
  stop(): void;
}

/** specs/task.md#task-tree-widget */
export function startTaskWidget(registry: TaskRegistry, host: TaskWidgetHost): TaskWidgetHandle {
  let timer: ReturnType<typeof setInterval> | undefined;
  let shown = false;
  let stopped = false;
  let pending = false;
  let view: { component: Component; tui: TaskWidgetTui } | undefined;

  const factory: TaskWidgetFactory = (tui, paint) => {
    let cache: { width: number; lines: string[] } | undefined;
    const component: Component = {
      render(width) {
        if (cache?.width !== width) {
          let lines: string[] = [];
          try {
            lines = renderTaskTree(collectTaskTree(registry), Date.now(), width, paint) ?? [];
            // ast-grep-ignore: no-empty-catch -- specs/task.md#task-tree-widget
          } catch {
            // Why: a failing render shows an empty tree until the next invalidation; a failed widget update
            // reports no failure (specs/task.md#task-tree-widget).
          }
          cache = { width, lines };
        }
        return cache.lines;
      },
      invalidate() {
        cache = undefined;
      },
    };
    view = { component, tui };
    return component;
  };

  const stopTimer = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const fail = (): void => {
    stopped = true;
    stopTimer();
    unsubscribe();
    // Why: a failed update leaves no stale content behind (specs/task.md#task-tree-widget).
    if (!shown) return;
    shown = false;
    view = undefined;
    try {
      host.setWidget(TASK_WIDGET_ID, undefined);
      // ast-grep-ignore: no-empty-catch -- specs/task.md#task-tree-widget
    } catch {
      // Why: the host that just failed may be gone for good; nothing else can clear the widget.
    }
  };
  const refresh = (): void => {
    if (stopped) return;
    try {
      view?.component.invalidate();
      view?.tui.requestRender();
    } catch {
      fail();
    }
  };
  const update = (): void => {
    if (stopped) return;
    try {
      if (!hasDisplayedTask(registry)) {
        stopTimer();
        if (shown) {
          shown = false;
          view = undefined;
          host.setWidget(TASK_WIDGET_ID, undefined);
        }
        return;
      }
      if (!shown) {
        shown = true;
        host.setWidget(TASK_WIDGET_ID, factory);
      }
      // Why: the timer runs only while a task runs: an interrupted row's elapsed is
      // frozen at `settledAt`, so nothing advances without a running task (specs/task.md#task-tree-widget).
      if (hasRunningTask(registry)) {
        if (!timer) {
          timer = setInterval(refresh, 1000);
          timer.unref?.();
        }
      } else {
        stopTimer();
      }
      if (!pending) {
        pending = true;
        queueMicrotask(() => {
          pending = false;
          refresh();
        });
      }
    } catch {
      fail();
    }
  };

  const unsubscribe = registry.subscribe(update);
  update();

  return {
    /** specs/task.md#task-tree-widget */
    stop(): void {
      fail();
    },
  };
}
