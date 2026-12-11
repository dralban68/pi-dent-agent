import { ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type HostSession, emitWarning } from "../host.ts";
import { checkProviderCredentials } from "../providers/credentials.ts";
import type { TaskRegistry } from "../registry.ts";
import type { AgentTaskRow } from "../task-row.ts";

// specs/agent-tool.md#model-thinking
async function missingCredentials(
  host: HostSession,
  model: Model<Api>,
  getChildRuntime: () => Promise<ModelRuntime>,
  signal: AbortSignal,
): Promise<boolean> {
  for (const getRegistry of [
    () => host.modelRegistry?.(),
    async () => new ModelRegistry(await getChildRuntime()),
  ]) {
    const result = await checkProviderCredentials(getRegistry, model, signal);
    if (signal.aborted) return false;
    if (result.warning) emitWarning(host.warn ?? host.notify, result.warning);
    if (!result.missing) return false;
  }
  return true;
}

// specs/agent-tool.md#cancellation: the row is killable even before delivery installs its handler.
export async function checkDispatchCredentials(
  registry: TaskRegistry,
  row: AgentTaskRow,
  host: HostSession,
  model: Model<Api>,
  getChildRuntime: () => Promise<ModelRuntime>,
  outerSignal: AbortSignal | undefined,
): Promise<{ missing: boolean; readonly cancellation: "cancelled" | "ended" | undefined }> {
  const controller = new AbortController();
  const signal = outerSignal
    ? AbortSignal.any([outerSignal, controller.signal])
    : controller.signal;
  row.cancel = () =>
    controller.abort(signal.aborted || registry.holderLive(row) ? "cancelled" : "ended");
  const missing =
    !signal.aborted && (await missingCredentials(host, model, getChildRuntime, signal));
  return {
    missing,
    // Read at the handoff; the provisional handler stays installed until delivery or settlement.
    get cancellation() {
      if (signal.aborted) return controller.signal.reason === "ended" ? "ended" : "cancelled";
      if (!registry.holderLive(row)) return "ended";
      return undefined;
    },
  };
}
