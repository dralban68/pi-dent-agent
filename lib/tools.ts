import { existsSync, readFileSync } from "node:fs";
import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, keyHint } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import type { BootSnapshot, DispatchFn, ToolResult, UpdateCallback } from "./engine.ts";
import type { HostSession } from "./host.ts";
import { type SessionKind, sessionKindForMain } from "./session-kind.ts";
import type { BillingService } from "./billing.ts";
import { billingReportText } from "./billing-text.ts";
import { reportSessionModels } from "./session/tool/models.ts";
import { killTask, type TaskKind, type TaskRegistry, type TaskRow } from "./registry.ts";
import { ExtensionTaskRow, formatElapsed, labelText } from "./task-row.ts";
import type { TaskLedger } from "./task-ledger.ts";
import {
  figuresText,
  readSessionUsage,
  readTaskFigures,
  sessionUsageLines,
  type SessionLedgerSource,
  type SessionUsageReport,
} from "./task-ledger-wiring.ts";
import { taskError } from "./tool-common.ts";
import { type SkillEntry, catalogLine } from "./catalogs.ts";
import { errorCode, errorMessage, firstLine, isPlainObject, shortenSessionDir } from "./util.ts";
import {
  type LivePluginCatalog,
  relativeSegments,
  resolveContainedPath,
  resolvePluginResourcePath,
  substituteArgs,
} from "./plugins.ts";
import { isThinkingLevel, serializeDescriptor, serializeModelClasses } from "./model-string.ts";
import { parsedModelGuidance } from "./model-guidance.ts";
import { mergedObject } from "./config.ts";
import { lookupPlugin } from "./plugin-catalog.ts";

/**
 * Tool surfaces per specs/agent-tool.md, specs/task-tool.md,
 * specs/skill-tool.md, and specs/plugin-tool.md: registration fields,
 * parameter schemas, execution-time validation, the baked agent-catalog
 * description, and result renderers. Parameter types are derived from the
 * schemas (Static), so the normative schema and the code cannot drift.
 */

const AGENT_PROMPT_SNIPPET =
  "Dispatch an isolated child Agent (only task is required; agent, prompt and model are optional)";

const AGENT_BASE_DESCRIPTION = `Dispatch one agent: an isolated child session with its own context window and session file. Only \`task\` is required. \`agent\` picks a named definition from Available agents; \`prompt\` sets an ad-hoc agent's system prompt; omit both for a general-purpose agent, never give both. \`model\` is the only place for a model id or model class, and is optional; \`agent\` never takes a model.

The child sees only its system prompt and \`task\`, nothing of this conversation, and returns its final answer. A foreground call blocks until the child finishes. \`background: true\` returns a task ID at once; a completion notification follows when every background task launched by the same message has settled — in a user session, prefer \`background: true\` and end your turn so you do not block user input. \`resume\` continues a retained session file in place, by its file path or by task ID (given at the end of each foreground result and in the background start line), as the agent it last ran as unless \`agent\` or \`prompt\` is given.

Children that share a working directory share its files and Git state.`;

/**
 * Agent description (specs/agent-tool.md#registration): the base text, the baked
 * boot-snapshot agent catalog, and the model catalog when non-empty.
 */
export function buildAgentDescription(boot: BootSnapshot, models: string): string {
  let description = AGENT_BASE_DESCRIPTION;
  if (boot.agents.length > 0) {
    const lines = boot.agents.map((agent) => catalogLine(agent.name, agent.description));
    description += `\n\nAvailable agents:\n${lines.join("\n")}`;
  }
  if (models !== "") description += `\n\nModels:\n${models}`;
  return description;
}

function optionalNonBlank(description: string) {
  return Type.Optional(Type.String({ pattern: "\\S", description }));
}

