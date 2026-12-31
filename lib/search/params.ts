/**
 * The parameters of the `SessionSearch` tool (specs/search-tool.md#parameter-schema): the schema
 * with the model-facing descriptions, and the validation that turns a call's fields into the
 * settings it runs with (specs/search-tool.md#validation).
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";
import { parseDateTime } from "../schedule-time.ts";
import type { SearchAction, Settings } from "../search-eval.ts";
import { parseItemAddress } from "../session-transcript.ts";
import { errorMessage } from "../util.ts";

/** The longest admitted `query`, in characters (specs/search-tool.md#validation, check 3). */
const QUERY_MAX = 1000;

/** An age: one to nine decimal digits and one of `s,m,h,d` (specs/search-tool.md#candidates). */
const AGE = /^([0-9]{1,9})([smhd])$/;

/** The `action` values (specs/search-tool.md#parameter-schema). */
export const SEARCH_ACTIONS = ["find", "get", "sessions"] as const;

/** The `scope` values (specs/search-tool.md#parameter-schema). */
const SEARCH_SCOPES = ["session", "tree", "project", "project-trees"] as const;

/** The `order` values (specs/search-tool.md#parameter-schema). */
const SEARCH_ORDERS = ["newest", "oldest"] as const;

/** The item kinds, in the order of specs/session-transcript.md#transcript-items. */
const SEARCH_ITEM_KINDS = [
  "user",
  "system",
  "assistant",
  "thinking",
  "tool_call",
  "tool_result",
  "injected",
  "summary",
  "error",
] as const;

/** The `description` of each parameter, verbatim from specs/search-tool.md#model-texts. */
const SEARCH_PARAMETER_DESCRIPTIONS = {
  action:
    "find: search and return hits with addresses. get: return one item's text by its address, or a task's full output. sessions: list sessions.",
  query:
    "For find: the text to look for in an item's text, literal unless regex is true: a literal query matches as one phrase, so prefer one distinctive word or value. Omit it to list every item that passes the other filters. For get with fullOutput: list the lines of the output that match it.",
  regex:
    "For find, and for get with fullOutput true: true makes query an ECMAScript regular expression. Default false.",
  caseSensitive:
    "For find, and for get with fullOutput true: true matches letter case exactly. Default false.",
  kinds:
    "For find: the item kinds to search: user, system, assistant, thinking, tool_call, tool_result, injected, summary, error. Default: all.",
  tool: "For find: a tool name; only that tool's calls and results match.",
  isError:
    "For find: true matches only tool results that are errors, false only those that are not.",
  since:
    "Lower time bound, inclusive: an RFC 3339 date-time with a time-zone offset, or an age such as 90s, 15m, 2h, or 7d. For sessions it bounds when the session was last written.",
  until:
    "Upper time bound, exclusive: an RFC 3339 date-time with a time-zone offset, or an age such as 90s, 15m, 2h, or 7d. For sessions it bounds when the session was last written.",
  session:
    "For find and sessions: the session to search or list: self (default), the task ID of an Agent or Script call of this session, a session key as shown before the colon of a hit address or at the start of a sessions line, or a session file path.",
  scope:
    "How far to reach: session (one session; default for find), tree (it and the agents and scripts beneath it; default for sessions), project (this main session and the other sessions of its project), project-trees (those and all their child sessions). sessions takes tree or project only.",
  branches: "For find: true also searches the entries of abandoned branches. Default false.",
  order: "For find: newest (default) or oldest hits first.",
  after:
    'For find: an item address to continue after. Copy it from the "More hits follow" or "SessionSearch stopped" line of the previous result.',
  limit:
    "find: the most hits to return, 1 to 100, default 20. get: the most characters of text, 1 to 50000, default 10000; with fullOutput and query, the most matching lines, 1 to 100, default 20. sessions: the most sessions to list, 1 to 200, default 50.",
  address:
    "Required for get: the address that starts a hit line, such as self:1a2b3c4d or self:1a2b3c4d.0. With fullOutput: the address of a tool_result item, or the task ID of a Bash or Script call of this session, such as 1a2b3c4d.",
  offset:
    'For get: the index of the first character to return, counting from 0. Copy it from the "cut: continue with offset" line to read on, or from a matching line to read there. With query: search from this character on.',
  context: "For get: how many neighbouring items to list before and after, 0 to 20. Default 0.",
  fullOutput:
    "For get: true returns the full output of a Bash or Script call, which its result shows only in part: page it with offset and limit, or list matching lines with query. Not with context. Default false.",
} as const;

