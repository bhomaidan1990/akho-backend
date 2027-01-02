export interface ExecutionStep {
  seq?: number;
  workerId?: string;
  tool?: string;
  target?: string;
  resultDigest?: string;
  error?: string;
  evidenceIds?: string[];
  completedTasks?: number;
  totalTasks?: number;
  claimedNearComplete?: boolean;
}

export type StallSignalKind =
  | "repeated-file-reads"
  | "repeated-tool-result"
  | "repeated-error"
  | "no-new-evidence"
  | "near-complete-without-progress";

export interface StallSignal {
  kind: StallSignalKind;
  count: number;
  detail: string;
}

export interface StallAssessment {
  stalled: boolean;
  signals: StallSignal[];
  measurableProgress: {
    completedTasks: number;
    totalTasks: number;
    evidenceItems: number;
  };
  recoveryHint: "continue" | "replan";
}

export interface StallDetectionOptions {
  repeatThreshold?: number;
  minStepsWithoutEvidence?: number;
}

const READ_TOOLS = new Set([
  "read_file",
  "read_file_range",
  "ls",
  "grep_search",
  "file_glob_search",
]);

function positiveOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 2
    ? value
    : fallback;
}

export function detectStall(
  history: ExecutionStep[],
  options: StallDetectionOptions = {},
): StallAssessment {
  const repeatThreshold = positiveOption(options.repeatThreshold, 3);
  const minSteps = positiveOption(options.minStepsWithoutEvidence, 4);
  const steps = Array.isArray(history) ? history : [];
  const seenEvidence = new Set<string>();
  let completedTasks = 0;
  let totalTasks = 0;
  let lastProgressIndex = -1;
  steps.forEach((step, index) => {
    let progressed = false;
    for (const id of step.evidenceIds ?? []) {
      if (typeof id === "string" && id && !seenEvidence.has(id)) {
        seenEvidence.add(id);
        progressed = true;
      }
    }
    if (typeof step.totalTasks === "number" && step.totalTasks > totalTasks)
      totalTasks = step.totalTasks;
    if (
      typeof step.completedTasks === "number" &&
      step.completedTasks > completedTasks
    ) {
      completedTasks = step.completedTasks;
      progressed = true;
    }
    if (progressed) lastProgressIndex = index;
  });
  const suffix = steps.slice(lastProgressIndex + 1);
  const signals: StallSignal[] = [];
  const countBy = (key: (step: ExecutionStep) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const step of suffix) {
      const value = key(step);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()].filter(
      ([, count]) => count >= repeatThreshold,
    );
  };
  for (const [target, count] of countBy((step) =>
    step.tool && READ_TOOLS.has(step.tool) ? step.target : undefined,
  ))
    signals.push({
      kind: "repeated-file-reads",
      count,
      detail: `${target} read ${count} times with no new evidence or completed task after`,
    });
  for (const [key, count] of countBy((step) =>
    step.tool && step.resultDigest
      ? `${step.tool}:${step.resultDigest}`
      : undefined,
  ))
    signals.push({
      kind: "repeated-tool-result",
      count,
      detail: `${key} repeated ${count} times with no measurable progress after`,
    });
  for (const [error, count] of countBy((step) => step.error))
    signals.push({
      kind: "repeated-error",
      count,
      detail: `error repeated ${count} times: ${error.slice(0, 160)}`,
    });
  if (
    suffix.length >= minSteps &&
    !signals.some((signal) => signal.kind === "no-new-evidence")
  )
    signals.push({
      kind: "no-new-evidence",
      count: suffix.length,
      detail: `${suffix.length} steps since last new evidence or completed task`,
    });
  const claimIndex = suffix.findIndex(
    (step) => step.claimedNearComplete === true,
  );
  if (claimIndex >= 0 && totalTasks > 0 && completedTasks < totalTasks)
    signals.push({
      kind: "near-complete-without-progress",
      count: suffix.length - claimIndex,
      detail: `near-complete claimed at ${completedTasks}/${totalTasks} completed tasks with no measurable progress after`,
    });
  const stalled = signals.length > 0;
  return {
    stalled,
    signals,
    measurableProgress: {
      completedTasks,
      totalTasks,
      evidenceItems: seenEvidence.size,
    },
    recoveryHint: stalled ? "replan" : "continue",
  };
}
