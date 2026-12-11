import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GUIDANCE_CUSTOM_TYPE,
  type ModelGuidance,
  childGuidance,
  guidanceContent,
} from "../../lib/model-guidance.ts";
import type { InventoryModel } from "../../lib/model-string.ts";
import { billingTextToInject, guidanceToInject } from "../../lib/guidance-inject.ts";
import { readReply } from "../../lib/billing-entry.ts";
import type { BillingView } from "../../lib/billing-text.ts";
import { entry, model as billingModel, reply } from "../billing/fakes.ts";

const guidance: ModelGuidance = {
  entries: [
    {
      key: "anthropic/claude-3-5-haiku",
      provider: "anthropic",
      id: "claude-3-5-haiku",
      when: "quick edits",
    },
  ],
  rules: [
    {
      match: /haiku/u,
      rule: "verify fast model output",
    },
  ],
};

const available: InventoryModel[] = [
  { provider: "anthropic", id: "claude-3-5-haiku" },
  { provider: "google", id: "gemini-flash" },
];

const model = "anthropic/claude-3-5-haiku";

const expectedContent = guidanceContent(guidance, available, model);

test("inactive (no model entries, no matching rules) → undefined", () => {
  const empty: ModelGuidance = { entries: [], rules: [] };
  assert.equal(guidanceToInject(empty, available, model, []), undefined);
  assert.equal(
    guidanceToInject(empty, available, model, [
      { type: "custom_message", customType: GUIDANCE_CUSTOM_TYPE, content: "other" },
    ]),
    undefined,
  );
});

test("rules-only matches session model → content", () => {
  const rulesOnly: ModelGuidance = {
    entries: [],
    rules: [{ match: /haiku/u, rule: "verify fast model output" }],
  };
  assert.equal(
    guidanceToInject(rulesOnly, available, "anthropic/claude-3-5-haiku", []),
    "verify fast model output",
  );
  assert.equal(guidanceToInject(rulesOnly, available, "openai/gpt-4o", []), undefined);
});

test("empty branch → content", () => {
  assert.equal(guidanceToInject(guidance, available, model, []), expectedContent);
});

test("branch with an identical guidance custom_message after the last compaction → undefined", () => {
  const branchWithCompaction = [
    { type: "message" },
    { type: "compaction" },
    { type: "custom_message", customType: GUIDANCE_CUSTOM_TYPE, content: expectedContent },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branchWithCompaction), undefined);

  const branchWithoutCompaction = [
    { type: "message" },
    { type: "custom_message", customType: GUIDANCE_CUSTOM_TYPE, content: expectedContent },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branchWithoutCompaction), undefined);
});

test("identical message only BEFORE the last compaction → content", () => {
  const branch = [
    { type: "custom_message", customType: GUIDANCE_CUSTOM_TYPE, content: expectedContent },
    { type: "compaction" },
    { type: "message" },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branch), expectedContent);
});

test("different content after compaction → content", () => {
  const branch = [
    { type: "compaction" },
    {
      type: "custom_message",
      customType: GUIDANCE_CUSTOM_TYPE,
      content: "Model guidance:\n- old: previous content",
    },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branch), expectedContent);
});

test("array content form compares by joined text", () => {
  const splitIndex = 15;
  const branchMatching = [
    {
      type: "custom_message",
      customType: GUIDANCE_CUSTOM_TYPE,
      content: [
        { type: "text", text: expectedContent.slice(0, splitIndex) },
        { type: "image", data: "ignored" },
        { type: "text", text: expectedContent.slice(splitIndex) },
      ],
    },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branchMatching), undefined);

  const branchNonMatching = [
    {
      type: "custom_message",
      customType: GUIDANCE_CUSTOM_TYPE,
      content: [{ type: "text", text: "different joined text" }],
    },
  ];
  assert.equal(guidanceToInject(guidance, available, model, branchNonMatching), expectedContent);
});

test("no guided model in the inventory: the message carries rules only, with no Model guidance section", () => {
  assert.equal(guidanceToInject(guidance, [], model, []), "verify fast model output");
  assert.equal(guidanceToInject(guidance, [], "google/gemini-flash", []), undefined);
});