const DESCRIPTIONS = SEARCH_PARAMETER_DESCRIPTIONS;

// specs/search-tool.md#parameter-schema: parameter schema

export const searchParameterSchema = Type.Object(
  {
    action: StringEnum(SEARCH_ACTIONS, { description: DESCRIPTIONS.action }),
    query: optional(Type.String(), DESCRIPTIONS.query),
    regex: optional(Type.Boolean(), DESCRIPTIONS.regex),
    caseSensitive: optional(Type.Boolean(), DESCRIPTIONS.caseSensitive),
    kinds: optional(Type.Array(StringEnum(SEARCH_ITEM_KINDS), { minItems: 1 }), DESCRIPTIONS.kinds),
    tool: optional(Type.String(), DESCRIPTIONS.tool),
    isError: optional(Type.Boolean(), DESCRIPTIONS.isError),
    since: optional(Type.String(), DESCRIPTIONS.since),
    until: optional(Type.String(), DESCRIPTIONS.until),
    session: optional(Type.String(), DESCRIPTIONS.session),
    scope: optional(StringEnum(SEARCH_SCOPES), DESCRIPTIONS.scope),
    branches: optional(Type.Boolean(), DESCRIPTIONS.branches),
    order: optional(StringEnum(SEARCH_ORDERS), DESCRIPTIONS.order),
    after: optional(Type.String(), DESCRIPTIONS.after),
    limit: optional(Type.Number(), DESCRIPTIONS.limit),
    address: optional(Type.String(), DESCRIPTIONS.address),
    offset: optional(Type.Number(), DESCRIPTIONS.offset),
    context: optional(Type.Number(), DESCRIPTIONS.context),
    fullOutput: optional(Type.Boolean(), DESCRIPTIONS.fullOutput),
  },
  { additionalProperties: false },
);

/**
 * One optional parameter of specs/search-tool.md#parameter-schema: `schema`, `null`, or absent,
 * with the parameter's description of specs/search-tool.md#model-texts.
 */
function optional<T extends TSchema>(schema: T, description: string) {
  return Type.Optional(Type.Union([schema, Type.Null()], { description }));
}

export type SearchToolParams = Static<typeof searchParameterSchema>;

// specs/search-tool.md#validation: execution-time validation

/** The parameter fields in the table order of specs/search-tool.md#parameter-schema, `action` excluded. */
const FIELD_ORDER = [
  "query",
  "regex",
  "caseSensitive",
  "kinds",
  "tool",
  "isError",
  "since",
  "until",
  "session",
  "scope",
  "branches",
  "order",
  "after",
  "limit",
  "address",
  "offset",
  "context",
  "fullOutput",
] as const;

/** The fields each action accepts (specs/search-tool.md#parameter-schema). */
const ACCEPTED_FIELDS: Readonly<Record<SearchAction, ReadonlySet<string>>> = {
  find: new Set([
    "query",
    "regex",
    "caseSensitive",
    "kinds",
    "tool",
    "isError",
    "since",
    "until",
    "session",
    "scope",
    "branches",
    "order",
    "after",
    "limit",
  ]),
  get: new Set(["limit", "address", "offset", "context", "fullOutput"]),
  sessions: new Set(["since", "until", "session", "scope", "limit"]),
};

/** The fields `get` accepts besides, with `fullOutput` (specs/search-tool.md#parameter-schema). */
const FULL_OUTPUT_FIELDS: ReadonlySet<string> = new Set(["query", "regex", "caseSensitive"]);

/** The form of a task ID (specs/task-registry.md#task-row). */
export const TASK_ID = /^[0-9a-f]{8}$/;

/** A field value that counts as present: neither absent nor `null` (specs/search-tool.md#parameter-schema). */
function present(fields: Record<string, unknown>, name: string): unknown {
  const value = fields[name];
  return value === undefined || value === null ? undefined : value;
}

/** The member of `values` that `value` is, or undefined when it is none of them (specs/search-tool.md#parameter-schema). */
export function memberOf<T extends string>(values: readonly T[], value: unknown): T | undefined {
  for (const member of values) {
    if (member === value) return member;
  }
  return;
}

