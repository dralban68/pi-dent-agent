import { isJsonCompatible } from "./script-render.ts";

/** The payload cap of one UI message or return value (specs/plugin-ui.md#dent-ui). */
const UI_PAYLOAD_CAP_BYTES = 262_144;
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
    throw new Error(nonJsonValueMessage(value, label));
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new Error(nonJsonValueMessage(value, label));
  }
  if (typeof json !== "string") {
    throw new Error(nonJsonValueMessage(value, label));
  }
  if (Buffer.byteLength(json, "utf8") > UI_PAYLOAD_CAP_BYTES) {
    throw new Error(`${label} exceeds ${UI_PAYLOAD_CAP_BYTES} bytes`);
  }
  return json;
};
