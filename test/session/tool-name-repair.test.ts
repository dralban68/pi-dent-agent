import "../support/no-pi-dent-dir.ts";
import "../support/isolate-session-store.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getApiProvider,
  registerFauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { registerToolNameRepair } from "../../lib/tool-name-repair.ts";
import {
  declareGlobalPlugins,
  loadIndexFactory,
  sandbox,
  type Sandbox,
} from "../support/index-host.ts";
import { must } from "../support/must.ts";

/**
 * specs/tool-name-repair.md#repair, in real host sessions on a scripted faux provider: what each
 * call ran as is read from the tool results of the next model request.
 */

const factory = await loadIndexFactory();
const faux = registerFauxProvider({ models: [{ id: "m" }], tokensPerSecond: 100000 });
after(() => faux.unregister());
const realCreate = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (options) => {
  const runtime = await realCreate(options);
  runtime.registerProvider(faux.models[0].provider, {
    apiKey: "k",
    baseUrl: "http://faux.invalid",
    api: faux.api as never,
    streamSimple: must(getApiProvider(faux.api as never)).streamSimple as never,
    models: [
      {
        id: "m",
        name: "m",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 4096,
      },
    ],
  });
  return runtime;
};
const model = faux.getModel();

interface Outcome {
  name: string;
  isError: boolean;
  text: string;
}

type Call = [name: string, args: Record<string, unknown>];

/** The step that makes `calls` at once, and the step after it, which reports what they returned. */
function callsThenDone(
  calls: Call[],
  report: (messages: readonly unknown[]) => void,
): FauxResponseStep[] {
  return [
    () =>
      fauxAssistantMessage(
        calls.map(([name, args]) => fauxToolCall(name, args as never)),
        { stopReason: "toolUse" },
      ),
    (context: { messages: readonly unknown[] }) => {
      report(context.messages);
      return fauxAssistantMessage("done");
    },
  ] as FauxResponseStep[];
}

function outcomes(messages: readonly unknown[]): Outcome[] {
  return (
    messages as {
      role: string;
      toolName: string;
      isError: boolean;
      content: { text?: string }[];
    }[]
  )
    .filter((message) => message.role === "toolResult")
    .map(({ toolName, isError, content }) => ({
      name: toolName,
      isError,
      text: content.map((part) => part.text ?? "").join(""),
    }));
}

function callsOf(messages: readonly unknown[]): unknown[] {
  return (messages as { role: string; content: { type: string }[] }[])
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content.filter((part) => part.type === "toolCall"))
    .map((part) => {
      const { name, arguments: args } = part as unknown as { name: string; arguments: unknown };
      return [name, args];
    });
}

async function openSession(
  box: Sandbox,
  extension: (pi: ExtensionAPI) => Promise<void> | void,
  tools?: string[],
) {
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: box.project,
    agentDir: box.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "x",
    extensionFactories: [extension],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: box.project,
    modelRuntime: await ModelRuntime.create({ refreshOnCreate: false }),
    model,
    ...(tools === undefined ? {} : { tools }),
    resourceLoader: loader,
    sessionManager: SessionManager.create(box.project, join(box.root, "sessions")),
    settingsManager,
  });
  await session.bindExtensions({});
  return session;
}

/** A plugin `acme` whose one skill's body is `SKILL-BODY`. */
function declareSkill(box: Sandbox): void {
  const root = join(box.root, "acme");
  mkdirSync(join(root, "skills", "greet"), { recursive: true });
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({ name: "acme", version: "1.0.0", description: "d" }),
  );
  writeFileSync(
    join(root, "skills", "greet", "SKILL.md"),
    "---\nname: greet\ndescription: Greets\n---\nSKILL-BODY\n",
  );
  declareGlobalPlugins(box, { acme: { path: root } });
}

// specs/tool-name-repair.md#repair
test("the main session and its child run `skill` as Skill and `READ` as read", async () => {
  const box = sandbox();
  try {
    declareSkill(box);
    const note = join(box.project, "note.txt");
    writeFileSync(note, "NOTE\n");
    const session = await openSession(box, factory);
    try {
      const slips: Call[] = [
        ["skill", { name: "acme:greet" }],
        ["READ", { path: note }],
      ];
      const check = (where: string, results: Outcome[]) => {
        assert.deepEqual(
          results.map(({ name, isError }) => ({ name, isError })),
          [
            { name: "Skill", isError: false },
            { name: "read", isError: false },
          ],
          `${where}: ${JSON.stringify(results)}`,
        );
        assert.match(must(results[0]).text, /SKILL-BODY/, where);
        assert.match(must(results[1]).text, /NOTE/, where);
      };

      let main: readonly unknown[] = [];
      faux.setResponses(callsThenDone(slips, (messages) => (main = messages)));
      await session.prompt("go");
      check("main", outcomes(main));
      assert.deepEqual(callsOf(main), [
        ["Skill", { name: "acme:greet" }],
        ["read", { path: note }],
      ]);

      let child: readonly unknown[] = [];
      const [childCalls, childDone] = callsThenDone(slips, (messages) => (child = messages));
      faux.setResponses([
        () =>
          fauxAssistantMessage(
            [fauxToolCall("agent", { prompt: "P", task: "go", background: false } as never)],
            { stopReason: "toolUse" },
          ),
        must(childCalls),
        must(childDone),
        () => fauxAssistantMessage("done"),
      ]);
      await session.prompt("dispatch");
      check("child", outcomes(child));
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  } finally {
    box.restore();
  }
});

// specs/tool-name-repair.md#repair
test("an exact, ambiguous, unknown or inactive name is left to the host", async () => {
  const box = sandbox();
  try {
    const session = await openSession(
      box,
      (pi) => {
        for (const name of ["Dup", "dup", "Solo", "Asleep"]) {
          pi.registerTool({
            name,
            label: name,
            description: name,
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: "text", text: `ran ${name}` }],
              details: {},
            }),
          });
        }
        registerToolNameRepair(pi);
      },
      ["Dup", "dup", "Solo", "Asleep"],
    );
    try {
      session.setActiveToolsByName(["Dup", "dup", "Solo"]);
      let seen: readonly unknown[] = [];
      const names = ["dup", "Dup", "DUP", "asleep", "sol", "SOLO"];
      faux.setResponses(
        callsThenDone(
          names.map((name): Call => [name, {}]),
          (messages) => (seen = messages),
        ),
      );
      await session.prompt("go");
      assert.deepEqual(outcomes(seen), [
        { name: "dup", isError: false, text: "ran dup" },
        { name: "Dup", isError: false, text: "ran Dup" },
        { name: "DUP", isError: true, text: "Tool DUP not found" },
        { name: "asleep", isError: true, text: "Tool asleep not found" },
        { name: "sol", isError: true, text: "Tool sol not found" },
        { name: "Solo", isError: false, text: "ran Solo" },
      ]);
    } finally {
      session.dispose();
    }
  } finally {
    box.restore();
  }
});

