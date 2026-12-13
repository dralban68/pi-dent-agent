// The JavaScript entry of every worker thread of this package (specs/package.md#installation): it
// needs no type stripping and no `execArgv`, so it starts in any Node or Electron worker, also under
// node_modules, where Node refuses to strip types. It loads the TypeScript worker module whose URL
// the parent appends to `argv`, through jiti. The module sees the parent's `workerData` and
// `parentPort` unchanged, and `process.argv` as if it had been the worker's entry itself.
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const target = process.argv[2];
if (target === undefined)
  throw new Error("worker entry: the worker module URL is missing from argv");
process.argv.splice(1, 2, fileURLToPath(target));

// moduleCache: false keeps the worker's modules out of Node's require cache, which the Script
// tool's own jiti shares. tryNative: false transforms every module the same way inside and
// outside node_modules. fsCache stays on, in the worker's os.tmpdir(): without it every worker
// start transforms its modules again; jiti turns it off when that directory is not writable.
const jiti = createJiti(import.meta.url, { moduleCache: false, tryNative: false });
await jiti.import(target);
