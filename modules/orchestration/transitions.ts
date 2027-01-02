import type { ExecutionStatus } from "./types";

export const TERMINAL_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

const ALLOWED: Record<ExecutionStatus, ExecutionStatus[]> = {
  pending: ["running", "blocked", "cancelled"],
  running: ["verifying", "blocked", "failed", "unknown", "cancelled"],
  verifying: ["completed", "blocked", "failed"],
  unknown: ["verifying", "blocked", "failed"],
  completed: [],
  blocked: [],
  failed: [],
  cancelled: [],
};

export function canTransition(
  from: ExecutionStatus,
  to: ExecutionStatus,
): boolean {
  return ALLOWED[from].includes(to);
}

export function transitionExecution(
  from: ExecutionStatus,
  to: ExecutionStatus,
): ExecutionStatus {
  if (!canTransition(from, to))
    throw new Error(`Invalid execution transition: ${from} -> ${to}`);
  return to;
}

export function isTerminalStatus(status: ExecutionStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export interface InterruptedVerificationRecovery {
  status: "unknown";
  record: {
    kind: "verification_interrupted";
    from: "verifying";
    to: "unknown";
    attemptId: string;
    verificationAttempt: number;
    reason: string;
    recordedAt: number;
  };
}

export function recoverInterruptedVerification(input: {
  status: ExecutionStatus;
  attemptId: string;
  verificationAttempt: number;
  reason: string;
  recordedAt?: number;
}): InterruptedVerificationRecovery {
  if (input.status !== "verifying")
    throw new Error(
      `Interrupted verification recovery requires verifying status, got ${input.status}`,
    );
  if (!input.attemptId.trim())
    throw new Error("Interrupted verification recovery requires attemptId");
  if (!Number.isInteger(input.verificationAttempt) || input.verificationAttempt < 1)
    throw new Error(
      "Interrupted verification recovery requires a positive verificationAttempt",
    );
  const reason = input.reason.trim();
  if (!reason)
    throw new Error("Interrupted verification recovery requires a reason");
  return {
    status: "unknown",
    record: {
      kind: "verification_interrupted",
      from: "verifying",
      to: "unknown",
      attemptId: input.attemptId,
      verificationAttempt: input.verificationAttempt,
      reason,
      recordedAt: input.recordedAt ?? Date.now(),
    },
  };
}
