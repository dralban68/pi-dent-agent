import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { isPlainObject } from "./util.ts";

/** A value converted to pi's JSON types; `toJsonObject` always yields a JSON object form. */
function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (const item of value) {
      const converted = toJsonValue(item);
      if (converted === undefined) return undefined;
      out.push(converted);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      const converted = toJsonValue(v);
      if (converted === undefined) return undefined;
      out[k] = converted;
    }
    return out;
  }
  return undefined;
}

/** The value as a `JsonObject`, or an empty one when it has no JSON object form. */
export function toJsonObject(value: unknown): JsonObject {
  if (!isPlainObject(value)) return {};
  const converted = toJsonValue(value);
  return converted !== undefined && isPlainObject(converted) ? converted : {};
}
