const VARIABLE = "PI_DENT_WORKER_EXECARGV";

// specs/package.md#worker-execargv
class WorkerExecArgvError extends Error {
  readonly code = "worker-execargv-invalid";

  constructor(detail: string) {
    super(`${VARIABLE} must be a JSON array of strings: ${detail}`);
    this.name = "WorkerExecArgvError";
  }
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** The `execArgv` of a worker thread about to start (specs/package.md#worker-execargv); throws `WorkerExecArgvError`. */
export function workerExecArgv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[VARIABLE];
  if (raw === undefined || raw.trim() === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new WorkerExecArgvError(error instanceof Error ? error.message : String(error));
  }
  if (!Array.isArray(value)) throw new WorkerExecArgvError(`got ${kindOf(value)}`);
  const items: unknown[] = value;
  const options: string[] = [];
  for (const [index, item] of items.entries()) {
    if (typeof item !== "string") {
      throw new WorkerExecArgvError(`element ${index} is ${kindOf(item)}`);
    }
    options.push(item);
  }
  return options;
}
