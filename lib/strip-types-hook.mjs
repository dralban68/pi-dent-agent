// specs/package.md#installation: loaded with `--import` into a worker of this package when it is
// installed under node_modules; it strips the types there the way Node does for files outside it.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

function strip(source) {
  // Why: stripTypeScriptTypes emits an ExperimentalWarning on first use, and the worker's stderr is the user's terminal.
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
