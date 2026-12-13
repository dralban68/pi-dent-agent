// The JavaScript entry of every worker thread of this package (specs/package.md#installation): it
// needs no type stripping and no `execArgv`, so it starts in any Node or Electron worker, also under
// node_modules, where Node refuses to strip types. It loads the TypeScript worker module whose URL
// the parent appends to `argv`, through jiti. The module sees the parent's `workerData` and
// `parentPort` unchanged, and `process.argv` as if it had been the worker's entry itself.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const target = process.argv[2];
if (target === undefined)
  throw new Error("worker entry: the worker module URL is missing from argv");
process.argv.splice(1, 2, fileURLToPath(target));

// The transform cache lives in the session's own tmp folder, never in a shared one, and there is
// none without a session (specs/package.md#installation). jiti turns it off when the folder is not
// writable. moduleCache: false, as pi's extension loader sets it, keeps the worker's modules out of
// Node's require cache.
const sessionDir = process.env.PI_DENT_SESSION_DIR;
const fsCache = sessionDir ? join(sessionDir, "tmp", "jiti") : false;
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache });
await jiti.import(target);