// ------------------------------------------------------------ deferred billing injection

function billingViewOf(input: number, output: number): BillingView {
  const read = readReply(
    reply({ anthropic: entry({ models: { "claude-3-5-haiku": billingModel(input, output) } }) }),
    ["anthropic"],
  );
  assert.ok(read, "the fixture reply is valid");
  return { zone: "UTC", entries: read.entries };
}

const billing = billingViewOf(5, 25);
const billingText = childGuidance(guidance, available, billing);
const billingContent = guidanceContent(guidance, available, model, billing);
const message = (content: string) => [
  { type: "custom_message", customType: GUIDANCE_CUSTOM_TYPE, content },
];
const rulesMessage = message("verify fast model output");
const billingMessage = message(billingText);

/** The guidance billing text of other billing data, its figures the only difference. */
const laterBillingText = childGuidance(guidance, available, billingViewOf(9, 40));

const staleText =
  "Model billing:\n- anthropic/claude-3-5-haiku: [$9/$9; unknown]\n\nChoose by stated use first";

test("the content is the guidance billing text, a blank line, then the rules", () => {
  // specs/model-guidance.md#guidance-message: items 1 and 2 are the guidance billing text, item 3
  // the rules.
  assert.match(
    billingText,
    /^Model billing:\n- anthropic\/claude-3-5-haiku: \[\$5\/\$25; unknown\]/u,
  );
  assert.match(billingText, /unknown or untracked\.$/u);
  assert.equal(billingContent, `${billingText}\n\nverify fast model output`);
  assert.match(guidanceContent(guidance, available, model, billing), /verify fast model output$/u);
});

test("the billing text is not injected while the branch already carries it", () => {
  // specs/model-guidance.md#guidance-message: the deferred injection is skipped when the latest
  // message's text begins with the guidance billing text.
  assert.equal(billingTextToInject(guidance, available, [], billing), billingText);
  assert.equal(billingTextToInject(guidance, available, rulesMessage, billing), billingText);
  assert.equal(billingTextToInject(guidance, available, billingMessage, billing), undefined);
  assert.equal(
    billingTextToInject(guidance, available, message(billingContent), billing),
    undefined,
    "a whole message beginning with the billing text",
  );
  assert.equal(
    billingTextToInject(guidance, available, message(staleText), billing),
    billingText,
    "other billing data is news",
  );
  assert.equal(billingTextToInject(guidance, available, rulesMessage, undefined), undefined);
});

test("the rules and the billing text as two messages are not injected again", () => {
  // specs/model-guidance.md#guidance-message: with the rules in effect, only the billing text the
  // latest message lacks goes out.
  assert.equal(
    guidanceToInject(guidance, available, model, [...rulesMessage, ...billingMessage], billing),
    undefined,
  );
  assert.equal(
    guidanceToInject(guidance, available, model, message(billingContent), billing),
    undefined,
    "one message with the whole content",
  );
  assert.equal(
    guidanceToInject(guidance, available, model, [...rulesMessage, ...message(staleText)], billing),
    billingContent,
    "other billing data is news",
  );
  assert.equal(
    guidanceToInject(guidance, available, model, billingMessage, billing),
    billingContent,
    "the rules are missing from the branch",
  );
  assert.equal(
    guidanceToInject(guidance, available, model, rulesMessage, billing),
    billingText,
    "the rules are on the branch: only the billing text goes out",
  );
});

test("a later billing text goes out alone while the rules stay in effect", () => {
  // specs/model-guidance.md#guidance-message: a billing text carries no rules, so the rules in
  // effect survive it and only the billing text the latest message lacks is injected.
  assert.notEqual(laterBillingText, billingText);
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...rulesMessage, ...message(laterBillingText)],
      billing,
    ),
    billingText,
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...rulesMessage, ...message(laterBillingText), ...billingMessage],
      billing,
    ),
    undefined,
    "the rules survive every billing text the branch holds",
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...rulesMessage, ...message(laterBillingText), ...message("another rule")],
      billing,
    ),
    billingContent,
    "another rule ends the rules in effect",
  );
});

