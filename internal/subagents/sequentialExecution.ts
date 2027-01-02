import type {
  DecompositionPlan,
  DecompositionSubtask,
} from "./decompositionPlan";
import type { RepairHistoryEntry } from "./repairReplan";
import { capTotalResults, executionWorkerResultSchema, parseAttemptId, RESULT_CAPS, WorkerResult } from "./workerResult";

/**
 * Sequential read-only execution contracts (issue #17, M2.S3).
 *
 * Pure module: deterministic typed-result checking, dependency
 * waiting reasons, and bounded evidence synthesis. Execution itself
 * lives in the backend executor and reuses the Phase A worker loop.
 * Synthesis carries typed findings only, never worker transcripts.
 */

export type SubtaskExecutionStatus =
  | "pending"
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"
  | "timed_out"
  | "budget_exhausted"
  | "verifying"
  | "unknown";

export interface SubtaskUsage {
  contextTokens: number;
  toolCalls: number;
  tokens: number;
  wallMs: number;
  /** Undefined means unknown cost, never treated as zero. */
  costUsd?: number;
}

export const ZERO_USAGE: SubtaskUsage = {
  contextTokens: 0,
  toolCalls: 0,
  tokens: 0,
  wallMs: 0,
};

export interface SubtaskExecutionRecord {
  id: string;
  objective: string;
  status: SubtaskExecutionStatus;
  attempt: number;
  attemptId?: string;
  waitingReason?: string;
  result?: WorkerResult;
  usage: SubtaskUsage;
  repairTurns: number;
  /** Bounded repair provenance, issue #20. Never adaptive routing input. */
  repairHistory?: RepairHistoryEntry[];
  decisionReason?: string;
  plannerModelId?: string;
  executorModelId?: string;
  plannerSessionId?: string;
  executorSessionId?: string;
  packetScopeHash?: string;
}

export function isTerminalSubtaskStatus(
  status: SubtaskExecutionStatus,
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "blocked" ||
    status === "timed_out" ||
    status === "budget_exhausted" ||
    status === "unknown"
  );
}

/** Explicit reason a subtask cannot start yet, or undefined when ready. */
export function waitingReasonFor(
  subtask: DecompositionSubtask,
  records: ReadonlyMap<string, SubtaskExecutionRecord>,
): string | undefined {
  for (const dep of subtask.dependencies) {
    const record = records.get(dep);
    if (!record) {
      return `Waiting for dependency ${dep} (not started).`;
    }
    if (record.status === "completed") {
      continue;
    }
    if (isTerminalSubtaskStatus(record.status)) {
      return `Blocked: dependency ${dep} ended as ${record.status}, so this subtask cannot start.`;
    }
    return `Waiting for dependency ${dep} (${record.status}).`;
  }
  return undefined;
}

function isWorkspaceRelativePath(value: string): boolean {
  const v = value.trim().replace(/\\/g, "/");
  return (
    v.length > 0 &&
    !v.includes("\0") &&
    !v.startsWith("/") &&
    !v.startsWith("~") &&
    !/^[a-zA-Z]:/.test(v) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) &&
    !v.split("/").includes("..")
  );
}

export interface TaskEnvelope {
  runId: string;
  planVersion: number;
  taskId: string;
  attemptId: string;
  objective: string;
  acceptanceCriteria: string[];
  inputArtifacts: string[];
  contextBudget: number;
  requiredCapabilities: string[];
  allowedTools: string[];
  outputSchema: Record<string, unknown>;
  timeout: number;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function buildTaskEnvelope(input: TaskEnvelope): TaskEnvelope {
  const parsedAttempt = parseAttemptId(input.attemptId);
  if (!input.runId || !input.taskId || !parsedAttempt || parsedAttempt.runId !== input.runId || parsedAttempt.workerId !== input.taskId || !input.objective.trim() || input.objective.length > 4000) {
    throw new Error("Task envelope identity and objective are required.");
  }
  if (!Number.isInteger(input.planVersion) || input.planVersion < 1) {
    throw new Error("Task envelope planVersion must be a positive integer.");
  }
  if (!Number.isFinite(input.contextBudget) || input.contextBudget < 1) {
    throw new Error("Task envelope contextBudget must be positive.");
  }
  if (!Number.isFinite(input.timeout) || input.timeout < 1) {
    throw new Error("Task envelope timeout must be positive.");
  }
  for (const [name, list] of [["acceptanceCriteria", input.acceptanceCriteria], ["inputArtifacts", input.inputArtifacts], ["requiredCapabilities", input.requiredCapabilities], ["allowedTools", input.allowedTools]] as const) {
    if (!Array.isArray(list) || list.length > 64 || list.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 500) || new Set(list).size !== list.length) {
      throw new Error(`Task envelope ${name} must be at most 64 unique non-empty entries.`);
    }
  }
  if (input.inputArtifacts.some((artifact) => !isWorkspaceRelativePath(artifact))) {
    throw new Error("Task envelope inputArtifacts must be workspace-relative paths.");
  }
  if (!input.outputSchema || typeof input.outputSchema !== "object" || Array.isArray(input.outputSchema)) {
    throw new Error("Task envelope outputSchema must be an object.");
  }
  let outputSchema: Record<string, unknown>;
  try {
    const serialized = JSON.stringify(input.outputSchema);
    if (!serialized || serialized.length > 10000) throw new Error("oversized");
    outputSchema = JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    throw new Error("Task envelope outputSchema must be bounded JSON.");
  }
  return deepFreeze({
    ...input,
    acceptanceCriteria: [...input.acceptanceCriteria],
    inputArtifacts: [...input.inputArtifacts],
    requiredCapabilities: [...input.requiredCapabilities],
    allowedTools: [...input.allowedTools],
    outputSchema,
  });
}

