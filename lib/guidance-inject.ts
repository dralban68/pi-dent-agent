import {
  GUIDANCE_CUSTOM_TYPE,
  childGuidance,
  guidanceContent,
  sessionRules,
  type ModelGuidance,
} from "./model-guidance.ts";
import type { InventoryModel } from "./model-string.ts";
import { billingNote, type BillingView } from "./billing-text.ts";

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

/** The text whose rules are in effect (specs/model-guidance.md#guidance-message). */
function rulesCarrier(texts: readonly string[], note: string | undefined): string | undefined {
  for (const text of texts) {
    if (note === undefined || !text.endsWith(note)) {
      return text;
    }
  }
  return undefined;
}

/** Whether a content's rules are those in effect (specs/model-guidance.md#guidance-message). */
function rulesInEffect(carrier: string | undefined, rules: string, note: string): boolean {
  if (carrier === undefined) return false;
  if (carrier === rules) return true;
  const end = carrier.indexOf(`${note}\n\n`);
  return end !== -1 && carrier.slice(end + note.length + 2) === rules;
}

/** The no-rules text (specs/model-guidance.md#guidance-message). */
function noRulesText(model: string): string {
  return `No guidance rules apply to ${model}.`;
}

/** The guidance message content to inject into the main session (specs/model-guidance.md#guidance-message). */
export function guidanceToInject(
  guidance: ModelGuidance,
  available: readonly InventoryModel[],
  model: string | undefined,
  branch: Branch,
  billing?: BillingView,
): string | undefined {
  const content = guidanceContent(guidance, available, model, billing);
  const texts = guidanceTexts(branch);
  const [latest] = texts;
  const rules = sessionRules(guidance, model).join("\n\n");
  const note = billing ? billingNote(billing) : undefined;
  const carrier = rulesCarrier(texts, note);

  // specs/model-guidance.md#guidance-message
  if (rules === "" && carrier !== undefined && model !== undefined && guidance.rules.length > 0) {
    const text = noRulesText(model);
    if (latest !== undefined && latest.endsWith(text) && latest.startsWith(content)) {
      return undefined;
    }
    return content === "" ? text : `${content}\n\n${text}`;
  }

  if (latest === content) {
    return undefined;
  }
  if (content === "") {
    return undefined;
  }
  if (latest === undefined || !billing) {
    return content;
  }

  const billingText = childGuidance(guidance, available, billing);
  if (billingText === "") {
    return content;
  }
  const billingOnBranch = latest.startsWith(billingText);
  // specs/model-guidance.md#guidance-message
  if (rules === "") {
    return billingOnBranch ? undefined : content;
  }
  if (note === undefined || !rulesInEffect(carrier, rules, note)) {
    return content;
  }
  // specs/model-guidance.md#guidance-message
  return billingOnBranch ? undefined : billingText;
}

/** The deferred `session_start` injection's text (specs/model-guidance.md#guidance-message). */
export function billingTextToInject(
  guidance: ModelGuidance,
  available: readonly InventoryModel[],
  branch: Branch,
  billing?: BillingView,
): string | undefined {
  // specs/model-guidance.md#guidance-message: items 1 and 2.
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
