import {
  GUIDANCE_CUSTOM_TYPE,
  childGuidance,
  guidanceContent,
  sessionRules,
  type ModelGuidance,
} from "./model-guidance.ts";
import type { InventoryModel } from "./model-string.ts";
import type { BillingView } from "./billing-text.ts";

type Branch = readonly { type: string; customType?: string; content?: unknown }[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTextContent(value: unknown): value is { type: "text"; text: string } {
  return isRecord(value) && value.type === "text" && typeof value.text === "string";
}

function extractEntryText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (isTextContent(part)) {
        texts.push(part.text);
      }
    }
    return texts.join("");
  }
  return undefined;
}

/**
 * The texts of the guidance messages after the latest compaction entry (the whole
 * branch without one), newest first.
 */
function guidanceTexts(branch: Branch): string[] {
  const texts: string[] = [];
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || entry.type === "compaction") break;
    if (entry.type === "custom_message" && entry.customType === GUIDANCE_CUSTOM_TYPE) {
      const text = extractEntryText(entry.content);
      if (text !== undefined) texts.push(text);
    }
  }
  return texts;
}

/**
 * Determine the guidance message content to inject into the main session, or
 * undefined if no content is produced (guidanceContent is empty) or the branch
 * already holds it: as its latest guidance message, or as the guidance billing
 * text of the deferred `session_start` injection whose predecessor is the rules
 * (specs/model-guidance.md#guidance-message).
 */
export function guidanceToInject(
  guidance: ModelGuidance,
  available: readonly InventoryModel[],
  model: string | undefined,
  branch: Branch,
  billing?: BillingView,
): string | undefined {
  const content = guidanceContent(guidance, available, model, billing);
  if (content === "") {
    return undefined;
  }

  const [latest, ...earlier] = guidanceTexts(branch);
  if (latest === content) {
    return undefined;
  }
  const billingText = childGuidance(guidance, available, billing);
  const rules = sessionRules(guidance, model).join("\n\n");
  // The rules count as in effect only from the guidance message just before the latest one
  // (specs/model-guidance.md#guidance-message).
  const previous = earlier[0];
  const rulesBefore =
    previous !== undefined && (previous === rules || previous.endsWith(`\n\n${rules}`));

  if (billingText !== "" && rules !== "" && latest === billingText && rulesBefore) {
    return undefined;
  }

  return content;
}

/**
 * Determine the guidance billing text of the deferred `session_start` injection,
 * or undefined when it is empty or the latest guidance message already begins
 * with it (specs/model-guidance.md#guidance-message).
 */
export function billingTextToInject(
  guidance: ModelGuidance,
  available: readonly InventoryModel[],
  branch: Branch,
  billing?: BillingView,
): string | undefined {
  // The billing sections a session without rules receives: items 1 and 2 of the
  // guidance message content.
  const text = childGuidance(guidance, available, billing);
  if (text === "") {
    return undefined;
  }

  const [latest] = guidanceTexts(branch);
  if (latest !== undefined && latest.startsWith(text)) {
    return undefined;
  }

  return text;
}
