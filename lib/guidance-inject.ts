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
 * The text whose rules are in effect (specs/model-guidance.md#guidance-message): the newest guidance
 * message that is not the billing text alone, or undefined when the branch carries none. A text
 * that ends with the billing note carries no rules and supersedes none.
 */
function rulesCarrier(texts: readonly string[], note: string | undefined): string | undefined {
  for (const text of texts) {
    if (note === undefined || !text.endsWith(note)) {
      return text;
    }
  }
  return undefined;
}

/**
 * Whether a content's rules are those in effect (specs/model-guidance.md#guidance-message): the
 * newest message that is not the billing text alone carries exactly them, either on their own or
 * after a billing text, which ends at the first billing note followed by a blank line.
 */
function rulesInEffect(carrier: string | undefined, rules: string, note: string): boolean {
  if (carrier === undefined) return false;
  if (carrier === rules) return true;
  const end = carrier.indexOf(`${note}\n\n`);
  return end !== -1 && carrier.slice(end + note.length + 2) === rules;
}

/**
 * The text that tells a model with no rules of its own that those in effect do not apply
 * (specs/model-guidance.md#guidance-message).
 */
function noRulesText(model: string): string {
  return `No guidance rules apply to ${model}.`;
}

/**
 * Determine the guidance message content to inject into the main session, or
 * undefined if no content is produced (guidanceContent is empty) or the branch
 * already holds it: as its latest guidance message, as the guidance billing text
 * the latest message begins with, as the billing text the rules in effect leave
 * to send, or as the text telling a model with no rules of its own that those in
 * effect do not apply (specs/model-guidance.md#guidance-message).
 */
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

  // A model with no rules of its own is told that another model's rules, the ones in effect, no
  // longer apply, even when the latest message is the content itself; without it the last rules it
  // saw would keep applying to it.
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
  // Without rules the content is the guidance billing text alone.
  if (rules === "") {
    return billingOnBranch ? undefined : content;
  }
  if (note === undefined || !rulesInEffect(carrier, rules, note)) {
    return content;
  }
  // The rules are on the branch already: the billing text it lacks goes out on its own.
  return billingOnBranch ? undefined : billingText;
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
