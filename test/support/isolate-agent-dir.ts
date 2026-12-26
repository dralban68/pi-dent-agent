import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Imported for its effect: points the host's agent directory of this test file's process at a
 * fresh temporary one, so `Session` never reads the user's own settings
 * (specs/session-tool.md#enabled-models).
 */
export const agentDir = mkdtempSync(join(tmpdir(), "pi-dent-test-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
