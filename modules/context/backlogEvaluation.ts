export const BACKLOG_UPSTREAM_PINS = {
  openHands: {
    repo: "All-Hands-AI/OpenHands",
    commit: "c9efdf1a65c3f6e8091edf8cf2dce9be57ae4780",
    license: "MIT",
    use: "event condensation concept evaluation only, no code copied",
  },
  openCode: {
    repo: "sst/opencode",
    commit: "fbb146572d305de93bcabd2b3c632287f8703e25",
    license: "MIT",
    use: "permission pattern comparison only, no code copied",
  },
  xerj: {
    repo: "xerj-org/xerj",
    commit: "d1b5e400350d666470860080bbf8dcb7f939ccd7",
    license: "Apache-2.0",
    use: "worktree indexing gate investigation only, no code copied",
  },
} as const;

export interface ContextEvent {
  workerId: string;
  kind: "evidence" | "decision" | "open-task" | "transcript";
  text: string;
  source?: string;
}

export interface CondensationProjection {
  workerId: string;
  canonical: false;
  floorTokens: number;
  kept: ContextEvent[];
  droppedTranscripts: number;
}

export function condenseWorkerEvents(
  workerId: string,
  events: ContextEvent[],
  floorTokens = 32768,
): CondensationProjection {
  if (!Number.isSafeInteger(floorTokens) || floorTokens < 32768) {
    throw new Error("worker context floor must be at least 32768");
  }
  const own = events.filter((event) => event.workerId === workerId);
  const kept = own.filter((event) => event.kind !== "transcript");
  return {
    workerId,
    canonical: false,
    floorTokens,
    kept,
    droppedTranscripts: own.length - kept.length,
  };
}

export type PermissionPattern = "allow" | "ask" | "deny";

export interface PermissionEvaluation {
  verdict: "adopt-as-policy-input" | "reject";
  reason: string;
}

export function evaluatePermissionPattern(input: {
  pattern: PermissionPattern;
  mode: "manual" | "smart" | "autonomous";
  centralRegistry: boolean;
  userOverrideWins: boolean;
}): PermissionEvaluation {
  if (!input.centralRegistry) {
    return { verdict: "reject", reason: "second authorization source" };
  }
  if (!input.userOverrideWins) {
    return { verdict: "reject", reason: "user override must win" };
  }
  if (input.mode === "autonomous" && input.pattern === "ask") {
    return {
      verdict: "reject",
      reason: "Autonomous mode allows zero hardcoded per-call approval",
    };
  }
  return {
    verdict: "adopt-as-policy-input",
    reason: "pattern maps to central registry policy only",
  };
}

export interface WorktreeIndexMeasurement {
  benchmarkVerdict?: "adopt" | "adapt" | "defer";
  duplicatedBytes?: number;
  lockContentionMs?: number;
  staleResults?: number;
}

export interface WorktreeIndexGate {
  verdict: "blocked-gate" | "investigate" | "no-op";
  reason: string;
}

export function evaluateWorktreeIndexGate(
  measurement: WorktreeIndexMeasurement,
): WorktreeIndexGate {
  if (!measurement.benchmarkVerdict) {
    return {
      verdict: "blocked-gate",
      reason: "stage-0 benchmark verdict missing, shared indexing not started",
    };
  }
  const demonstrated =
    (measurement.duplicatedBytes ?? 0) > 0 ||
    (measurement.lockContentionMs ?? 0) > 0 ||
    (measurement.staleResults ?? 0) > 0;
  if (!demonstrated) {
    return {
      verdict: "no-op",
      reason: "no measured duplication, contention, or stale result problem",
    };
  }
  return {
    verdict: "investigate",
    reason: "measured problem exists, compare shared baseline and isolated namespace",
  };
}

export function worktreeIndexIdentity(input: {
  commonDir: string;
  worktreeId: string;
  branch: string;
  commit: string;
}): string {
  const parts = [input.commonDir, input.worktreeId, input.branch, input.commit];
  if (parts.some((part) => !part.trim())) {
    throw new Error("worktree identity requires common-dir, worktree, branch, commit");
  }
  return parts.map((part) => encodeURIComponent(part)).join(":");
}

export function renderCondensedContext(projection: CondensationProjection): string {
  return projection.kept.map((e) => e.kind + ": " + e.text + (e.source ? " (" + e.source + ")" : "")).join("\n");
}
export function resolvePermissionPattern(input: { pattern: PermissionPattern; mode: "manual" | "smart" | "autonomous"; userOverride?: PermissionPattern }): PermissionPattern {
  if (input.userOverride) return input.userOverride;
  if (input.mode === "autonomous" && input.pattern === "ask") return "allow";
  return input.pattern;
}
export function chooseWorktreeIndexPolicy(input: WorktreeIndexMeasurement & { branchDeltaFiles?: number }): "shared-baseline" | "isolated" | "no-op" {
  if (evaluateWorktreeIndexGate(input).verdict !== "investigate") return "no-op";
  return (input.branchDeltaFiles ?? 0) > 50 ? "isolated" : "shared-baseline";
}
export function retrievalBenchmarkVerdict(input: { baselineHitRate: number; prefetchHitRate: number; baselineMrr: number; prefetchMrr: number }): "adopt" | "adapt" | "defer" {
  if (input.prefetchHitRate > input.baselineHitRate && input.prefetchMrr >= input.baselineMrr) return "adopt";
  if (input.prefetchHitRate >= input.baselineHitRate) return "adapt";
  return "defer";
}
