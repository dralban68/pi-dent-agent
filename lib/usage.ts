/**
 * Usage sums, the usage tally, and their rendering (specs/agent-tool.md#usage).
 */

export interface UsageSum {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export interface MessageUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}

export function zeroUsageSum(): UsageSum {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

/** specs/agent-tool.md#usage */
export function addMessage(sum: UsageSum | undefined, usage: MessageUsage | undefined): UsageSum {
  const base = sum ?? zeroUsageSum();
  return {
    input: base.input + (usage?.input ?? 0),
    output: base.output + (usage?.output ?? 0),
    cacheRead: base.cacheRead + (usage?.cacheRead ?? 0),
    cacheWrite: base.cacheWrite + (usage?.cacheWrite ?? 0),
    cost: base.cost + (usage?.cost.total ?? 0),
    turns: base.turns + 1,
  };
}

/** specs/agent-tool.md#usage */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

function usageSegments(sum: UsageSum): [turns: string, tokens: string, cost: string] {
  const cache =
    (sum.cacheRead === 0 ? "" : ` R${formatTokens(sum.cacheRead)}`) +
    (sum.cacheWrite === 0 ? "" : ` W${formatTokens(sum.cacheWrite)}`);
  return [
    `${sum.turns} ${sum.turns === 1 ? "turn" : "turns"}`,
    `↑${formatTokens(sum.input)} ↓${formatTokens(sum.output)}${cache}`,
    `$${sum.cost.toFixed(3)}`,
  ];
}

export function addUsage(a: UsageSum, b: UsageSum): UsageSum {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
    turns: a.turns + b.turns,
  };
}

/** specs/agent-tool.md#usage */
export function formatUsage(sum: UsageSum): string {
  return usageSegments(sum).join(" · ");
}

export type StatusPaint = (color: "accent" | "dim" | "muted" | "warning", text: string) => string;

const plainPaint: StatusPaint = (_color, text) => text;

export const USAGE_STATUS_KEY = "pi-dent-agents";

/**
 * `<agents>`: `<tasks> <accent>agents</> · <usage>` (`agent` for one), the segment the footer shows and the
 * status line starts with (specs/agent-tool.md#usage).
 */
export function agentSegment(
  tasks: number,
  sum: UsageSum,
  paint: StatusPaint = plainPaint,
): string {
  const [turns, tokens, cost] = usageSegments(sum);
  const dot = paint("dim", " · ");
  return `${tasks} ${paint("accent", tasks === 1 ? "agent" : "agents")}${dot}${paint("muted", turns)}${dot}${paint(
    "muted",
    tokens,
  )}${dot}${paint("warning", cost)}`;
}

/** `<partial>`: ` (partial)` while the usage tally is partial, else empty (specs/agent-tool.md#usage). */
export function partialMarker(partial: boolean, paint: StatusPaint = plainPaint): string {
  return partial ? ` ${paint("dim", "(partial)")}` : "";
}

/** specs/agent-tool.md#usage */
export class UsageTally {
  tasks = 0;
  sum: UsageSum = zeroUsageSum();
  /** True from `reset` until the seed read completes (specs/agent-tool.md#usage). */
  partial = false;
  // Why: a seed read of an earlier `session_start` must not apply after a later `reset` replaced the tally.
  private generation = 0;
  private readonly listeners = new Set<() => void>();

  countTask(): void {
    this.tasks += 1;
    this.changed();
  }

  addMessage(usage: MessageUsage | undefined): void {
    this.sum = addMessage(this.sum, usage);
    this.changed();
  }

  /** specs/agent-tool.md#usage */
  reset(): (seed: { count: number; usage: UsageSum }) => void {
    this.tasks = 0;
    this.sum = zeroUsageSum();
    this.partial = true;
    const generation = ++this.generation;
    this.changed();
    return (seed) => {
      if (generation !== this.generation || !this.partial) return;
      this.tasks += seed.count;
      this.sum = addUsage(this.sum, seed.usage);
      this.partial = false;
      this.changed();
    };
  }

  /** specs/agent-tool.md#usage */
  statusText(paint: StatusPaint = plainPaint): string | undefined {
    if (this.tasks === 0) return undefined;
    return `${agentSegment(this.tasks, this.sum, paint)}${partialMarker(this.partial, paint)}${paint("dim", " │")}`;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
        // ast-grep-ignore: no-empty-catch -- specs/agent-tool.md#usage
      } catch {
        // specs/agent-tool.md#usage
      }
    }
  }
}