export interface ResultCheck {
  ok: boolean;
  errors: string[];
}

/**
 * Deterministic minimal checker. A success claim needs a summary,
 * at least one finding, and verified workspace-relative evidence
 * for every finding. Empty, unsupported, or out-of-scope success
 * is rejected. Honest non-success results pass when they carry a
 * summary or blocker, so a blocker is reported, never guessed past.
 */
export function checkTypedWorkerResult(
  result: WorkerResult,
  subtask: DecompositionSubtask,
  envelope?: TaskEnvelope,
): ResultCheck {
  const errors: string[] = [];
  if (!executionWorkerResultSchema.safeParse(result).success) {
    errors.push(`subtask ${subtask.id}: execution result identity schema rejected missing or malformed task/attempt/provenance identity`);
  }
  if (envelope && envelope.taskId !== subtask.id) {
    errors.push(`subtask ${subtask.id}: envelope taskId ${envelope.taskId} does not match`);
  }
  if (result.taskId !== (envelope?.taskId ?? subtask.id)) {
    errors.push(`subtask ${subtask.id}: result taskId ${result.taskId ?? "missing"} does not match envelope`);
  }
  if (!result.attemptId || (envelope && result.attemptId !== envelope.attemptId)) {
    errors.push(`subtask ${subtask.id}: result attemptId ${result.attemptId ?? "missing"} does not match envelope attempt`);
  }
  if (result.provenance) {
    if (result.provenance.attemptId !== (envelope?.attemptId ?? result.attemptId)) {
      errors.push(`subtask ${subtask.id}: result provenance attemptId does not match envelope attempt`);
    }
    if (!result.provenance.externalTaskId) {
      errors.push(`subtask ${subtask.id}: result provenance externalTaskId is missing`);
    }
  }
  if (result.status !== "completed") {
    if (!result.summary.trim() && result.blockers.length === 0) {
      errors.push(
        `subtask ${subtask.id}: ${result.status} result has no summary or blocker reason`,
      );
    }
    return { ok: errors.length === 0, errors };
  }
  if (!result.summary.trim()) {
    errors.push(`subtask ${subtask.id}: completed result has empty summary`);
  }
  if (result.provenance?.source === "local-swarm-mcp") {
    if (
      !subtask.localDelegation ||
      subtask.localDelegation.kind !== result.provenance.kind ||
      subtask.risk !== "low" ||
      subtask.kind !== "read" ||
      subtask.mode !== "read-only" ||
      (subtask.files?.length ?? 0) > 0 ||
      subtask.requiredReadCapabilities.length > 0 ||
      subtask.writeCapabilities.length > 0 ||
      !result.provenance.externalTaskId
    ) {
      errors.push(
        `subtask ${subtask.id}: delegated provenance does not match Akho runner evidence for this subtask`,
      );
    }
    if (result.findings.length > 0) {
      errors.push(
        `subtask ${subtask.id}: delegated result must not claim workspace findings`,
      );
    }
    if (result.blockers.length > 0) {
      errors.push(
        `subtask ${subtask.id}: completed delegated result also reports blockers`,
      );
    }
    if (result.filesRead.length > 0) {
      errors.push(
        `subtask ${subtask.id}: delegated result must not claim workspace files`,
      );
    }
    return { ok: errors.length === 0, errors };
  }
  if (result.findings.length === 0) {
    errors.push(
      `subtask ${subtask.id}: completed result has no findings, success is unsupported`,
    );
  }
  // A direct answer with no cited evidence and no files read makes no
  // workspace claim, so there is nothing to verify against files.
  // Evidence is still required when the subtask names files or the
  // result cites any evidence or files.
  const evidenceRequired =
    (subtask.files?.length ?? 0) > 0 ||
    subtask.requiredReadCapabilities.length > 0 ||
    subtask.dependencies.length > 0 ||
    /(exact file evidence|file and line evidence|with file evidence|cite exact|exact evidence|verified findings|\bevidence\b|synthesi[sz]e|synthesis|consolidat\w*|cross[- ]check)/i.test(
      `${subtask.objective} ${subtask.acceptanceCriteria.join(" ")}`,
    );
  const selfContained =
    !evidenceRequired &&
    result.filesRead.length === 0 &&
    result.findings.every((finding) => finding.evidence.length === 0);
  if (result.blockers.length > 0) {
    errors.push(
      `subtask ${subtask.id}: completed result also reports blockers, success claim is inconsistent`,
    );
  }
  for (const path of result.filesRead) {
    if (!isWorkspaceRelativePath(path)) {
      errors.push(
        `subtask ${subtask.id}: filesRead path is out of scope: ${path}`,
      );
    }
  }
  result.findings.forEach((finding, index) => {
    if (!finding.claim.trim()) {
      errors.push(
        `subtask ${subtask.id}: finding ${index + 1} has empty claim`,
      );
    }
    if (finding.evidence.length === 0 && !selfContained) {
      errors.push(
        `subtask ${subtask.id}: finding ${index + 1} has no evidence, claim is unsupported`,
      );
    }
    for (const evidence of finding.evidence) {
      if (!isWorkspaceRelativePath(evidence.path)) {
        errors.push(
          `subtask ${subtask.id}: evidence path is out of scope: ${evidence.path}`,
        );
      }
      if (
        evidence.line !== undefined &&
        (!Number.isInteger(evidence.line) || evidence.line < 1)
      ) {
        errors.push(
          `subtask ${subtask.id}: evidence line is invalid for ${evidence.path}`,
        );
      }
      if (!evidence.observation.trim()) {
        errors.push(
          `subtask ${subtask.id}: evidence observation is empty for ${evidence.path}`,
        );
      }
      if (evidence.verified !== true) {
        errors.push(
          `subtask ${subtask.id}: evidence at ${evidence.path} is unverified, claim is unsupported`,
        );
      }
    }
  });
  if (
    result.findings.length > 0 &&
    result.filesRead.length === 0 &&
    !selfContained
  ) {
    errors.push(
      `subtask ${subtask.id}: findings cite evidence but no files were read, success is unsupported`,
    );
  }
  return { ok: errors.length === 0, errors };
}

