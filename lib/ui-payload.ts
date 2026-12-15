import { isJsonCompatible } from "./script-render.ts";

/** The payload cap of one UI message or return value (specs/plugin-ui.md#dent-ui). */
const UI_PAYLOAD_CAP_BYTES = 262_144;

/** The failure a program receives, its `code` beside the message (specs/plugin-ui.md#dent-ui). */
const codedError = (code: "invalid-value" | "value-too-large", message: string) =>
  Object.assign(new Error(message), { code });
/**
 * The message of a value that is not a JSON value, for its label (specs/plugin-ui.md#dent-ui); a
 * function gets the note on how to deliver it.
 */
const nonJsonValueMessage = (value: unknown, label: string): string =>
  typeof value === "function"
    ? `${label} must be a JSON-compatible value — it was a function; export the value itself (call the function top-level and return or export default its result)`
    : `${label} must be a JSON-compatible value (got ${typeof value})`;
export const serializeUiJson = (value: unknown, label: string): string => {
  let compatible: boolean;
  try {
    compatible = isJsonCompatible(value);
  } catch {
    // Why: a property getter that throws makes the value not JSON-compatible.
    throw codedError("invalid-value", nonJsonValueMessage(value, label));
  }
  if (!compatible) {
    throw codedError("invalid-value", nonJsonValueMessage(value, label));
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw codedError("invalid-value", nonJsonValueMessage(value, label));
  }
  if (typeof json !== "string") {
    throw codedError("invalid-value", nonJsonValueMessage(value, label));
  }
  if (Buffer.byteLength(json, "utf8") > UI_PAYLOAD_CAP_BYTES) {
    throw codedError("value-too-large", `${label} exceeds ${UI_PAYLOAD_CAP_BYTES} bytes`);
  }
  return json;
};

/** The thrown value's own string `code`, read through its own property (specs/plugin-ui.md#ui-feed). */
export const ownStringCode = (thrown: unknown): string | undefined => {
  if (typeof thrown !== "object" || thrown === null) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(thrown, "code")) return undefined;
    const code: unknown = Reflect.get(thrown, "code");
    return typeof code === "string" ? code : undefined;
    // ast-grep-ignore: no-catch-return-silently -- specs/plugin-ui.md#ui-feed: a throwing getter reads as absent
  } catch {
    return undefined;
  }
};

/** The outcome of a plugin UI call's return value, classified before cloning (specs/plugin-ui.md#ui-feed). */
export type UiReturnOutcome =
  | { ok: true; json: string }
  | { ok: false; error: string; code: "invalid-value" | "value-too-large" };

/** Classify a plugin UI call's raw return value; `undefined` maps to `null` (specs/plugin-ui.md#ui-feed). */
export const classifyUiReturn = (rawExported: unknown): UiReturnOutcome => {
  if (rawExported === undefined) return { ok: true, json: "null" };
  try {
    return { ok: true, json: serializeUiJson(rawExported, "Return value") };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: ownStringCode(err) === "value-too-large" ? "value-too-large" : "invalid-value",
    };
  }
};