/** The instant a `since` or `until` value names, or undefined when it names none (specs/search-tool.md#candidates). */
function instantOfValue(text: string, started: number): number | undefined {
  const trimmed = text.trim();
  const dateTime = parseDateTime(trimmed);
  if (dateTime !== undefined) return dateTime;
  const age = AGE.exec(trimmed);
  if (age === null) return;
  const digits = age[1];
  const unit = age[2];
  if (digits === undefined || unit === undefined) return;
  const scale = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  return started - Number(digits) * scale * 1000;
}

/** The message of the error the pattern raises, or undefined when it is a valid regular expression (specs/search-tool.md#validation, check 5). */
function regexProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern, "m");
    return;
  } catch (error) {
    return errorMessage(error);
  }
}

type Checked = { kind: "error"; message: string } | { kind: "ok"; settings: Settings };

function invalid(message: string): Checked {
  return { kind: "error", message };
}

/** The first failing check of specs/search-tool.md#validation, or the settings the call runs with. */
// oxlint-disable-next-line max-lines-per-function -- accepted size debt: SessionSearch call validation
export function checkCall(
  action: SearchAction,
  fields: Record<string, unknown>,
  started: number,
): Checked {
  const accepted = ACCEPTED_FIELDS[action];
  const fullOutput = action === "get" && present(fields, "fullOutput") === true;
  for (const field of FIELD_ORDER) {
    if (accepted.has(field) || (fullOutput && FULL_OUTPUT_FIELDS.has(field))) continue;
    if (present(fields, field) !== undefined) {
      return invalid(`${field} is not valid for action ${action}`);
    }
  }
  const settings: Settings = {
    query: undefined,
    regex: false,
    caseSensitive: false,
    kinds: undefined,
    tool: undefined,
    isError: undefined,
    since: undefined,
    until: undefined,
    session: undefined,
    scope: action === "sessions" ? "tree" : "session",
    branches: false,
    order: "newest",
    after: undefined,
    limit: undefined,
    address: undefined,
    offset: 0,
    context: 0,
    fullOutput,
  };
  // The checks run in the numbered order of specs/search-tool.md#validation, the first failure reported.
  if (action === "find" || fullOutput) {
    const problem = readQuery(fields, settings);
    if (problem !== undefined) return invalid(problem);
  }
  if (action === "find") {
    const kinds = present(fields, "kinds");
    if (Array.isArray(kinds)) {
      const names: string[] = [];
      for (const kind of kinds) {
        if (typeof kind === "string") names.push(kind);
      }
      settings.kinds = names;
    }
    const rawTool = present(fields, "tool");
    if (rawTool !== undefined) {
      if (typeof rawTool !== "string" || rawTool.trim() === "") {
        return invalid("tool must be a non-empty string");
      }
      settings.tool = rawTool.trim();
    }
    const rawIsError = present(fields, "isError");
    if (typeof rawIsError === "boolean") settings.isError = rawIsError;
    settings.branches = present(fields, "branches") === true;
    const rawOrder = present(fields, "order");
    if (rawOrder !== undefined) {
      const order = memberOf(SEARCH_ORDERS, rawOrder);
      if (order === undefined) return invalid("order must be newest or oldest");
      settings.order = order;
    }
  }

  // specs/search-tool.md#validation: checks 7 to 9.
  for (const name of ["since", "until"] as const) {
    const raw = present(fields, name);
    if (raw === undefined) continue;
    const instant = typeof raw === "string" ? instantOfValue(raw, started) : undefined;
    if (instant === undefined) {
      return invalid(
        `${name} must be an RFC 3339 date-time with a time-zone offset or an age such as 90s, 15m, 2h, or 7d`,
      );
    }
    settings[name] = instant;
  }
  if (settings.since !== undefined && settings.until !== undefined) {
    if (settings.since >= settings.until) return invalid("since must be earlier than until");
  }

  // specs/search-tool.md#validation: checks 10 and 11.
  if (action === "find" || action === "sessions") {
    const rawSession = present(fields, "session");
    if (typeof rawSession === "string" && rawSession.trim() !== "") {
      settings.session = rawSession.trim();
    }
    const rawScope = present(fields, "scope");
    if (rawScope !== undefined) {
      const scope = memberOf(SEARCH_SCOPES, rawScope);
      if (scope === undefined) {
        return invalid("scope must be one of session, tree, project, or project-trees");
      }
      settings.scope = scope;
    }
    if (
      action === "sessions" &&
      (settings.scope === "session" || settings.scope === "project-trees")
    ) {
      return invalid("scope must be tree or project for action sessions");
    }
    if (
      (settings.scope === "project" || settings.scope === "project-trees") &&
      settings.session !== undefined
    ) {
      return invalid(`session is not valid with scope ${settings.scope}`);
    }
  }

  // specs/search-tool.md#validation: checks 12 and 13.
  if (action === "find") {
    const rawAfter = present(fields, "after");
    if (rawAfter !== undefined) {
      if (typeof rawAfter !== "string" || parseItemAddress(rawAfter.trim()) === undefined) {
        return invalid("after must be an item address such as self:1a2b3c4d or self:1a2b3c4d.0");
      }
      settings.after = rawAfter.trim();
    }
    const limit = limitOf(fields, 1, 100);
    if (limit.kind === "error") return invalid(limit.message);
    settings.limit = limit.limit;
  }
  // specs/search-tool.md#validation: check 14.
  if (action === "sessions") {
    const limit = limitOf(fields, 1, 200);
    if (limit.kind === "error") return invalid(limit.message);
    settings.limit = limit.limit;
  }
  if (action === "get") {
    const problem = readGet(fields, settings);
    if (problem !== undefined) return invalid(problem);
  }
  return { kind: "ok", settings };
}

