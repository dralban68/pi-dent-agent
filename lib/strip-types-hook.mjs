// Why: Node refuses to strip TypeScript types under node_modules, and the test runs load sibling packages' TypeScript from there; `scripts.test` and `test:perf` load this hook with `--import` (AGENTS.md).
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

function strip(source) {
  // Why: stripTypeScriptTypes emits an ExperimentalWarning on first use, which would print into the test output.
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return stripTypeScriptTypes(source);
  } finally {
    process.emitWarning = emitWarning;
  }
}

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts") && url.includes("/node_modules/")) {
      return {
        format: "module",
        source: strip(readFileSync(fileURLToPath(url), "utf8")),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
