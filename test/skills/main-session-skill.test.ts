import "../support/isolate-session-store.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { USER_SESSION_MODE_LINE } from "../../lib/session-kind.ts";

/**
 * Main-session skill binding per specs/skill-tool.md#binding: with a
 * non-empty skill catalog the extension registers `Skill` and writes the
 * `available_skills` prompt section on every turn while `Skill` is active; with
 * an empty catalog it does neither. The handler writes custom prompt sections
 * in place and returns no replacement prompt (specs/session-tool.md#prompt-sections).
 * index.ts is loaded through jiti, as in test/plugins/slash-commands.test.ts.
 */

const realTmp = tmpdir();
const entryDir = fileURLToPath(new URL(".", import.meta.url));

const jiti = createJiti(import.meta.url);
const factory = (
  await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> | void }>(
    join(entryDir, "..", "..", "index.ts"),
  )
).default;

type Handler = (event?: unknown, ctx?: unknown) => unknown;

interface PromptEvent {
  systemPrompt: string;
  systemPromptOptions: { skills: Array<{ name: string }>; sections?: Record<string, string> };
}

/** A before_agent_start event whose prompt sections start as given (absent when omitted). */
function promptEvent(sections?: Record<string, string>): PromptEvent {
  const systemPromptOptions: PromptEvent["systemPromptOptions"] = { skills: [] };
  if (sections !== undefined) systemPromptOptions.sections = sections;
  return { systemPrompt: "Base", systemPromptOptions };
}

/** The event's custom sections, which the handler must have created. */
function sectionsOf(event: PromptEvent): Record<string, string> {
  const sections = event.systemPromptOptions.sections;
  assert.ok(sections !== undefined, "the handler leaves a sections map");
  return sections;
}

interface StubPi {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  tools: string[];
  active: string[];
}

function makeStubPi(): StubPi {
  const handlers = new Map<string, Handler[]>();
  const tools: string[] = [];
  const stub: StubPi = { pi: undefined as unknown as ExtensionAPI, handlers, tools, active: [] };
  stub.pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: { name: string }) => tools.push(tool.name),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    registerEntryRenderer: () => {},
    registerShortcut: () => {},
    getActiveTools: () => stub.active,
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  return stub;
}