/** Read `query`, `regex`, and `caseSensitive`, or give the error text (specs/search-tool.md#validation, checks 2 to 5). */
function readQuery(fields: Record<string, unknown>, settings: Settings): string | undefined {
  const rawQuery = present(fields, "query");
  if (rawQuery !== undefined) {
    if (typeof rawQuery !== "string" || rawQuery === "") return "query must be a non-empty string";
    if (rawQuery.length > QUERY_MAX) return "query must be at most 1000 characters";
    settings.query = rawQuery;
  }
  settings.regex = present(fields, "regex") === true;
  if (settings.regex) {
    if (settings.query === undefined) return "regex requires query";
    const problem = regexProblem(settings.query);
    if (problem !== undefined) return `invalid regular expression: ${problem}`;
  }
  settings.caseSensitive = present(fields, "caseSensitive") === true;
  return;
}

/** Read the fields of `get`, or give the error text (specs/search-tool.md#validation, checks 15 to 21). */
function readGet(fields: Record<string, unknown>, settings: Settings): string | undefined {
  const rawAddress = present(fields, "address");
  const address = typeof rawAddress === "string" ? rawAddress.trim() : "";
  if (parseItemAddress(address) === undefined && !(settings.fullOutput && TASK_ID.test(address))) {
    const task = settings.fullOutput ? ", or a task ID such as 1a2b3c4d" : "";
    return `address must be an item address such as self:1a2b3c4d or self:1a2b3c4d.0${task}`;
  }
  settings.address = address;
  const rawOffset = present(fields, "offset");
  if (rawOffset !== undefined) {
    if (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0) {
      return "offset must be a non-negative integer";
    }
    settings.offset = rawOffset;
  }
  const limit = limitOf(fields, 1, settings.query === undefined ? 50000 : 100);
  if (limit.kind === "error") return limit.message;
  settings.limit = limit.limit;
  const rawContext = present(fields, "context");
  if (rawContext !== undefined) {
    if (!isIntegerBetween(rawContext, 0, 20)) return "context must be an integer from 0 to 20";
    if (settings.fullOutput && rawContext > 0) return "context is not valid with fullOutput";
    settings.context = rawContext;
  }
  return;
}

/** The `limit` one action admits, or the error text of one outside its bounds (specs/search-tool.md#validation, checks 13, 14, 18, and 19). */
function limitOf(
  fields: Record<string, unknown>,
  low: number,
  high: number,
): { kind: "error"; message: string } | { kind: "ok"; limit: number | undefined } {
  const raw = present(fields, "limit");
  if (raw === undefined) return { kind: "ok", limit: undefined };
  if (!isIntegerBetween(raw, low, high)) {
    return { kind: "error", message: `limit must be an integer from ${low} to ${high}` };
  }
  return { kind: "ok", limit: raw };
}

/** True when `value` is a number for which `Number.isInteger` holds, between the bounds (specs/search-tool.md#validation). */
function isIntegerBetween(value: unknown, low: number, high: number): value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  return value >= low && value <= high;
}
