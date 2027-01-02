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
  verifying: ["completed", "blocked", "failed", "unknown"],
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
