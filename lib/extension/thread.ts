/**
 * Job worker threads of the extension task API (specs/extension-task-api.md#worker): how pi-dent
 * starts one from its bootstrap, and the worker check that tells whether this host can run them.
 */

import { Worker } from "node:worker_threads";

/** specs/extension-task-api.md#worker: how long the worker check waits for its answer. */
const WORKER_CHECK_LIMIT_MS = 10_000;

/** Where job workers start from, and the worker check's limit; tests replace them. */
export interface WorkerSeam {
  bootstrap: URL;
  checkLimitMs: number;
}

export const DEFAULT_WORKER_SEAM: WorkerSeam = {
  bootstrap: new URL("./job-worker.mjs", import.meta.url),
  checkLimitMs: WORKER_CHECK_LIMIT_MS,
};

const UNREADABLE = "an error that cannot be read or converted to a string";

/** The error's string `message`; none when it has none or reading it throws. */
function messageOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return;
  try {
    const message: unknown = Reflect.get(error, "message");
    return typeof message === "string" ? message : undefined;
    // ast-grep-ignore: no-catch-return-silently -- errorText falls back to the error as a string
  } catch {
    return undefined;
  }
}

/** `<error>` (specs/extension-task-api.md#settlement): the string `message`, else the error as a string. */
export function errorText(error: unknown): string {
  const message = messageOf(error);
  if (message !== undefined) return message;
  try {
    return String(error);
  } catch {
    return UNREADABLE;
  }
}

/**
 * Start a worker from the bootstrap (specs/extension-task-api.md#worker): an empty `execArgv`, so it
 * runs without its starting thread's Node command-line options, and both standard streams taken and
 * discarded. Throws what the creation throws.
 */
export function startWorker(bootstrap: URL, workerData: unknown): Worker {
  const worker = new Worker(bootstrap, { execArgv: [], workerData, stdout: true, stderr: true });
  worker.stdout.resume();
  worker.stderr.resume();
  return worker;
}

/** A message the worker check's bootstrap answers with. */
function checkAnswer(message: unknown): { ok: true } | { error: string } | undefined {
  if (typeof message !== "object" || message === null) return;
  if (Reflect.get(message, "type") !== "check") return;
  if (Reflect.get(message, "ok") === true) return { ok: true };
  const error: unknown = Reflect.get(message, "error");
  return { error: typeof error === "string" ? error : errorText(error) };
}

/**
 * The worker check (specs/extension-task-api.md#worker): started once per extension instance,
 * not awaited; `state` is `"pending"` until it finishes, and a failure is reported once.
 */
export class WorkerCheck {
  state: boolean | "pending" = "pending";
  /** Fulfils with the check's result; never rejects (specs/extension-task-api.md#probe). */
  readonly ready: Promise<boolean>;
  private resolve: (ok: boolean) => void = () => {};

  constructor(seam: WorkerSeam, report: (message: string) => void) {
    this.ready = new Promise((resolve) => {
      this.resolve = resolve;
    });
    this.run(seam, report);
  }

  private run(seam: WorkerSeam, report: (message: string) => void): void {
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: string): void => {
      if (this.state !== "pending") return;
      clearTimeout(timer);
      this.state = error === undefined;
      if (error !== undefined) {
        report(`extension task API: job workers are not available: ${error}`);
      }
      void worker?.terminate();
      this.resolve(this.state);
    };
    try {
      worker = startWorker(seam.bootstrap, { kind: "check" });
    } catch (error) {
      finish(errorText(error));
      return;
    }
    worker.on("message", (message: unknown) => {
      const answer = checkAnswer(message);
      if (answer !== undefined) finish("ok" in answer ? undefined : answer.error);
    });
    worker.on("error", (error) => finish(errorText(error)));
    worker.on("exit", (code) => finish(`the worker exited with code ${code}`));
    timer = setTimeout(() => finish(`no answer within ${seam.checkLimitMs} ms`), seam.checkLimitMs);
    timer.unref();
  }
}
