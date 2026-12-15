// The JavaScript entry of every worker thread of this package (specs/package.md#installation): it
// loads the TypeScript worker module whose URL the parent appends to `argv`, through jiti. The
// module sees the parent's `workerData` and `parentPort` unchanged, and `process.argv` as if it
// had been the worker's entry itself.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const target = process.argv[2];
if (target === undefined)
  throw new Error("worker entry: the worker module URL is missing from argv");
process.argv.splice(1, 2, fileURLToPath(target));

// specs/package.md#installation: jiti turns the cache off when the folder is not writable.
// moduleCache: false, as pi's extension loader sets it, keeps the worker's modules out of Node's
// require cache.
const sessionDir = process.env.PI_DENT_SESSION_DIR;
const fsCache = sessionDir ? join(sessionDir, "tmp", "jiti") : false;
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache });
await jiti.import(target);
