import assert from "node:assert/strict";
import { test } from "node:test";
import type { BootConfig } from "../../lib/config.ts";
import { GuidanceController, type GuidanceContext } from "../../lib/guidance-controller.ts";
import {
  GUIDANCE_CUSTOM_TYPE,
  type ModelGuidance,
  parseModelGuidance,
} from "../../lib/model-guidance.ts";
import type { InventoryModel } from "../../lib/model-string.ts";
import {
  FakeBus,
  FakePurse,
  FakeTimers,
  NOW,
  entry,
  model,
  reply,
  tick,
} from "../billing/fakes.ts";
import { at } from "../support/must.ts";

/**
 * Model guidance per specs/model-guidance.md#guidance-message: `session_start` injects the
 * session rules at once, and a deferred injection follows once a billing poll has an outcome other
 * than `not-ready`, carrying the billing lines the rules went out without.
 */

interface Branch {
  type: string;
  customType?: string;
  content?: unknown;
}

/** Parsed guidance of one `modelGuidance` configuration, as the extension builds it at boot. */
function guidanceOf(
  models: Record<string, { when: string }>,
  rules: Array<{ match: string; rule: string }> = [],
): ModelGuidance {
  const config: BootConfig = {
    merged: { modelGuidance: { models, rules } },
    layers: {},
    projectRoot: "/proj",
    diagnostics: [],
    liveness: { idleTimeoutMs: 0, absoluteTimeoutMs: 0 },
  };
  const { guidance, diagnostics } = parseModelGuidance(config);
  assert.deepEqual(diagnostics, [], JSON.stringify(diagnostics));
  return guidance;
}

const guidance: ModelGuidance = guidanceOf(
  {
    "anthropic/opus": { when: "hard problems" },
    "google/flash": { when: "quick edits" },
  },
  [
    { match: "^anthropic/", rule: "think twice" },
    { match: "^google/", rule: "ask first" },
  ],
);
const inventory = [
  { provider: "anthropic", id: "opus" },
  { provider: "google", id: "flash" },
];
const opus = { provider: "anthropic", id: "opus" };
const flash = { provider: "google", id: "flash" };

const PLAIN = "think twice";

function setup(options: { guidance?: ModelGuidance; inventory?: InventoryModel[] } = {}) {
  const configured = options.guidance ?? guidance;
  const available = options.inventory ?? inventory;
  const bus = new FakeBus();
  const purse = new FakePurse(bus);
  const timers = new FakeTimers();
  const branch: Branch[] = [];
  const sent: string[] = [];
  const ctl = new GuidanceController({
    guidance: configured,
    billingEnabled: true,
    bus,
    timeZone: "UTC",
    timers,
    now: () => NOW,
    send: (message) => {
      assert.equal(message.customType, GUIDANCE_CUSTOM_TYPE);
      assert.equal(message.display, true);
      sent.push(message.content);
      branch.push({
        type: "custom_message",
        customType: message.customType,
        content: message.content,
      });
    },
  });
  const ctx = (sessionModel = opus): GuidanceContext => ({
    model: sessionModel,
    sessionManager: { getBranch: () => branch },
    modelRegistry: { getAvailable: () => available },
  });
  const billingReply = () =>
    reply({
      anthropic: entry({ models: { opus: model(5, 25) } }),
      google: entry({ models: { flash: model(0.5, 3) } }),
    });
  return { bus, purse, timers, branch, sent, ctl, ctx, billingReply };
}

test("session_start injects the rules at once, before any poll has answered", () => {
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  assert.deepEqual(s.sent, [PLAIN], "synchronously, billed or not");
});

test("a not-ready poll answer injects nothing more", async () => {
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.deepEqual(s.sent, [PLAIN], "not-ready is not an answer");
});

test("a poll that ends without an answer adds no billing lines", async () => {
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  // The service disappears: the next poll, which a change notification starts, ends immediately
  // without a pending answer, and the deferred injection has no billing text to add.
  s.purse.bus.listeners.delete("purse:query:v1");
  s.bus.notify(["anthropic"]);
  await tick();
  assert.deepEqual(s.sent, [PLAIN], "unchanged content is not injected twice");
});

test("the deferred injection carries the billing text, and a later model_select adds nothing", async () => {
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  // purse became ready: the next poll's answer is the deferred injection's occasion.
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 2);
  assert.match(
    at(s.sent, 1),
    /^Model billing:\n- anthropic\/opus: \[\$5\/\$25; unknown\]\n- google\/flash: \[\$0\.5\/\$3; unknown\]\n\n/u,
  );
  assert.doesNotMatch(at(s.sent, 1), /think twice/u, "the billing text alone");
  await s.ctl.modelSelect(s.ctx(), opus);
  assert.equal(s.sent.length, 2, "the rules and the billing text are both on the branch");
});

test("a second poll's figures reach the session as the billing text alone", async () => {
  // specs/model-guidance.md#guidance-message: a billing text carries no rules, so a model_select
  // after new figures keeps the rules on the branch and sends the billing text alone.
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.deepEqual(s.sent, [PLAIN], "the rules at once");
  // The poll answers with the fixture figures: the deferred injection carries the billing text.
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 2, JSON.stringify(s.sent));
  assert.match(at(s.sent, 1), /- anthropic\/opus: \[\$5\/\$25; unknown\]/u);
  // The next figures arrive on a change notification's cached query, which injects nothing.
  s.purse.answer = () =>
    reply({
      anthropic: entry({ models: { opus: model(9, 40) } }),
      google: entry({ models: { flash: model(1, 7) } }),
    });
  s.bus.notify(["anthropic", "google"]);
  await tick();
  await tick();
  assert.equal(s.sent.length, 2, "billing data changing on its own never injects");
  await s.ctl.modelSelect(s.ctx(), opus);
  assert.equal(s.sent.length, 3, JSON.stringify(s.sent));
  assert.match(
    at(s.sent, 2),
    /^Model billing:\n- anthropic\/opus: \[\$9\/\$40; unknown\]\n- google\/flash: \[\$1\/\$7; unknown\]\n\n/u,
  );
  assert.doesNotMatch(at(s.sent, 2), /think twice/u, "the rules went out already");
  // Both are on the branch now: another event of the same model injects nothing.
  await s.ctl.modelSelect(s.ctx(), opus);
  assert.equal(s.sent.length, 3, JSON.stringify(s.sent));
});

