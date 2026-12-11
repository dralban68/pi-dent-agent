import { errorMessage } from "./util.ts";

/** The part of a Fleet endpoint the host notify and idle read use (specs/fleet-tool.md, specs/session-store.md). */
export interface FleetEndpointHost {
  sessionId: string;
  isIdle(): boolean;
  notify?: ((message: string) => void) | undefined;
}

/** Show a warning to a session; a host that cannot notify reports nothing. */
export function notifyEndpoint(endpoint: FleetEndpointHost, message: string): void {
  try {
    endpoint.notify?.(message);
    // ast-grep-ignore: no-empty-catch -- specs/AGENTS.md nothing-silent exemption: failed host notify
  } catch {
    // A failed host notify call reports nothing (the nothing-silent exemption of specs/AGENTS.md).
  }
}

/**
 * Show a warning to a session through its `notify`; when that is missing or throws, write the same
 * line to the process standard error (specs/session-store.md#session-records).
 */
function reportToSession(endpoint: FleetEndpointHost, text: string): void {
  try {
    if (endpoint.notify === undefined) throw new Error("no host notify");
    endpoint.notify(text);
  } catch {
    process.stderr.write(`${text}\n`);
  }
}

/**
 * One coordinator's reads of endpoint idle state. A throwing `isIdle` read counts as `running`
 * and is reported once per run of throws, to that session (specs/session-store.md#session-records).
 */
export class EndpointIdleReads {
  /** Sessions whose `isIdle` read failed and was reported, until a read succeeds. */
  private readonly failed = new Set<string>();

  read(endpoint: FleetEndpointHost): boolean {
    try {
      const idle = endpoint.isIdle();
      this.failed.delete(endpoint.sessionId);
      return idle;
    } catch (error) {
      if (!this.failed.has(endpoint.sessionId)) {
        reportToSession(
          endpoint,
          `pi-dent: Fleet could not read whether session ${endpoint.sessionId} is idle: ${errorMessage(error)}`,
        );
        this.failed.add(endpoint.sessionId);
      }
      return false;
    }
  }
}
