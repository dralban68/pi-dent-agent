import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { checkProviderCredentials } from "../lib/credentials.ts";
import { must } from "./support/must.ts";

// specs/agent-tool.md#model-thinking
test("an empty provider-filtered catalog does not establish missing credentials", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-dent-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = new ModelRegistry(
    await ModelRuntime.create({
      modelsPath: null,
      authPath: join(root, "auth.json"),
      refreshOnCreate: false,
    }),
  );
  const provider = must(registry.getProvider("opencode-go"));
  const model = must(provider.getModels()[0]);
  t.mock.method(registry, "getProvider", () => ({ ...provider, filterModels: () => [] }));
  t.mock.method(registry, "getAvailableOfType", async () => []);
  const result = await checkProviderCredentials(() => registry, model);
  assert.equal(result.missing, false);
  assert.equal(result.warning, undefined);
});