test("the rules count from the newest message that carries them, past the billing texts", () => {
  // specs/model-guidance.md#guidance-message: the skip reads the newest text that is not the
  // billing note alone, which carries the rules either on their own or after a blank line.
  assert.equal(
    guidanceToInject(guidance, available, model, [...rulesMessage, ...billingMessage], billing),
    undefined,
    "the rules are the message just before the billing text",
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...message("older rules"), ...rulesMessage, ...billingMessage],
      billing,
    ),
    undefined,
    "a message further back changes nothing",
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...message(`${laterBillingText}\n\nverify fast model output`), ...billingMessage],
      billing,
    ),
    undefined,
    "a billing text and the rules in one message before it",
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...rulesMessage, ...message("another rule"), ...billingMessage],
      billing,
    ),
    billingContent,
    "the rules two messages back are not in effect after another one",
  );
});

test("a model whose rules are the tail of those in effect receives its own", () => {
  // specs/model-guidance.md#guidance-message: a text carries the rules only when it is them, or a
  // billing text, a blank line, then exactly them; a tail of the rules carried is not them.
  const twoRules: ModelGuidance = {
    entries: guidance.entries,
    rules: [
      { match: /^p\/a$/u, rule: "R1 only for a" },
      { match: /.*/u, rule: "R2 for all" },
    ],
  };
  const first = message(guidanceContent(twoRules, available, "p/a", billing));
  assert.equal(
    guidanceToInject(twoRules, available, "p/b", first, billing),
    `${billingText}\n\nR2 for all`,
    "with a billing text",
  );
  assert.equal(
    guidanceToInject(twoRules, available, "p/b", message("R1 only for a\n\nR2 for all")),
    "R2 for all",
    "without a billing text",
  );
  assert.equal(
    guidanceToInject(
      twoRules,
      available,
      "p/b",
      [...first, ...message(`${billingText}\n\nR2 for all`)],
      billing,
    ),
    undefined,
    "its own rules after the billing text are in effect",
  );
});

test("the rules before a compaction are not those the billing text went out after", () => {
  // specs/model-guidance.md#guidance-message: the skip reads the messages after the latest compaction.
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      model,
      [...rulesMessage, { type: "compaction" }, ...billingMessage],
      billing,
    ),
    billingContent,
  );
});

test("a model whose rules are none is told those in effect do not apply", () => {
  // specs/model-guidance.md#guidance-message: the content has no rules of its own while the branch
  // carries another model's, so the injection says they no longer apply.
  const other = "google/gemini-flash";
  const notice = `No guidance rules apply to ${other}.`;
  assert.equal(
    guidanceToInject(guidance, available, other, rulesMessage, billing),
    `${billingText}\n\n${notice}`,
    "the billing text, then the notice",
  );
  assert.equal(
    guidanceToInject(guidance, available, other, message(billingContent), billing),
    `${billingText}\n\n${notice}`,
    "another model's rules and the billing text in one message",
  );
  assert.equal(
    guidanceToInject(guidance, available, other, message(`${billingText}\n\n${notice}`), billing),
    undefined,
    "the notice is the latest message",
  );
  assert.equal(
    guidanceToInject(guidance, available, other, message(notice), billing),
    `${billingText}\n\n${notice}`,
    "the notice alone is the latest message: the billing text it lacks goes out with it",
  );
  assert.equal(
    guidanceToInject(
      guidance,
      available,
      other,
      message(`${laterBillingText}\n\n${notice}`),
      billing,
    ),
    `${billingText}\n\n${notice}`,
    "the notice after other billing data: the new billing text goes out with it",
  );
  assert.equal(
    guidanceToInject(guidance, available, other, rulesMessage),
    notice,
    "without a billing text the notice goes out alone",
  );
  assert.equal(
    guidanceToInject(guidance, available, other, []),
    undefined,
    "no rules in effect: no notice",
  );
  assert.equal(
    guidanceToInject({ ...guidance, rules: [] }, available, other, rulesMessage),
    undefined,
    "no guidance rule configured: no notice",
  );
  assert.equal(
    guidanceToInject(guidance, available, undefined, rulesMessage),
    undefined,
    "a session without a model receives no notice",
  );
});