export interface SequentialSynthesis {
  schemaVersion: 1;
  objective: string;
  status: "completed" | "partial" | "blocked" | "failed";
  subtasks: Array<{
    id: string;
    status: SubtaskExecutionStatus;
    attempt: number;
    waitingReason?: string;
    repairTurns: number;
    decisionReason?: string;
    summary?: string;
    findings: WorkerResult["findings"];
    blockers: string[];
  }>;
  totals: SubtaskUsage & { repairTurns: number };
  /**
   * Contradictory findings on the same evidence location, kept
   * attributed to their subtasks and never silently merged
   * (issue #22).
   */
  conflicts: Array<{
    location: string;
    entries: Array<{
      subtaskId: string;
      claim: string;
      observation: string;
    }>;
  }>;
  /** Bounded parent-facing text. Typed findings only, no transcripts. */
  text: string;
  truncated?: boolean;
}

export function synthesizeSequentialEvidence(
  plan: DecompositionPlan,
  records: SubtaskExecutionRecord[],
): SequentialSynthesis {
  const byId = new Map(records.map((record) => [record.id, record]));
  const ordered = plan.subtasks.map(
    (task) =>
      byId.get(task.id) ?? {
        id: task.id,
        objective: task.objective,
        status: "pending" as const,
        attempt: 0,
        usage: { ...ZERO_USAGE },
        repairTurns: 0,
      },
  );
  const capped = capTotalResults(
    ordered.map(
      (record) =>
        record.result ?? {
          schemaVersion: 1 as const,
          status: "blocked" as const,
          summary: "",
          findings: [],
          filesRead: [],
          blockers: record.waitingReason ? [record.waitingReason] : [],
        },
    ),
  );
  const truthful = ordered.map((record) => ({
    ...record,
    status:
      record.status === "completed" &&
      record.result &&
      record.result.status !== "completed"
        ? record.result.status
        : record.status,
  }));
  const completed = truthful.filter((r) => r.status === "completed").length;
  const status: SequentialSynthesis["status"] =
    completed === truthful.length
      ? "completed"
      : completed > 0
        ? "partial"
        : truthful.some((r) => r.status === "blocked")
          ? "blocked"
          : "failed";
  const totals = ordered.reduce(
    (sum, record) => ({
      contextTokens: sum.contextTokens + record.usage.contextTokens,
      toolCalls: sum.toolCalls + record.usage.toolCalls,
      tokens: sum.tokens + record.usage.tokens,
      wallMs: sum.wallMs + record.usage.wallMs,
      costUsd:
        sum.costUsd === undefined || record.usage.costUsd === undefined
          ? undefined
          : sum.costUsd + record.usage.costUsd,
      repairTurns: sum.repairTurns + record.repairTurns,
    }),
    { ...ZERO_USAGE, costUsd: 0 as number | undefined, repairTurns: 0 },
  );
  if (ordered.length === 0) {
    totals.costUsd = undefined;
  }

  const subtasks = truthful.map((record, index) => ({
    id: record.id,
    status: record.status,
    attempt: record.attempt,
    ...(record.waitingReason ? { waitingReason: record.waitingReason } : {}),
    repairTurns: record.repairTurns,
    ...(record.decisionReason ? { decisionReason: record.decisionReason } : {}),
    ...(capped[index].summary ? { summary: capped[index].summary } : {}),
    findings: capped[index].findings,
    blockers: capped[index].blockers,
  }));

  const conflicts = detectFindingConflicts(subtasks);
  const lines: string[] = [
    `Sequential read-only decomposition (${status}): ${plan.objective}`,
  ];
  for (const subtask of subtasks) {
    lines.push(`[${subtask.id}] ${subtask.status}: ${subtask.summary ?? ""}`);
    if (subtask.waitingReason) {
      lines.push(`  ${subtask.waitingReason}`);
    }
    if (subtask.repairTurns > 0 || subtask.decisionReason) {
      lines.push(
        `  Repairs: ${subtask.repairTurns}${subtask.decisionReason ? `. ${subtask.decisionReason}` : ""}`,
      );
    }
    for (const finding of subtask.findings) {
      lines.push(`  Finding: ${finding.claim}`);
      for (const evidence of finding.evidence) {
        lines.push(
          `    Evidence: ${evidence.path}${evidence.line ? `:${evidence.line}` : ""} ${evidence.observation}`,
        );
      }
    }
    for (const blocker of subtask.blockers) {
      lines.push(`  Blocker: ${blocker}`);
    }
  }
  for (const conflict of conflicts) {
    lines.push(
      `Conflict at ${conflict.location} (attributed, not merged): ` +
        conflict.entries
          .map((entry) => `[${entry.subtaskId}] ${entry.claim}`)
          .join(" vs "),
    );
  }
  let text = lines.join("\n");
  let truncated = capped.some((result) => result.truncated);
  if (text.length > RESULT_CAPS.totalResultChars) {
    text = text.slice(0, RESULT_CAPS.totalResultChars - 14) + "\n[truncated]";
    truncated = true;
  }
  return {
    schemaVersion: 1,
    objective: plan.objective,
    status,
    subtasks,
    totals,
    conflicts,
    text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * Deterministic conflict detection: findings from different
 * subtasks citing the same evidence location with different
 * observations or claims are contradictory read evidence. They
 * stay attributed per subtask in the synthesis; nothing is
 * merged, averaged, or dropped. Bounded output.
 */
export function detectFindingConflicts(
  subtasks: SequentialSynthesis["subtasks"],
): SequentialSynthesis["conflicts"] {
  const byLocation = new Map<
    string,
    Array<{ subtaskId: string; claim: string; observation: string }>
  >();
  for (const subtask of subtasks) {
    for (const finding of subtask.findings) {
      for (const evidence of finding.evidence) {
        const location = evidence.line
          ? `${evidence.path}:${evidence.line}`
          : evidence.path;
        const list = byLocation.get(location) ?? [];
        list.push({
          subtaskId: subtask.id,
          claim: finding.claim.slice(0, 256),
          observation: evidence.observation.slice(0, 256),
        });
        byLocation.set(location, list);
      }
    }
  }
  const conflicts: SequentialSynthesis["conflicts"] = [];
  for (const [location, entries] of [...byLocation.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const subtaskIds = new Set(entries.map((entry) => entry.subtaskId));
    if (subtaskIds.size < 2) {
      continue;
    }
    const observations = new Set(
      entries.map((entry) => entry.observation.trim().toLowerCase()),
    );
    const claims = new Set(
      entries.map((entry) => entry.claim.trim().toLowerCase()),
    );
    if (observations.size < 2 && claims.size < 2) {
      continue;
    }
    conflicts.push({ location, entries: entries.slice(0, 8) });
    if (conflicts.length >= 16) {
      break;
    }
  }
  return conflicts;
}