/** A project with the given skills under its project layer directory; returns a restore function. */
function makeProject(skills: Record<string, string>, pluginContext?: string): () => void {
  const root = mkdtempSync(join(realTmp, "pi-dent-main-skill-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "pi-dent"), { recursive: true });
  mkdirSync(join(project, ".pi", "pi-dent", "skills"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  if (pluginContext !== undefined) {
    // A global-layer plugin with a root context.md (specs/plugin.md#plugin-context).
    const pluginDir = join(home, ".pi", "pi-dent", "plugins", "alpha");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "alpha" }));
    writeFileSync(join(pluginDir, "context.md"), pluginContext);
    writeFileSync(
      join(home, ".pi", "pi-dent", "pi-dent.conf"),
      JSON.stringify({ plugins: { alpha: { path: "plugins/alpha" } } }),
    );
  }
  for (const [name, description] of Object.entries(skills)) {
    const dir = join(project, ".pi", "pi-dent", "skills", name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}\n`,
    );
  }
  const prevHome = process.env.HOME;
  const prevTmpdir = process.env.TMPDIR;
  const prevCwd = process.cwd();
  process.env.HOME = home;
  process.env.TMPDIR = join(root, "tmp");
  process.chdir(project);
  return () => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    rmSync(root, { recursive: true, force: true });
  };
}

/** The boot window is cached on globalThis; a reload shutdown clears it so the next factory call re-reads. */
function clearBootWindow(stub: StubPi): void {
  for (const handler of stub.handlers.get("session_shutdown") ?? []) handler({ reason: "reload" });
}

test("a non-empty skill catalog registers Skill and writes available_skills while Skill is active", async () => {
  const restore = makeProject({ alpha: "first skill", beta: "second skill" });
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    assert.ok(stub.tools.includes("Skill"), "Skill is registered in the main session");
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    assert.ok(inject, "a before_agent_start handler is registered");

    stub.active = ["read", "Skill"];
    const active = promptEvent();
    assert.equal(await inject(active), undefined, "the handler returns no replacement prompt");
    assert.equal(active.systemPrompt, "Base", "the system prompt is not replaced");
    assert.deepEqual(Object.keys(sectionsOf(active)), ["available_skills"]);
    assert.equal(sectionsOf(active).available_skills, "alpha — first skill\nbeta — second skill");

    stub.active = ["read"];
    const inactive = promptEvent();
    assert.equal(await inject(inactive), undefined);
    assert.deepEqual(sectionsOf(inactive), {}, "no available_skills when Skill is not active");
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("plugins follows available_skills, and is written whether or not Skill is active", async () => {
  const restore = makeProject({ beta: "a skill" }, "Alpha rules.\n");
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const handlers = stub.handlers.get("before_agent_start") ?? [];
    assert.equal(handlers.length, 1);
    const [inject] = handlers;
    const plugins = '<plugin_context plugin="alpha">\nAlpha rules.\n</plugin_context>';
    stub.active = ["Skill"];
    const withSkill = promptEvent();
    assert.equal(await inject?.(withSkill), undefined);
    assert.deepEqual(Object.keys(sectionsOf(withSkill)), ["available_skills", "plugins"]);
    assert.equal(sectionsOf(withSkill).available_skills, "beta — a skill");
    assert.equal(sectionsOf(withSkill).plugins, plugins);
    stub.active = ["read"];
    const withoutSkill = promptEvent();
    assert.equal(await inject?.(withoutSkill), undefined);
    assert.deepEqual(Object.keys(sectionsOf(withoutSkill)), ["plugins"]);
    assert.equal(sectionsOf(withoutSkill).plugins, plugins);
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("plugin context with an empty skill catalog: no Skill, plugins still written", async () => {
  const restore = makeProject({}, "Alpha rules.");
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    assert.equal(stub.tools.includes("Skill"), false);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    assert.ok(inject, "a before_agent_start handler is registered");
    const event = promptEvent();
    assert.equal(await inject(event), undefined);
    assert.deepEqual(Object.keys(sectionsOf(event)), ["plugins"]);
    assert.equal(
      sectionsOf(event).plugins,
      '<plugin_context plugin="alpha">\nAlpha rules.\n</plugin_context>',
    );
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("no plugin context writes no plugins section", async () => {
  const restore = makeProject({ alpha: "first skill" });
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    stub.active = ["Skill"];
    const event = promptEvent();
    assert.equal(await inject?.(event), undefined);
    assert.deepEqual(Object.keys(sectionsOf(event)), ["available_skills"]);
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("a session_mode section is written only when the session kind is known", async () => {
  const restore = makeProject({});
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    const event = promptEvent();
    assert.equal(await inject?.(event, { hasUI: true }), undefined);
    assert.deepEqual(sectionsOf(event), { session_mode: USER_SESSION_MODE_LINE });
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("a stale available_skills, plugins or session_mode from an earlier turn is removed", async () => {
  const restore = makeProject({});
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    stub.active = ["read"];
    const event = promptEvent({
      available_skills: "stale — skill",
      plugins: '<plugin_context plugin="old">\n</plugin_context>',
      session_mode: "stale mode",
    });
    assert.equal(await inject?.(event), undefined);
    assert.deepEqual(sectionsOf(event), {});
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("a foreign section another extension set is left untouched, in its position", async () => {
  const restore = makeProject({ alpha: "first skill" });
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    stub.active = ["Skill"];
    const event = promptEvent({ codemode: "CODE RULES", available_skills: "stale" });
    assert.equal(await inject?.(event), undefined);
    assert.deepEqual(Object.keys(sectionsOf(event)), ["codemode", "available_skills"]);
    assert.equal(sectionsOf(event).codemode, "CODE RULES");
    assert.equal(sectionsOf(event).available_skills, "alpha — first skill");
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("an empty skill catalog registers no Skill, writes no catalog, and clears host skills", async () => {
  const restore = makeProject({});
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    assert.equal(stub.tools.includes("Skill"), false);
    const handlers = stub.handlers.get("before_agent_start") ?? [];
    assert.ok(handlers.length > 0, "a before_agent_start handler clears host skills");
    stub.active = ["read", "Skill"];
    const event = promptEvent();
    event.systemPromptOptions.skills = [{ name: "host-skill" }];
    for (const handler of handlers) {
      const result = await handler(event, {
        sessionManager: { getBranch: () => [] },
      });
      assert.equal(result, undefined);
    }
    assert.deepEqual(event.systemPromptOptions.skills, [], "host skills are cleared");
    assert.deepEqual(sectionsOf(event), {});
  } finally {
    clearBootWindow(stub);
    restore();
  }
});

test("host skills are cleared before writing the main-session sections when the catalog is non-empty", async () => {
  const restore = makeProject({ alpha: "first skill" });
  const stub = makeStubPi();
  try {
    await factory(stub.pi);
    const [inject] = stub.handlers.get("before_agent_start") ?? [];
    assert.ok(inject, "a before_agent_start handler is registered");
    stub.active = ["read", "Skill"];
    const event = promptEvent();
    event.systemPromptOptions.skills = [{ name: "host-skill" }];
    assert.equal(await inject(event), undefined);
    assert.deepEqual(event.systemPromptOptions.skills, [], "host skills are cleared");
    assert.deepEqual(sectionsOf(event), { available_skills: "alpha — first skill" });
  } finally {
    clearBootWindow(stub);
    restore();
  }
});
