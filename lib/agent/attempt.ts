import type { TerminalCandidate } from "../engine.ts";
import type { SettleStatus } from "../task-row.ts";

/**
 * How a finished child attempt is classified (specs/agent-tool.md#recovery,
 * specs/agent-tool.md#result-contract): the failure vocabulary, the outcome it settles to, and
 * the retry hint the recovery loop acts on.
 */

export type StopReason = "stop" | "error" | "aborted" | "timeout";
export type FailurePhase = "registration" | "plan-resolution" | "startup" | "execution";

/** Failure codes per specs/agent-tool.md#dispatch-plan, specs/agent-tool.md#child-session, and specs/agent-tool.md#result-contract. */
export type PlanFailureCode =
  | "missing-tool-authority"
  | "missing-model"
  | "missing-model-class"
  | "ambiguous-model"
  | "unsupported-thinking"
  | "unguided-model"
  | "provider-not-configured"
  | "invalid-plan";
type StartupFailureCode = "missing-runtime" | "missing-model";
type ExecutionFailureCode = "invalid-turn" | "timeout" | "aborted" | "execution-error";
type RegistrationFailureCode = "registry-not-live";
export type FailureCode =
  | RegistrationFailureCode
  | PlanFailureCode
  | StartupFailureCode
  | ExecutionFailureCode;

const REFUSAL_PATTERN = /cannot assist with that request/i;
const REFUSAL_MAX_LENGTH = 300;

function isRefusal(text: string): boolean {
  return text.trim().length <= REFUSAL_MAX_LENGTH && REFUSAL_PATTERN.test(text);
}
const TRANSIENT_PATTERN =
  /(\b429\b|\b(500|502|503|504|52\d)\b|rate.?limit|overload|quota|service unavailable|network|timeout|timed out|econn|fetch failed|etimedout|eai_again|retryable)/i;
const NON_TRANSIENT_PATTERN =
  /(\b401\b|\b403\b|unauthorized|forbidden|api key|authentication|invalid request|missing model|not found)/i;

export interface AttemptOutcome {
  status: SettleStatus;
  stopReason: StopReason;
  failureCode?: FailureCode | undefined;
  failurePhase?: FailurePhase | undefined;
  errorMessage?: string | undefined;
  finalText?: string | undefined;
  retry?: "ask-why" | "auto-resume" | undefined;
}

export function classifyAttempt(
  candidate: TerminalCandidate | null,
  committedError: string | undefined,
  hasSessionFile: boolean,
  abortedDuringRun: boolean,
  promptError: string | undefined,
  timedOut = false,
  timedOutWhy = "",
): AttemptOutcome {
  if (abortedDuringRun && !timedOut) {
    return cancelledOutcome;
  }
  if (timedOut) {
    return {
      status: "failed",
      stopReason: "timeout",
      failureCode: "timeout",
      failurePhase: "execution",
      errorMessage: timedOutWhy || "liveness deadline expired",
    };
  }
  const finalText = candidate?.text ?? "";
  if (isRefusal(finalText) && hasSessionFile) {
    return {
      status: "failed",
      stopReason: "error",
      failureCode: "execution-error",
      failurePhase: "execution",
      // specs/agent-tool.md#recovery item 3: the refusal text is the error text, even when the
      // candidate also carries an error message.
      errorMessage: finalText,
      finalText,
      retry: "ask-why",
    };
  }
  // specs/agent-tool.md#recovery: the prompt's error message precedes the committed error; a
  // transient message classifies `auto-resume`, any other error is not recovered.
  const attemptFailure = (message: string): AttemptOutcome => ({
    status: "failed",
    stopReason: "error",
    failureCode: "execution-error",
    failurePhase: "execution",
    errorMessage: message,
    finalText,
    retry: isTransient(message) ? "auto-resume" : undefined,
  });
  if (promptError !== undefined) return attemptFailure(promptError);
  if (committedError !== undefined) return attemptFailure(committedError);
  if (candidate) {
    const stopReason = mapStopReason(candidate.stopReason);
    if (stopReason === "stop") {
      return { status: "completed", stopReason: "stop", finalText };
    }
    if (stopReason === "aborted") {
      return { ...cancelledOutcome, finalText };
    }
    return {
      status: "failed",
      stopReason: "error",
      failureCode: "execution-error",
      failurePhase: "execution",
      finalText,
    };
  }
  return {
    status: "failed",
    stopReason: "error",
    failureCode: "invalid-turn",
    failurePhase: "execution",
    errorMessage: "the run closed with no committed error and no terminal candidate",
  };
}

export const cancelledOutcome: AttemptOutcome = {
  status: "cancelled",
  stopReason: "aborted",
  failureCode: "aborted",
  failurePhase: "execution",
};

function mapStopReason(raw: string | undefined): StopReason {
  if (raw === "stop") return "stop";
  if (raw === "aborted") return "aborted";
  return "error";
}

function isTransient(message: string): boolean {
  if (NON_TRANSIENT_PATTERN.test(message)) return false;
  return TRANSIENT_PATTERN.test(message);
}