test("a model change back to the first model injects after the deferred billing text", async () => {
  // specs/model-guidance.md#guidance-message: the skip reads the newest text that carries rules, so
  // the first model's rules come back although they went out before the other model's.
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.deepEqual(s.sent, [PLAIN], "the first model's rules");
  // The poll is still not ready when the model changes to the other one.
  await s.ctl.modelSelect(s.ctx(flash), flash);
  assert.deepEqual(s.sent.slice(1), ["ask first"], "the other model's rules");
  // The poll answers: the deferred injection carries the billing text alone.
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 3, JSON.stringify(s.sent));
  assert.match(at(s.sent, 2), /^Model billing:/u);
  // Back to the first model: its rules are not those the billing text went out after.
  await s.ctl.modelSelect(s.ctx(), opus);
  assert.equal(s.sent.length, 4, JSON.stringify(s.sent));
  assert.match(at(s.sent, 3), /\n\nthink twice$/u, "the billing text and the rules");
});

test("a model change to a model whose rules are none says those in effect no longer apply", async () => {
  // specs/model-guidance.md#guidance-message: the content has no rules of its own while the branch
  // carries another model's, so the injection carries the billing text and the text saying they no
  // longer apply, instead of leaving the model with the rules it saw last.
  const noRules = { provider: "x", id: "y" };
  const s = setup({
    guidance: guidanceOf(
      {
        "anthropic/opus": { when: "hard problems" },
        "google/flash": { when: "quick edits" },
        "x/y": { when: "nothing to follow" },
      },
      [
        { match: "^anthropic/", rule: "think twice" },
        { match: "^google/", rule: "ask first" },
      ],
    ),
    inventory: [...inventory, noRules],
  });
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.deepEqual(s.sent, [PLAIN], "the first model's rules");
  // The poll answers: the deferred injection carries the billing text alone.
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 2, JSON.stringify(s.sent));
  const billing = at(s.sent, 1);
  assert.match(billing, /^Model billing:/u);
  // The model changes to one whose rules are none: the notice follows the billing text.
  await s.ctl.modelSelect(s.ctx(noRules), noRules);
  assert.equal(s.sent.length, 3, JSON.stringify(s.sent));
  assert.equal(at(s.sent, 2), `${billing}\n\nNo guidance rules apply to x/y.`);
  // The notice is the latest message: another event of the same model injects nothing.
  await s.ctl.modelSelect(s.ctx(noRules), noRules);
  assert.equal(s.sent.length, 3, "the notice went out already");
  // Back to the first model: its rules are not those in effect.
  await s.ctl.modelSelect(s.ctx(), opus);
  assert.equal(s.sent.length, 4, JSON.stringify(s.sent));
  assert.match(at(s.sent, 3), /\n\nthink twice$/u, "the billing text and the rules");
});

test("a compaction during the wait leaves the deferred billing text to inject", async () => {
  // specs/model-guidance.md#guidance-message: the skip reads the branch after its latest compaction.
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.deepEqual(s.sent, [PLAIN]);
  s.branch.push({ type: "compaction" });
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 2, JSON.stringify(s.sent));
  assert.match(at(s.sent, 1), /^Model billing:/u);
});

test("a session_start whose poll ends at once adds no second copy of the billing text", async () => {
  // specs/model-guidance.md#guidance-message: the handler's message is computed at the event, from
  // held billing as it stands before the poll it starts answers, so it goes out before a deferred
  // injection that poll releases inside the handler, which then finds it already on the branch.
  const s = setup();
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  // The poll answers: the deferred injection carries the billing text.
  s.purse.answer = s.billingReply;
  s.bus.notify(["anthropic"]);
  await tick();
  assert.equal(s.sent.length, 2, JSON.stringify(s.sent));
  // A session_start whose poll is still not ready registers a deferred injection of its own.
  s.purse.answer = () => reply({}, { status: "not-ready" });
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.equal(s.sent.length, 2, "the branch already carries the rules and the billing text");
  // The branch as a compaction leaves it: the guidance message goes out of its window, and the
  // session_compact injection is still waiting on its own cached query.
  s.branch.push({ type: "compaction" });
  // The service goes away: the poll ends without an answer and releases the deferred injection
  // while the handler still runs.
  s.purse.bus.listeners.delete("purse:query:v1");
  s.ctl.sessionStart(s.ctx());
  await tick();
  assert.equal(s.sent.length, 3, JSON.stringify(s.sent));
  const billing = at(s.sent, 1);
  assert.match(billing, /^Model billing:/u);
  assert.equal(
    at(s.sent, 2),
    `${billing}\n\n${PLAIN}`,
    "one message of the billing text and the rules, not the billing text twice",
  );
  assert.equal(
    s.sent.filter((text) => text.startsWith("Model billing:")).length,
    2,
    "one copy of the billing text per injection",
  );
});