export const agentParameterSchema = Type.Object(
  {
    agent: optionalNonBlank(
      "Name of an agent definition listed under Available agents; omit for an ad-hoc agent. Never a model id: models go in `model`. Exclusive with `prompt`.",
    ),
    prompt: optionalNonBlank(
      "System prompt of an ad-hoc agent; omitted, a general-purpose default. Exclusive with `agent`.",
    ),
    task: Type.String({
      minLength: 1,
      description: "Required. Task instructions; becomes the child's user message. Non-empty.",
    }),
    model: optionalNonBlank(
      "Optional; the only parameter for a model: provider/id[:<thinking-level>] or a model class. Omitted: the agent definition's model, else the resumed session's, else this session's. Without a :<thinking-level> suffix, thinking is the class's level, else the resumed session's on its own model, else yours on your own model, else the model's default level: write the suffix to choose.",
    ),
    resume: optionalNonBlank(
      "A task ID (given at the end of each foreground result and in the background start line) or an absolute path to a retained Agent session .jsonl; `task` continues that session as the agent it last ran as, unless `agent` or `prompt` is given.",
    ),
    cwd: Type.Optional(
      Type.String({
        description:
          "Child working directory; relative resolves against the invoking session's cwd; must exist and be a directory; blank is absent.",
      }),
    ),
    background: Type.Optional(
      Type.Boolean({ description: "Background dispatch mode (default false)." }),
    ),
  },
  { additionalProperties: false },
);
export type AgentToolParams = Static<typeof agentParameterSchema>;