function registerEcho(pi: ExtensionAPI, names: string[]): void {
  for (const name of names) {
    pi.registerTool({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: `ran ${name}` }], details: {} }),
    });
  }
}

// specs/tool-name-repair.md#repair
test("tools changed while the message streams do not affect repair, and call fields survive", async () => {
  const box = sandbox();
  try {
    const session = await openSession(
      box,
      (pi) => {
        registerEcho(pi, ["Dup", "dup", "Solo"]);
        registerToolNameRepair(pi);
      },
      ["Dup", "dup", "Solo"],
    );
    try {
      let seen: readonly unknown[] = [];
      faux.setResponses([
        () => {
          session.setActiveToolsByName(["Dup"]);
          return fauxAssistantMessage(
            [
              { type: "text", text: "calling" },
              fauxToolCall("dup", {}, { id: "c1" }),
              { ...fauxToolCall("solo", {}, { id: "c2" }), thoughtSignature: "sig" },
            ],
            { stopReason: "toolUse" },
          );
        },
        (context: { messages: readonly unknown[] }) => {
          seen = context.messages;
          return fauxAssistantMessage("done");
        },
      ] as FauxResponseStep[]);
      await session.prompt("go");
      assert.deepEqual(
        outcomes(seen).map(({ text }) => text),
        ["ran dup", "ran Solo"],
      );
      const stored = session.sessionManager
        .getEntries()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
        .find((message) => message.role === "assistant");
      assert.deepEqual(must(stored).content, [
        { type: "text", text: "calling" },
        { type: "toolCall", id: "c1", name: "dup", arguments: {} },
        { type: "toolCall", id: "c2", name: "Solo", arguments: {}, thoughtSignature: "sig" },
      ]);
    } finally {
      session.dispose();
    }
  } finally {
    box.restore();
  }
});

// specs/tool-name-repair.md#repair
test("a router that deactivates a tool of its request does not redirect an exact call of it", async () => {
  const box = sandbox();
  try {
    let routed = 0;
    const session = await openSession(
      box,
      (pi) => {
        registerEcho(pi, ["Dup", "dup", "Solo"]);
        pi.registerVirtualModel({
          provider: "router",
          id: "r",
          name: "r",
          route: () => {
            routed += 1;
            pi.setActiveTools(["Dup"]);
            return { model, thinkingLevel: "off" };
          },
        });
        registerToolNameRepair(pi);
      },
      ["Dup", "dup", "Solo"],
    );
    try {
      await session.setModel(must(session.modelRuntime.getModel("router", "r")));
      let seen: readonly unknown[] = [];
      faux.setResponses(
        callsThenDone(
          [
            ["dup", {}],
            ["solo", {}],
          ],
          (messages) => (seen = messages),
        ),
      );
      await session.prompt("go");
      assert.ok(routed > 0, "the request went through the router");
      assert.deepEqual(
        outcomes(seen).map(({ text }) => text),
        ["ran dup", "ran Solo"],
      );
    } finally {
      session.dispose();
    }
  } finally {
    box.restore();
  }
});

// specs/tool-name-repair.md#targets
test("neither the built-in bash nor a tool outside the cap is a repair target", async () => {
  const box = sandbox();
  try {
    const session = await openSession(
      box,
      (pi) => {
        registerEcho(pi, ["Bash", "Capped", "Kept"]);
        registerToolNameRepair(pi, () => ["bash", "Bash", "Kept"]);
      },
      ["bash", "Bash", "Capped", "Kept"],
    );
    try {
      const run = async (names: string[]) => {
        let seen: readonly unknown[] = [];
        faux.setResponses(
          callsThenDone(
            names.map((name): Call => [name, {}]),
            (messages) => (seen = messages),
          ),
        );
        await session.prompt("go");
        return outcomes(seen)
          .slice(-names.length)
          .map(({ text }) => text);
      };
      assert.deepEqual(await run(["BASH", "capped", "kept"]), [
        "ran Bash",
        "Tool capped not found",
        "ran Kept",
      ]);
      session.setActiveToolsByName(["bash", "Kept"]);
      assert.deepEqual(await run(["BASH"]), ["Tool BASH not found"]);
    } finally {
      session.dispose();
    }
  } finally {
    box.restore();
  }
});
