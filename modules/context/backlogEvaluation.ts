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
  verified?: boolean;
  observation?: string;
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
  if (!workerId.trim()) {
    throw new Error("worker identity is required for condensation");
  }
  const own = events.filter((event) => event.workerId === workerId);
  const seen = new Set<string>();
  const kept = own.filter((event) => {
    if (event.kind === "transcript" || !event.text.trim()) return false;
    if (event.kind === "evidence" && (event.verified !== true || !event.source?.trim())) return false;
    const key = [event.kind, event.text, event.source ?? "", event.observation ?? ""].join("\0");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    workerId,
    canonical: false,
    floorTokens,
    kept,
    droppedTranscripts: own.filter((event) => event.kind === "transcript").length,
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
  if (measurement.benchmarkVerdict === "defer") {
    return {
      verdict: "no-op",
      reason: "stage-0 benchmark verdict is defer, shared indexing not started",
    };
  }
  const values = [measurement.duplicatedBytes, measurement.lockContentionMs, measurement.staleResults];
  if (values.some((value) => value !== undefined && (!Number.isFinite(value) || value < 0))) {
    return { verdict: "no-op", reason: "invalid worktree index measurement, fails closed" };
  }
  const demonstrated = values.some((value) => (value ?? 0) > 0);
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

function oneLine(value: string, maxChars: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function renderCondensedContext(projection: CondensationProjection): string {
  return projection.kept.map((e) => [
    "worker=" + oneLine(projection.workerId, 128),
    "canonical=false",
    "floor=" + projection.floorTokens,
    e.kind + (e.kind === "evidence" ? " verified" : ""),
    e.source ? "source=" + oneLine(e.source, 300) : "",
    (e.kind === "evidence" ? "claim=" : "text=") + oneLine(e.text, 600),
    e.observation ? "observation=" + oneLine(e.observation, 300) : "",
  ].filter(Boolean).join(" ")).join("\n");
}
export function chooseWorktreeIndexPolicy(input: WorktreeIndexMeasurement & { branchDeltaFiles?: number }): "shared-baseline" | "isolated" | "no-op" {
  if (input.branchDeltaFiles !== undefined && (!Number.isSafeInteger(input.branchDeltaFiles) || input.branchDeltaFiles < 0)) return "no-op";
  if (evaluateWorktreeIndexGate(input).verdict !== "investigate") return "no-op";
  return (input.branchDeltaFiles ?? 0) > 50 ? "isolated" : "shared-baseline";
}
