import type { AgentResult } from "./types";

export interface VerificationOutcome {
  accepted: boolean;
  reason: string;
}

export function verifyAgentResult(result: AgentResult): VerificationOutcome {
  if (result.status === "completed" && result.blockers.length > 0)
    return { accepted: false, reason: "completed with blockers" };
  if (result.status === "completed" && result.evidence.length === 0)
    return { accepted: false, reason: "completed without evidence" };
  if (result.status === "blocked" && result.blockers.length === 0)
    return { accepted: false, reason: "blocked without blockers" };
  return { accepted: true, reason: "verified" };
}
