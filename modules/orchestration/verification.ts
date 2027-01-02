import type { AgentResult } from "./types";

export interface VerificationOutcome {
  accepted: boolean;
  reason: string;
}

export function verifyAgentResult(
  result: AgentResult,
  expected?: { taskId: string; attemptId: string },
): VerificationOutcome {
  if (expected && result.taskId !== expected.taskId)
    return {
      accepted: false,
      reason:
        "task identity mismatch: expected " +
        expected.taskId +
        ", got " +
        result.taskId,
    };
  if (expected && result.attemptId !== expected.attemptId)
    return {
      accepted: false,
      reason:
        "attempt identity mismatch: expected " +
        expected.attemptId +
        ", got " +
        result.attemptId,
    };
  if (result.status === "completed" && result.blockers.length > 0)
    return { accepted: false, reason: "completed with blockers" };
  if (result.status === "completed" && result.evidence.length === 0)
    return { accepted: false, reason: "completed without evidence" };
  if (result.status === "blocked" && result.blockers.length === 0)
    return { accepted: false, reason: "blocked without blockers" };
  return { accepted: true, reason: "verified" };
}
