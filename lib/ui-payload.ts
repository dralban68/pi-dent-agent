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
  if (!isJsonCompatible(value)) {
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

/**
 * The code of a return value's failure message from the worker, which passes only the message
 * (specs/plugin-ui.md#ui-feed). Why: the two messages above are this module's own, one per code.
 */
export const returnFailureCode = (message: string): "invalid-value" | "value-too-large" =>
  message.startsWith("Return value exceeds ") ? "value-too-large" : "invalid-value";