export const taskParameterSchema = Type.Object(
  {
    action: StringEnum(["read", "kill", "list", "wait"], {
      description: "Operation to perform on the session's task registry.",
    }),
    taskId: optionalNonBlank(
      "Target task ID; required for read, kill, and wait, rejected for list. At least one character that is not white space.",
    ),
    timeout: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "How long wait blocks, in milliseconds, 1 or more; omitted gives 600000; above 2147483647 imposes no deadline. MUST be omitted when action is not wait.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type TaskToolParams = Static<typeof taskParameterSchema>;

export const skillParameterSchema = Type.Object(
  {
    name: Type.String({ description: "The name of a skill in the skill catalog." }),
    reference: Type.Optional(
      Type.String({
        description:
          "A reference document under the named skill's references/ folder: a bare basename or /-separated sub-path, with .md appended when absent.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type SkillToolParams = Static<typeof skillParameterSchema>;

export const pluginParameterSchema = Type.Object(
  {
    plugin: Type.String({ description: "A namespace in the plugin catalog." }),
    path: Type.String({
      description:
        "Relative path inside the plugin root; the first segment must be commands, agents, or skills; no absolute paths or .. segments.",
    }),
    args: Type.Optional(
      Type.String({
        description:
          "Argument string for substitution ($ARGUMENTS, $N); omitted returns the body verbatim.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type PluginToolParams = Static<typeof pluginParameterSchema>;

/**
 * Cohort grouping (specs/agent-tool.md#invocation-lifecycle): background Agent calls from one
 * assistant message share the first such call's tool-call ID as cohort ID.
 */
export class CohortTracker {
  private anchor: string | undefined;
  private readonly map = new Map<string, string>();

  onMessageStartAssistant(): void {
    this.anchor = undefined;
  }

  onToolExecutionStart(toolCallId: string, _toolName?: string): void {
    if (this.anchor === undefined) this.anchor = toolCallId;
    this.map.set(toolCallId, this.anchor);
  }

  cohortFor(toolCallId: string): string {
    return this.map.get(toolCallId) ?? `cohort-${toolCallId}`;
  }

  /** Whether the session has started a tool execution with this ID (specs/extension-task-api.md#register). */
  started(toolCallId: string): boolean {
    return this.map.has(toolCallId);
  }

  clear(): void {
    this.anchor = undefined;
    this.map.clear();
  }
}

interface AgentToolDeps {
  boot: BootSnapshot;
  /** The model catalog of the configured models (specs/model-guidance.md#model-catalog); empty for none. */
  modelCatalog: string;
  dispatch: DispatchFn;
  hostProvider: () => HostSession | undefined;
  cohortFor: (toolCallId: string) => string;
}

function textError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: {}, isError: true };
}

/** The continuation line of a foreground result (specs/agent-tool.md#result-contract). */
function continuationLine(taskId: string): string {
  return `(To continue this agent, call Agent with resume: "${taskId}".)`;
}

// specs/agent-tool.md#result-contract
function continuableTaskId(result: ToolResult): string | undefined {
  const details = result.details;
  if (!isPlainObject(details) || typeof details.taskId !== "string") return undefined;
  const records = details.results;
  const last: unknown = Array.isArray(records) ? records.at(-1) : undefined;
  if (!isPlainObject(last) || typeof last.sessionPath !== "string") return undefined;
  return existsSync(last.sessionPath) ? details.taskId : undefined;
}

/**
 * A foreground result with the continuation line appended when its session file exists, marked
 * with `details.continuation` so the renderer hides that line and no other
 * (specs/agent-tool.md#result-contract).
 */
function withContinuationLine(result: ToolResult): ToolResult {
  const taskId = continuableTaskId(result);
  const first = result.content[0];
  if (taskId === undefined || first?.type !== "text" || !isPlainObject(result.details)) {
    return result;
  }
  return {
    ...result,
    content: [
      { ...first, text: `${first.text}\n\n${continuationLine(taskId)}` },
      ...result.content.slice(1),
    ],
    details: { ...result.details, continuation: true },
  };
}

// specs/agent-tool.md#registration
function withoutContinuationLine(text: string, result: ToolResult): string {
  const details = result.details;
  if (!isPlainObject(details) || details.continuation !== true) return text;
  if (typeof details.taskId !== "string") return text;
  const suffix = `\n\n${continuationLine(details.taskId)}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

const resultPanels = new Map<string, Text>();

/**
 * The main session's `Agent` registration (specs/agent-tool.md#registration): registered
 * with the model catalog of each refresh, and again only when its description
 * differs from the registered one; every other field is unchanged.
 */
export class AgentToolRegistry {
  private readonly deps: Omit<AgentToolDeps, "modelCatalog">;
  private readonly register: (tool: ReturnType<typeof makeAgentTool>) => void;
  private description: string | undefined;

  constructor(
    deps: Omit<AgentToolDeps, "modelCatalog">,
    register: (tool: ReturnType<typeof makeAgentTool>) => void,
  ) {
    this.deps = deps;
    this.register = register;
  }

  refresh(models: string): void {
    const description = buildAgentDescription(this.deps.boot, models);
    if (description === this.description) return;
    this.description = description;
    this.register(makeAgentTool({ ...this.deps, modelCatalog: models }));
  }
}

export function makeAgentTool(deps: AgentToolDeps) {
  const description = buildAgentDescription(deps.boot, deps.modelCatalog);
  return defineTool({
    name: "Agent",
    label: "Agent",
    renderShell: "self",
    description,
    promptSnippet: AGENT_PROMPT_SNIPPET,
    parameters: agentParameterSchema,
    async execute(
      toolCallId: string,
      params: AgentToolParams,
      signal: AbortSignal | undefined,
      onUpdate: UpdateCallback | undefined,
    ): Promise<ToolResult> {
      // specs/agent-tool.md#tools and specs/agent-tool.md#invocation-lifecycle: a missing host
      // flows through dispatch.
      const result = await deps.dispatch({
        toolCallId,
        params,
        signal,
        onUpdate,
        host: deps.hostProvider(),
        cohortId: deps.cohortFor(toolCallId),
      });
      return params.background === true ? result : withContinuationLine(result);
    },
    // Why: the host already separates tool blocks with a blank line, so the components
    // carry no vertical padding of their own.
    renderCall(args: AgentToolParams, _theme, context) {
      const pad = context.outputPad;
      // Why: renderResult reads the same context.state, where it stores the agent.
      const state: unknown = context.state;
      // specs/agent-tool.md#registration
      const line = (): string => {
        const inherited =
          args.agent === undefined && args.prompt === undefined && args.resume !== undefined;
        const planAgent =
          isPlainObject(state) && typeof state.agent === "string" ? state.agent : "dynamic";
        const identity = args.agent ?? (inherited ? planAgent : "dynamic");
        const definition = deps.boot.agentIndex.get(identity);
        const subtitle =
          definition?.description ??
          (typeof args.task === "string" ? firstLine(args.task, 500) : "");
        return subtitle
          ? `Agent ${identity} — ${shortenSessionDir(subtitle)}`
          : `Agent ${identity}`;
      };
      return {
        render: (width: number) => new TruncatedText(line(), pad).render(width),
        invalidate: () => {},
      };
    },
    renderResult(result: ToolResult, _options, _theme, context) {
      // specs/agent-tool.md#registration: kept in the row's own state, which lives as long as the row.
      const agent: unknown = isPlainObject(result.details) ? result.details.agent : undefined;
      const state: unknown = context.state;
      if (typeof agent === "string" && isPlainObject(state)) state.agent = agent;
      const first = result.content[0];
      const text = withoutContinuationLine(first?.type === "text" ? first.text : "", result);
      let panel = resultPanels.get(context.toolCallId);
      if (!panel) {
        // Why: panels are stateless between renders (text is always re-set), so dropping
        // old entries is harmless.
        if (resultPanels.size >= 64) resultPanels.clear();
        panel = new Text("", context.outputPad, 0);
        resultPanels.set(context.toolCallId, panel);
      }
      panel.setPaddingX(context.outputPad);
      // specs/agent-tool.md#registration
      panel.setText(shortenSessionDir(text));
      return panel;
    },
  });
}

export interface TaskToolView {
  registry: () => TaskRegistry;
  /** The extension instance's task ledger, for `list` (specs/task-tool.md#list). */
  ledger?: (() => TaskLedger | undefined) | undefined;
}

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
function isOwnHeaderLine(line: string, resultPath: string): boolean {
  const tail = `; full output: ${resultPath}. Search it with rg or read it.]`;
  if (!line.endsWith(tail)) return false;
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
function previewSpill(text: string, kind: TaskKind, resultPath: string, taskId: string): string {
  const header = (line: string) => kind === "bash" && isOwnHeaderLine(line, resultPath);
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
  return [...shown, ...(shown.some(header) ? [] : [`Full output: ${resultPath}`])].join("\n");
}

function spillText(row: TaskRow, resultPath: string): { text: string } | { error: string } {
  if (row.result !== undefined) return { text: row.result };
  try {
    return { text: readFileSync(resultPath, "utf8") };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function taskRead(registry: TaskRegistry, row: TaskRow): ToolResult {
  let text: string;
  if (row.status === "interrupted") {
    // specs/task-tool.md#read
    registry.consume(row);
    return {
      content: [{ type: "text", text: `(interrupted, resume with Agent resume=${row.taskId})` }],
      details: { action: "read", taskId: row.taskId, status: row.status },
    };
  }
  if (row.status === "running") {
    text =
      row.progress.length > 0
        ? row.progress.map((entry) => entry.line).join("\n")
        : "(running, no output yet)";
  } else if (row.resultPath) {
    const spill = spillText(row, row.resultPath);
    // specs/task-tool.md#read
    if ("error" in spill) {
      return taskError(
        "result-unreadable",
        `cannot read the result file ${row.resultPath}: ${spill.error}`,
        spill.error,
      );
    }
    text = previewSpill(spill.text, row.kind, row.resultPath, row.taskId);
  } else {
    // A rebuilt settled row keeps no result (specs/task-record.md#rebuild).
    text = row.result ?? `(result not retained; resume with Agent resume=${row.taskId})`;
  }
  // specs/task-tool.md#read
  if (row.status !== "running") registry.consume(row);
  const details: Record<string, unknown> = {
    action: "read",
    taskId: row.taskId,
    status: row.status,
  };
  if (row.resultPath) details.resultPath = row.resultPath;
  if (row instanceof ExtensionTaskRow && row.counts !== undefined)
    details.counts = { ...row.counts };
  return { content: [{ type: "text", text }], details };
}

/**
 * What a `wait` returns for a row that has stopped running (specs/task-tool.md#wait): exactly
 * the read result of specs/task-tool.md#read — its consuming rule and result-file error included — with
 * `wait` in place of `read` in the details.
 */
function taskWaitResult(registry: TaskRegistry, row: TaskRow): ToolResult {
  const read = taskRead(registry, row);
  if (read.isError) return read;
  return { ...read, details: { ...read.details, action: "wait" } };
}

/** The default wait deadline of specs/task-tool.md#parameter-schema, and the largest delay setTimeout accepts. */
const WAIT_DEFAULT_TIMEOUT = 600_000;
const MAX_SETTIMEOUT_DELAY = 2_147_483_647;

/** The tool error for a `timeout` paired with a non-`wait` action (specs/task-tool.md#registration). */
const TIMEOUT_ONLY_WITH_WAIT = 'timeout is only valid when action is "wait"';

const abortResult = (): ToolResult => textError("Operation aborted");

/**
 * `wait` per specs/task-tool.md#wait: the first of the row's settlement, the deadline, or
 * the call's abort ends the wait. The row is touched only through the read path, so an
 * expiry or abort leaves it unconsumed and its completion notification unaffected.
 */
function taskWait(
  registry: TaskRegistry,
  row: TaskRow,
  timeout: number,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (build: () => ToolResult): void => {
      if (done) return;
      done = true;
      if (deadline !== undefined) clearTimeout(deadline);
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
      try {
        resolve(build());
      } catch (error) {
        resolve(textError(errorMessage(error)));
      }
    };
    const onDeadline = (): void =>
      finish(() => taskError("timed-out", `Task ${row.taskId} still running after ${timeout}ms`));
    // Above 2147483647 there is no deadline: setTimeout would overflow (specs/task-tool.md#parameter-schema).
    const deadline = timeout <= MAX_SETTIMEOUT_DELAY ? setTimeout(onDeadline, timeout) : undefined;
    const onAbort = (): void => finish(abortResult);
    const unsubscribe = registry.subscribe(() => {
      if (row.status !== "running") finish(() => taskWaitResult(registry, row));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    // Why: the subscription is in place before the running check, so a settlement between
    // the check and it cannot be missed.
    if (row.status !== "running") finish(() => taskWaitResult(registry, row));
    else if (signal?.aborted === true) finish(abortResult);
  });
}

function taskKill(registry: TaskRegistry, row: TaskRow): ToolResult {
  // The same cancellation path the task browser's kill key uses (specs/task-browser.md#kill-key).
  killTask(registry, row);
  const details: Record<string, unknown> = {
    action: "kill",
    taskId: row.taskId,
    status: row.status,
  };
  return {
    content: [{ type: "text", text: `Task ${row.taskId} kill requested (${row.status}).` }],
    details,
  };
}

/** `list` (specs/task-tool.md#list): one ledger read for every row, none without rows. */
async function taskList(
  registry: TaskRegistry,
  ledger: TaskLedger | undefined,
): Promise<ToolResult> {
  const rows = registry.list();
  if (rows.length === 0) {
    return {
      content: [{ type: "text", text: "(no tasks)" }],
      details: { action: "list", tasks: [] },
    };
  }
  const read = await readTaskFigures(ledger, rows);
  const now = Date.now();
  const lines: string[] = [];
  const tasks = rows.map((row) => {
    const durationMs = Math.max(0, row.elapsedMs(now));
    const { text, figures } = figuresText(row, read);
    const label = labelText(row.label);
    lines.push(
      [
        row.taskId,
        row.status,
        formatElapsed(durationMs),
        ...(text === "" ? [] : [text]),
        label,
      ].join(" · "),
    );
    const entry: Record<string, unknown> = {
      taskId: row.taskId,
      status: row.status,
      label,
    };
    if (row.resultPath) entry.resultPath = row.resultPath;
    entry.durationMs = durationMs;
    if (figures !== undefined) {
      entry.usage = figures.own;
      entry.total = figures.total;
      entry.descendantMs = figures.descendantMs;
      // specs/task-tool.md#list: absent for a bash row, never 0 in its place.
      if (figures.toolCalls !== undefined) entry.toolCalls = figures.toolCalls;
    }
    return entry;
  });
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: { action: "list", ledger: read.status, tasks },
  };
}

export function makeTaskTool(view: TaskToolView) {
  return defineTool({
    name: "Task",
    label: "Task",
    renderShell: "self",
    description:
      "Inspect or cancel this session's tasks: `list` them, `read` a task's output so far or its result once settled, `kill` a running task, or `wait` for one to settle. Never call `wait` when you can simply end your turn: ending your turn with no tool calls pauses until background tasks finish and delivers their notifications in your next turn (and avoids blocking user input in a user session).",
    promptSnippet: "Inspect, wait for, or cancel a task by taskId",
    parameters: taskParameterSchema,
    async execute(
      _toolCallId: string,
      params: TaskToolParams,
      signal: AbortSignal | undefined,
    ): Promise<ToolResult> {
      const registry = view.registry();
      const action = params.action;
      // The checks of specs/task-tool.md#registration, in this order, the first failure reported.
      if (action === "list") {
        if (params.taskId !== undefined) {
          return taskError("invalid-arguments", 'taskId must be omitted when action is "list"');
        }
        if (params.timeout !== undefined) {
          return taskError("invalid-arguments", TIMEOUT_ONLY_WITH_WAIT);
        }
        return taskList(registry, view.ledger?.());
      }
      const taskId = params.taskId;
      if (taskId === undefined) {
        return taskError("invalid-arguments", `taskId is required when action is "${action}"`);
      }
      if (action !== "wait" && params.timeout !== undefined) {
        return taskError("invalid-arguments", TIMEOUT_ONLY_WITH_WAIT);
      }
      const row = registry.get(taskId);
      if (!row) {
        return taskError("task-not-found", `no task "${taskId}" is owned by this session`);
      }
      if (action === "wait") {
        return taskWait(registry, row, params.timeout ?? WAIT_DEFAULT_TIMEOUT, signal);
      }
      return action === "read" ? taskRead(registry, row) : taskKill(registry, row);
    },
    renderResult(result: ToolResult, options, theme) {
      const first = result.content[0];
      const lines = shortenSessionDir(first?.type === "text" ? first.text : "").split("\n");
      const shown = options.expanded ? lines : lines.slice(0, 10);
      const remaining = lines.length - shown.length;
      let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
      if (remaining > 0) {
        text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
      }
      return new Text(text, 0, 0);
    },
  });
}

// specs/skill-tool.md#execution-contract and specs/plugin.md#contained-paths
function loadSkillReference(name: string, skill: SkillEntry, reference: string): ToolResult {
  if (reference.trim() === "") {
    return textError("reference must be non-empty when provided");
  }
  const missingDir = `skill "${name}": no references/ directory; cannot load reference "${reference}"`;
  if (!skill.referencesDir) return textError(missingDir);
  // specs/skill-tool.md#execution-contract: the lexical rule applies to the reference as given,
  // before `.md` is appended.
  const given = relativeSegments(reference);
  if ("error" in given) return textError(`skill "${name}": ${given.error}`);
  const file = reference.endsWith(".md") ? reference : `${reference}.md`;
  const target = resolveContainedPath(skill.referencesDir, file);
  if ("error" in target) return textError(`skill "${name}": ${target.error}`);
  let body: string;
  try {
    body = readFileSync(target.path, "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return textError(
        `skill "${name}": missing reference "${reference}" (resolved ${target.path})`,
      );
    }
    return textError(
      `skill "${name}": failed to read reference "${reference}": ${code ?? errorMessage(error)}`,
    );
  }
  return { content: [{ type: "text", text: body }], details: {} };
}

export const sessionParameterSchema = Type.Object({}, { additionalProperties: false });

export interface SessionToolDeps {
  boot: BootSnapshot;
  hostProvider: () => HostSession | undefined;
  sessionKind?: SessionKind | undefined;
  /** The main session's billing service; absent while billing is disabled (specs/billing.md#enablement). */
  billing?: BillingService | undefined;
  /** Where the usage figures are read (specs/session-tool.md#result); `ledger` unavailable without. */
  ledger?: SessionLedgerSource | undefined;
}

/** The `Session` tool (specs/session-tool.md#registration). */
export function makeSessionTool(deps: SessionToolDeps) {
  const { guidance } = parsedModelGuidance(deps.boot.config);
  return defineTool({
    name: "Session",
    label: "Session",
    description:
      "Report the current session: session ID, session file, cwd, model, the models an Agent call may name, model classes, and model guidance.",
    promptSnippet:
      "Report the current session's ID, session file, configured models, and model guidance",
    parameters: sessionParameterSchema,
    async execute(
      _toolCallId: string,
      _params: Record<string, unknown>,
      signal,
      _onUpdate,
      ctx,
    ): Promise<ToolResult> {
      const host = deps.hostProvider();
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? host?.sessionId();
      if (!sessionId) return textError("no session ID for Session");
      const sessionKind: SessionKind =
        deps.sessionKind ??
        (ctx?.hasUI === undefined
          ? (host?.sessionKind?.() ?? "agent")
          : sessionKindForMain(ctx.hasUI));
      const userInput = sessionKind === "user";
      // specs/session-tool.md#result: the ledger read is issued once, after the identity check,
      // and awaited with the rest.
      const unread: SessionUsageReport = { ledger: "unavailable", usage: null };
      const usageRead = deps.ledger
        ? readSessionUsage(deps.ledger, sessionId)
        : Promise.resolve(unread);
      const sessionFile = (ctx ? ctx.sessionManager.getSessionFile() : host?.sessionFile()) ?? null;
      const cwd = ctx?.cwd ?? host?.cwd() ?? process.cwd();
      const active = ctx ? ctx.model : host?.model();
      const level = ctx ? ctx.thinkingLevel : host?.thinking();
      const model = active
        ? serializeDescriptor({
            provider: active.provider,
            id: active.id,
            thinking: level !== undefined && isThinkingLevel(level) ? level : undefined,
          })
        : null;
      const registry = ctx ? ctx.modelRegistry : host?.modelRegistry?.();
      const modelClasses = serializeModelClasses(mergedObject(deps.boot.config, "modelClasses"));
      const { models, catalog, report, refs, credentials } = await reportSessionModels(
        registry,
        guidance,
        { boot: deps.boot, active, modelClasses },
        signal,
      );
      const billingReport = deps.billing ? await deps.billing.report(refs, signal) : null;
      const usage = await usageRead;
      const text = [
        `sessionId: ${sessionId}`,
        `sessionKind: ${sessionKind}`,
        `userInput: ${userInput}`,
        `sessionFile: ${sessionFile ?? "(none)"}`,
        `cwd: ${cwd}`,
        `model: ${model ?? "(none)"}`,
        `ledger: ${usage.ledger}`,
        "models:",
        ...models,
        ...credentials.lines,
        "modelClasses:",
        // Why: integer-like keys enumerate numerically in a plain object, so the keys are sorted
        // explicitly.
        ...Object.keys(modelClasses)
          .toSorted()
          .map((name) => `${name} → ${modelClasses[name]}`),
        ...(catalog === "" ? [] : [`Model guidance:\n${catalog}`]),
        ...(billingReport
          ? [`billing (local zone ${billingReport.timeZone}):`, billingReportText(billingReport)]
          : []),
        ...sessionUsageLines(usage),
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          sessionId,
          sessionKind,
          userInput,
          sessionFile,
          cwd,
          model,
          models,
          unconfiguredProviders: credentials.missing,
          modelClasses,
          modelGuidance: report,
          billing: billingReport,
          ledger: usage.ledger,
          usage: usage.usage,
        },
      };
    },
  });
}

export function makeSkillTool(boot: BootSnapshot) {
  return defineTool({
    name: "Skill",
    label: "Skill",
    description:
      "Load a skill's instructions by name, or with `reference` one document from its references/ folder. The system prompt's <available_skills> lists every skill as `name — description`.",
    parameters: skillParameterSchema,
    async execute(_toolCallId: string, params: SkillToolParams): Promise<ToolResult> {
      const name = params.name;
      if (name.trim() === "") {
        return textError("name is required and must be non-empty");
      }
      const skill = boot.skillIndex.get(name);
      if (!skill) {
        const available = boot.skills.map((entry) => entry.name);
        return textError(
          `unknown skill "${name}". Available skills: ${available.length > 0 ? available.join(", ") : "(none)"}`,
        );
      }
      if (params.reference === undefined) {
        return { content: [{ type: "text", text: skill.body }], details: {} };
      }
      return loadSkillReference(name, skill, params.reference);
    },
  });
}

export function makePluginTool(catalog: LivePluginCatalog) {
  return defineTool({
    name: "Plugin",
    label: "Plugin",
    description:
      "Read one file of a plugin (README.md, or a file under commands/, agents/, or skills/), optionally substituting arguments (never into README.md). Returns the text and runs nothing: carry out its instructions with this session's own tools.",
    parameters: pluginParameterSchema,
    async execute(_toolCallId: string, params: PluginToolParams): Promise<ToolResult> {
      const name = params.plugin;
      if (name.trim() === "") {
        return textError("plugin is required and must be non-empty");
      }
      const lookup = lookupPlugin(catalog, name);
      if ("error" in lookup) return textError(lookup.error);
      const plugin = lookup.plugin;
      const path = params.path;
      if (path.trim() === "") {
        return textError("path is required and must be a relative path inside the plugin root");
      }
      const target = resolvePluginResourcePath(plugin.root, path);
      if ("error" in target) {
        return textError(`plugin "${name}": ${target.error}`);
      }
      let text: string;
      try {
        text = readFileSync(target.path, "utf8");
      } catch (error) {
        const code = errorCode(error);
        return textError(
          code === "ENOENT"
            ? `plugin "${name}": missing resource ${target.path}`
            : `plugin "${name}": failed to read ${target.path}: ${code ?? errorMessage(error)}`,
        );
      }
      // README.md is documentation, never substituted (specs/plugin-tool.md#execution-contract).
      if (typeof params.args === "string" && path !== "README.md")
        text = substituteArgs(text, params.args);
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
