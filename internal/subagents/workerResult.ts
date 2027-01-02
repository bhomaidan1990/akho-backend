import { z } from "zod";

import { isPreferredProvider } from "../llm/modelKind";
import { CapacitySnapshot, parseCapacitySnapshot } from "./capacityTelemetry";
import { parseRepairReplanState, RepairReplanState } from "./repairReplan";
import { CheckOutcome, CheckRecord, parseCheckRecords } from "./verification";

/**
 * Phase A subagent contracts (issue #418).
 *
 * Pure module shared by backend orchestration and the chat UI. It holds
 * the worker lifecycle, the typed result schema, context caps, and the
 * robust JSON extraction ported as an invariant from PR #129. It does
 * not restore any part of the fleet platform removed in PR #169.
 */

export const WORKER_RESULT_SCHEMA_VERSION = 1;

export function deriveAttemptId(
  runId: string,
  workerId: string,
  attempt: number,
): string {
  return `attempt:${encodeURIComponent(runId)}:${encodeURIComponent(workerId)}:${Math.max(1, Math.floor(attempt) || 1)}`;
}

export function deriveRepairAttemptId(
  runId: string,
  workerId: string,
  attempt: number,
  repairTurn: number,
): string {
  const turn = Math.max(0, Math.floor(repairTurn) || 0);
  const base = deriveAttemptId(runId, workerId, attempt);
  return turn > 0 ? `${base}:repair:${turn}` : base;
}

export function parseAttemptId(
  attemptId: string | undefined,
):
  | { runId: string; workerId: string; attempt: number; repairTurn: number }
  | undefined {
  const match = /^attempt:([^:]+):([^:]+):(\d+)(?::repair:(\d+))?$/.exec(
    attemptId ?? "",
  );
  if (!match) return undefined;
  try {
    const parsed = {
      runId: decodeURIComponent(match[1]),
      workerId: decodeURIComponent(match[2]),
      attempt: Number(match[3]),
      repairTurn: Number(match[4] ?? 0),
    };
    if (
      !parsed.runId ||
      !parsed.workerId ||
      parsed.attempt < 1 ||
      (match[4] !== undefined && parsed.repairTurn < 1)
    )
      return undefined;
    if (
      deriveRepairAttemptId(
        parsed.runId,
        parsed.workerId,
        parsed.attempt,
        parsed.repairTurn,
      ) !== attemptId
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function stampWorkerAttempt<
  T extends {
    workerId: string;
    attempt?: number;
    attemptId?: string;
    runId?: string;
    result?: unknown;
    fleet?: WorkerFleetProvenance;
  },
>(worker: T, runId: string, attempt: number, attemptId?: string): T {
  const targetAttempt = Math.max(1, Math.floor(attempt) || 1);
  const candidate = attemptId ?? worker.attemptId;
  const parsed = parseAttemptId(candidate);
  const stale =
    candidate !== undefined &&
    (!parsed ||
      parsed.runId !== runId ||
      parsed.workerId !== worker.workerId ||
      parsed.attempt !== targetAttempt);
  if (stale) return worker;
  const expectedId =
    candidate ?? deriveAttemptId(runId, worker.workerId, targetAttempt);
  const existing =
    worker.result && typeof worker.result === "object"
      ? (worker.result as {
          taskId?: string;
          attemptId?: string;
          provenance?: { attemptId?: string };
        })
      : undefined;
  if (
    (existing?.taskId && existing.taskId !== worker.workerId) ||
    (existing?.attemptId && existing.attemptId !== expectedId) ||
    (existing?.provenance?.attemptId &&
      existing.provenance.attemptId !== expectedId) ||
    (worker.fleet?.attemptId && worker.fleet.attemptId !== expectedId)
  )
    return worker;
  worker.attempt = targetAttempt;
  worker.attemptId =
    candidate ?? deriveAttemptId(runId, worker.workerId, worker.attempt);
  worker.runId = runId;
  if (worker.result && typeof worker.result === "object") {
    const result = worker.result as {
      taskId?: string;
      attemptId?: string;
      provenance?: { attemptId?: string };
    };
    if (!result.taskId) result.taskId = worker.workerId;
    if (!result.attemptId) result.attemptId = worker.attemptId;
    if (result.provenance && !result.provenance.attemptId)
      result.provenance.attemptId = worker.attemptId;
  }
  if (worker.fleet && !worker.fleet.attemptId)
    worker.fleet = { ...worker.fleet, attemptId: worker.attemptId };
  return worker;
}

export const workerStatusSchema = z.enum([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
  "verifying",
  "unknown",
]);
export type WorkerStatus = z.infer<typeof workerStatusSchema>;

export const TERMINAL_WORKER_STATUSES: ReadonlySet<WorkerStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
  "interrupted",
]);

/**
 * Legal lifecycle transitions, ported as an invariant from PR #118 and
 * rewritten for the Phase A state set. Terminal states have no exits, so
 * a late result can never overwrite a cancelled or timed out worker.
 */
const LEGAL_TRANSITIONS: Record<WorkerStatus, readonly WorkerStatus[]> = {
  queued: [
    "running",
    "cancelling",
    "cancelled",
    "interrupted",
    "blocked",
    "unknown",
  ],
  running: [
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "timed_out",
    "budget_exhausted",
    "blocked",
    "interrupted",
    "verifying",
    "unknown",
  ],
  verifying: ["completed", "failed", "blocked", "interrupted", "cancelling"],
  unknown: ["completed", "failed", "blocked", "interrupted", "cancelled"],
  cancelling: ["cancelled", "timed_out", "failed", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  timed_out: [],
  budget_exhausted: [],
  blocked: [],
  interrupted: [],
};

export interface WorkerTransitionVerification {
  expectedAttemptId: string;
  expectedExternalTaskId: string;
  evidence: {
    taskId: string;
    attemptId: string;
    externalTaskId: string;
    result: {
      status: string;
      taskId?: string;
      attemptId?: string;
      provenance?: {
        source?: string;
        attemptId?: string;
        externalTaskId?: string;
      };
    };
  };
}

export function canTransitionWorker(
  from: WorkerStatus,
  to: WorkerStatus,
  verification?: WorkerTransitionVerification,
): boolean {
  if (from === "unknown" && to === "completed") {
    const e = verification?.evidence;
    return (
      !!e &&
      !!verification.expectedAttemptId &&
      !!verification.expectedExternalTaskId &&
      e.attemptId === verification.expectedAttemptId &&
      e.externalTaskId === verification.expectedExternalTaskId &&
      e.result.status === "completed" &&
      e.result.taskId === e.taskId &&
      e.result.attemptId === e.attemptId &&
      e.result.provenance?.source === "local-swarm-mcp" &&
      e.result.provenance.attemptId === e.attemptId &&
      e.result.provenance.externalTaskId === e.externalTaskId
    );
  }
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function transitionWorker(
  from: WorkerStatus,
  to: WorkerStatus,
  verification?: WorkerTransitionVerification,
): WorkerStatus {
  if (!canTransitionWorker(from, to, verification)) {
    throw new Error(`Illegal worker transition: ${from} -> ${to}`);
  }
  return to;
}

export const RESULT_CAPS = {
  summaryChars: 1200,
  maxFindings: 12,
  claimChars: 600,
  maxEvidencePerFinding: 6,
  pathChars: 300,
  observationChars: 400,
  maxFilesRead: 40,
  maxBlockers: 8,
  blockerChars: 400,
  /** About 2k tokens per worker at roughly 4 chars per token. */
  resultChars: 8000,
  /** About 6k tokens total returned to the parent. */
  totalResultChars: 24000,
} as const;

const cappedString = (max: number) => z.string().min(1).max(max);

export const workerEvidenceSchema = z.object({
  path: cappedString(RESULT_CAPS.pathChars),
  line: z.number().int().min(1).optional(),
  observation: cappedString(RESULT_CAPS.observationChars),
  /**
   * Set by the orchestrator, never trusted from the model: true only
   * when the file was actually accessed during the run and the line,
   * when given, exists in that file. Absent or false means the
   * location is model-reported and unverified.
   */
  verified: z.boolean().optional(),
});
export type WorkerEvidence = z.infer<typeof workerEvidenceSchema>;

export const workerFindingSchema = z.object({
  claim: cappedString(RESULT_CAPS.claimChars),
  evidence: z
    .array(workerEvidenceSchema)
    .max(RESULT_CAPS.maxEvidencePerFinding),
});
export type WorkerFinding = z.infer<typeof workerFindingSchema>;

export const workerResultStatusSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
]);
export type WorkerResultStatus = z.infer<typeof workerResultStatusSchema>;

export const workerResultSchema = z.object({
  schemaVersion: z.literal(WORKER_RESULT_SCHEMA_VERSION),
  status: workerResultStatusSchema,
  summary: z.string().max(RESULT_CAPS.summaryChars),
  findings: z.array(workerFindingSchema).max(RESULT_CAPS.maxFindings),
  filesRead: z
    .array(cappedString(RESULT_CAPS.pathChars))
    .max(RESULT_CAPS.maxFilesRead),
  blockers: z
    .array(cappedString(RESULT_CAPS.blockerChars))
    .max(RESULT_CAPS.maxBlockers),
  truncated: z.boolean().optional(),
  truncatedFindings: z.number().int().min(0).max(1000).optional(),
  taskId: z.string().min(1).max(200).optional(),
  attemptId: z.string().min(1).max(512).optional(),
  artifacts: z.array(cappedString(RESULT_CAPS.pathChars)).max(40).optional(),
  tests: z.array(cappedString(RESULT_CAPS.blockerChars)).max(40).optional(),
  provenance: z
    .object({
      source: z.literal("local-swarm-mcp"),
      attemptId: z.string().min(1).max(512).optional(),
      externalTaskId: z.string().min(1).max(200).optional(),
      kind: z.string().min(1).max(80),
      endpointId: z.string().min(1).max(300).optional(),
      deviceId: z.string().min(1).max(200).optional(),
      instanceId: z.string().min(1).max(200).optional(),
      modelId: z.string().min(1).max(200).optional(),
    })
    .strict()
    .optional(),
});
export type WorkerResult = z.infer<typeof workerResultSchema>;
export const executionWorkerResultSchema = workerResultSchema
  .extend({
    taskId: z.string().min(1).max(200),
    attemptId: z.string().min(1).max(512),
  })
  .superRefine((result, ctx) => {
    const parsed = parseAttemptId(result.attemptId);
    if (!parsed || parsed.workerId !== result.taskId) {
      ctx.addIssue({
        code: "custom",
        path: ["attemptId"],
        message: "attemptId must be canonical for taskId",
      });
    }
    if (
      result.provenance &&
      (result.provenance.attemptId !== result.attemptId ||
        !result.provenance.externalTaskId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["provenance"],
        message: "provenance attempt and external task identity are required",
      });
    }
  });
export type ExecutionWorkerResult = z.infer<typeof executionWorkerResultSchema>;

export function normalizeProseWorkerResult(
  text: string,
  filesRead: string[] = [],
): WorkerResult | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (
    /^blocked\b[:\s-]/i.test(clean) ||
    /"status"\s*:\s*"blocked"/i.test(text)
  ) {
    return emptyWorkerResult(
      "blocked",
      clean.slice(0, RESULT_CAPS.summaryChars),
      [clean],
    );
  }
  if (
    clean.length < 40 ||
    /^(error|failed|i (cannot|can't|am unable)|unable to)\b/i.test(clean)
  ) {
    return undefined;
  }
  const summaryMatch = text.match(/"summary"\s*:\s*"([^"]{12,})"/);
  // Small models often print malformed JSON instead of calling
  // submit_result. Salvage the quoted claim and reason values and
  // simple key: level pairs before falling back to prose lines, so a
  // substantive answer is not discarded for JSON syntax alone.
  const quoted = [
    ...text.matchAll(/"(?:claim|reason|summary)"\s*:\s*"([^"]{8,})"/g),
  ].map((match) => match[1].trim());
  const pairs = [
    ...text.matchAll(/"([A-Za-z][\w -]{2,60})"\s*:\s*"(low|medium|high)"/gi),
  ].map(
    (match) => `${match[1].replace(/[-_]+/g, " ")}: ${match[2].toLowerCase()}`,
  );
  const parts = text
    .split(/\n+/)
    .map((part) =>
      part
        .replace(/^\s*(?:[-*]|\d+[.)])\s*/, "")
        .replace(/^\s*[{}\]]+\s*/, "")
        .replace(/^"(?:summary|claim|reason)"\s*:\s*"/, "")
        .replace(/",?\s*$/, "")
        .replace(/^```\w*\s*$/, "")
        .trim(),
    )
    .filter(
      (part) =>
        part.length >= 12 &&
        !/^"(?:findings|evidence|filesRead|blockers)"/.test(part) &&
        !/^[{}[\],]+$/.test(part),
    );
  const salvaged = [...new Set([...quoted, ...pairs])].filter(
    (part) => part.length >= 8,
  );
  const claims = (
    salvaged.length > 0
      ? salvaged
      : parts.length > 1
        ? parts
        : clean.split(/(?<=[.!?])\s+/)
  )
    .map((part) => part.trim())
    .filter(
      (part) =>
        part.length >= 8 &&
        !/^(short claim|short answer)\b/i.test(part) &&
        !/(risks assessed|classification (completed|based)|submission successful|final submission|research submission|result submitted)/i.test(
          part,
        ),
    )
    .slice(0, RESULT_CAPS.maxFindings);
  if (claims.length === 0) return undefined;
  return capWorkerResult({
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: "completed",
    summary: summaryMatch?.[1] ?? claims[0],
    findings: claims.map((claim) => ({
      claim,
      evidence: filesRead.slice(0, 1).map((path) => ({
        path,
        observation:
          "Worker inspected this file during the run and reported this claim.",
      })),
    })),
    filesRead,
    blockers: [],
  });
}

export function emptyWorkerResult(
  status: WorkerResultStatus,
  summary: string,
  blockers: string[] = [],
  provenance?: WorkerResult["provenance"],
): WorkerResult {
  return {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status,
    summary: summary.slice(0, RESULT_CAPS.summaryChars),
    findings: [],
    filesRead: [],
    blockers: blockers
      .map((blocker) => blocker.slice(0, RESULT_CAPS.blockerChars))
      .filter((blocker) => blocker.trim().length > 0)
      .slice(0, RESULT_CAPS.maxBlockers),
    ...(provenance ? { provenance } : {}),
  };
}

function truncateText(
  value: string,
  max: number,
): { text: string; truncated: boolean } {
  if (value.length <= max) {
    return { text: value, truncated: false };
  }
  const marker = " [truncated]";
  return {
    text: value.slice(0, Math.max(0, max - marker.length)) + marker,
    truncated: true,
  };
}

/**
 * Enforce field and total caps with visible truncation. Applied to every
 * result before it reaches the parent, whatever the model produced.
 */
export function capWorkerResult(input: WorkerResult): WorkerResult {
  let truncated = input.truncated === true;
  const cap = (value: string, max: number): string => {
    const result = truncateText(value, max);
    truncated = truncated || result.truncated;
    return result.text;
  };

  const usableFindings = input.findings.filter(
    (finding) => finding.claim.trim().length > 0,
  );
  // Verified findings survive the initial cap first; dropped findings
  // are recorded in truncatedFindings below, never silently lost.
  const selectedFindings = usableFindings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        Number(hasVerifiedEvidence(b.finding)) -
          Number(hasVerifiedEvidence(a.finding)) || a.index - b.index,
    )
    .slice(0, RESULT_CAPS.maxFindings)
    .sort((a, b) => a.index - b.index)
    .map(({ finding }) => finding);
  const initialDroppedFindings =
    usableFindings.length - selectedFindings.length;
  const findings = selectedFindings.map((finding) => {
    if (finding.evidence.length > RESULT_CAPS.maxEvidencePerFinding) {
      truncated = true;
    }
    return {
      claim: cap(finding.claim, RESULT_CAPS.claimChars),
      evidence: finding.evidence
        .filter(
          (evidence) =>
            evidence.path.trim().length > 0 &&
            evidence.observation.trim().length > 0,
        )
        .sort(
          (a, b) => Number(b.verified === true) - Number(a.verified === true),
        )
        .slice(0, RESULT_CAPS.maxEvidencePerFinding)
        .map((evidence) => ({
          path: cap(evidence.path, RESULT_CAPS.pathChars),
          ...(evidence.line !== undefined ? { line: evidence.line } : {}),
          observation: cap(evidence.observation, RESULT_CAPS.observationChars),
          ...(evidence.verified !== undefined
            ? { verified: evidence.verified }
            : {}),
        })),
    };
  });
  if (initialDroppedFindings > 0) {
    truncated = true;
  }
  const uniqueFiles = [...new Set(input.filesRead)].filter(
    (path) => path.trim().length > 0,
  );
  const usableBlockers = input.blockers.filter(
    (blocker) => blocker.trim().length > 0,
  );
  if (
    uniqueFiles.length > RESULT_CAPS.maxFilesRead ||
    usableBlockers.length > RESULT_CAPS.maxBlockers ||
    (input.artifacts?.length ?? 0) > 40 ||
    (input.tests?.length ?? 0) > 40
  ) {
    truncated = true;
  }

  const result: WorkerResult = {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: input.status,
    summary: cap(input.summary, RESULT_CAPS.summaryChars),
    findings,
    filesRead: uniqueFiles
      .slice(0, RESULT_CAPS.maxFilesRead)
      .map((path) => cap(path, RESULT_CAPS.pathChars)),
    blockers: usableBlockers
      .slice(0, RESULT_CAPS.maxBlockers)
      .map((blocker) => cap(blocker, RESULT_CAPS.blockerChars)),
    ...(input.provenance ? { provenance: input.provenance } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.artifacts ? { artifacts: input.artifacts.slice(0, 40) } : {}),
    ...(input.tests ? { tests: input.tests.slice(0, 40) } : {}),
  };

  while (
    JSON.stringify(result).length > RESULT_CAPS.resultChars &&
    result.findings.length > 0
  ) {
    if (!trimOneFinding(result)) break;
    truncated = true;
  }
  while (
    JSON.stringify(result).length > RESULT_CAPS.resultChars &&
    result.filesRead.length > 0
  ) {
    result.filesRead.pop();
    truncated = true;
  }
  if (initialDroppedFindings > 0) {
    result.truncatedFindings =
      (result.truncatedFindings ?? 0) + initialDroppedFindings;
  }
  if (truncated) {
    result.truncated = true;
  }
  return result;
}

function hasVerifiedEvidence(finding: WorkerFinding): boolean {
  return finding.evidence.some((evidence) => evidence.verified === true);
}

/**
 * Remove one finding for budget trimming, preserving evidence: findings
 * without verified evidence go first, and the last verified finding is
 * never removed, so a trimmed result still carries its proof location.
 */
function trimOneFinding(result: WorkerResult): boolean {
  let index = -1;
  for (let i = result.findings.length - 1; i >= 0; i--) {
    if (!hasVerifiedEvidence(result.findings[i])) {
      index = i;
      break;
    }
  }
  if (index === -1 && result.findings.length > 1) {
    index = result.findings.length - 1;
  }
  if (index === -1) return false;
  result.findings.splice(index, 1);
  result.truncatedFindings = (result.truncatedFindings ?? 0) + 1;
  return true;
}

/** Cap the combined payload returned to the parent, visibly. */
export function capTotalResults(results: WorkerResult[]): WorkerResult[] {
  const capped = results.map(capWorkerResult);
  const size = (result: WorkerResult) => JSON.stringify(result).length;
  let total = capped.reduce((sum, result) => sum + size(result), 0);
  // Fair allocation: always trim the currently largest result, so one
  // task cannot keep its full budget while a later task loses every
  // finding to the shared cap.
  while (total > RESULT_CAPS.totalResultChars) {
    const candidates = capped
      .filter((result) => result.findings.length > 0)
      .sort((a, b) => size(b) - size(a));
    let trimmed = false;
    for (const result of candidates) {
      const before = size(result);
      if (trimOneFinding(result)) {
        result.truncated = true;
        total -= before - size(result);
        trimmed = true;
        break;
      }
    }
    if (!trimmed) {
      const withFiles = capped
        .filter((result) => result.filesRead.length > 0)
        .sort((a, b) => size(b) - size(a))[0];
      if (!withFiles) break;
      const before = size(withFiles);
      withFiles.filesRead.pop();
      withFiles.truncated = true;
      total -= before - size(withFiles);
    }
  }
  return capped;
}

/**
 * Extract the first balanced JSON object from model text. Handles code
 * fences, leading prose, and trailing tokens after the object, the
 * failure mode fixed in PR #129. Returns undefined when no balanced
 * object exists.
 */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start === -1) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export type ParsedWorkerResult =
  { ok: true; result: WorkerResult } | { ok: false; error: string };

/**
 * Validate a candidate result from a submit_result tool call or from
 * extracted JSON text. Missing schemaVersion and status are filled by
 * the orchestrator, never trusted from the model.
 */
export function parseWorkerResult(
  candidate: unknown,
  status: WorkerResultStatus = "completed",
): ParsedWorkerResult {
  if (candidate === null || typeof candidate !== "object") {
    return { ok: false, error: "Result is not a JSON object." };
  }
  const record = candidate as Record<string, unknown>;
  // Caps truncate visibly instead of rejecting: a small model that
  // writes a long observation still produced real evidence, and the
  // parent sees the [truncated] marker. Types stay strict.
  let truncated = false;
  const capStr = (value: unknown, max: number): unknown => {
    if (typeof value !== "string") {
      return value;
    }
    const result = truncateText(value, max);
    truncated = truncated || result.truncated;
    return result.text;
  };
  const findings = Array.isArray(record.findings)
    ? record.findings.slice(0, RESULT_CAPS.maxFindings).map((finding) => {
        if (finding === null || typeof finding !== "object") {
          return finding;
        }
        const f = finding as Record<string, unknown>;
        return {
          claim: capStr(f.claim, RESULT_CAPS.claimChars),
          evidence: Array.isArray(f.evidence)
            ? f.evidence
                .slice(0, RESULT_CAPS.maxEvidencePerFinding)
                .map((evidence) => {
                  if (evidence === null || typeof evidence !== "object") {
                    return evidence;
                  }
                  const e = evidence as Record<string, unknown>;
                  return {
                    path: capStr(e.path, RESULT_CAPS.pathChars),
                    ...(typeof e.line === "number"
                      ? { line: Math.max(1, Math.floor(e.line)) }
                      : {}),
                    observation: capStr(
                      e.observation,
                      RESULT_CAPS.observationChars,
                    ),
                    // verified is orchestrator-set; a model-supplied
                    // value is deliberately not copied here.
                  };
                })
            : f.evidence,
        };
      })
    : [];
  if (
    Array.isArray(record.findings) &&
    record.findings.length > RESULT_CAPS.maxFindings
  ) {
    truncated = true;
  }
  const capList = (value: unknown, maxItems: number, maxChars: number) =>
    Array.isArray(value)
      ? value.slice(0, maxItems).map((item) => capStr(item, maxChars))
      : [];
  // A model may honestly declare blocked or failed, never a
  // terminal state owned by the orchestrator such as cancelled.
  const blockers = capList(
    record.blockers,
    RESULT_CAPS.maxBlockers,
    RESULT_CAPS.blockerChars,
  ) as string[];
  const summaryText =
    typeof record.summary === "string" ? record.summary.trim() : "";
  const declaredStatus =
    record.status === "blocked" || record.status === "failed"
      ? record.status
      : blockers.length > 0 || /^blocked\b[:\s-]/i.test(summaryText)
        ? "blocked"
        : status;
  const normalized = {
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: declaredStatus,
    summary:
      typeof record.summary === "string"
        ? capStr(record.summary, RESULT_CAPS.summaryChars)
        : "",
    findings,
    filesRead: capList(
      record.filesRead,
      RESULT_CAPS.maxFilesRead,
      RESULT_CAPS.pathChars,
    ),
    blockers:
      declaredStatus === "blocked" && blockers.length === 0 && summaryText
        ? [summaryText.slice(0, RESULT_CAPS.blockerChars)]
        : blockers,
    ...(truncated ? { truncated: true } : {}),
  };
  if (declaredStatus === "completed" && findings.length === 0) {
    return {
      ok: false,
      error: "Completed result must contain at least one finding.",
    };
  }
  const parsed = workerResultSchema.safeParse(normalized);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `Invalid worker result at ${issue.path.join(".") || "root"}: ${issue.message}`,
    };
  }
  return { ok: true, result: capWorkerResult(parsed.data) };
}

export interface WorkerDiffFile {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  renamedFrom?: string;
}

export interface WorkerDiffSummary {
  baseCommit: string;
  files: WorkerDiffFile[];
  patchPreview: string;
  truncated?: boolean;
  truncatedFindings?: number;
  /** Complete-diff content hash rechecked at Apply, issue #24. */
  contentHash?: string;
}

/**
 * Truthful isolation state for a write worker, issue #24. A git
 * worktree is workspace isolation only, never an OS sandbox.
 * Repository test execution is either blocked or explicitly
 * approved host execution; there is no implicit sandbox claim.
 */
export interface WorkerIsolationState {
  workspace: "git-worktree";
  process: "host";
  testExecution: "blocked" | "host-approved";
  description: string;
}

/** Bounded scheduling explanation for one worker, issue #23. */
export interface WorkerSchedulingState {
  /** Parallel read-only admission enabled for this run. */
  parallelEnabled: boolean;
  origin: "local" | "ssh" | "remote" | "cloud" | "unknown";
  /** Effective resource limit governing this worker. */
  resourceLimit: number;
  poolKey: string;
  capacityStatus: string;
  /** Bounded usage. Undefined cost means unknown, never zero. */
  usage: {
    contextTokens: number;
    toolCalls: number;
    tokens: number;
    costUsd?: number;
  };
}

export interface WorkerRoutingTrace {
  traceVersion: 1;
  policyVersion: 1;
  modelSetVersion: string;
  modelId: string;
  source: "explicit" | "pinned" | "automatic" | "default" | "none";
  origin: "local" | "ssh" | "remote" | "cloud" | "unknown";
  tier?: "fast" | "balanced" | "strong";
  estimatedCost?: number;
  reason: string;
  excluded: Array<{
    modelId: string;
    reasons: string[];
  }>;
}

export interface WorkerFleetContextEvidence {
  provider?: string;
  loadedContextTokens?: number;
  configuredContextTokens?: number;
  contextPerSlot?: number;
  parallelSlots?: number;
  activeSlots?: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  vramPerSlotMiB?: number;
  modelWeightsMiB?: number;
  kvCacheBytesPerToken?: number;
  kvCacheMiBPerSlot?: number;
  requiredVramMiBPerSlot?: number;
  measuredSlots?: number;
  capacityScore?: number;
  observedAt?: number;
}

export interface WorkerContextRequirement {
  systemTokens: number;
  toolTokens: number;
  taskTokens: number;
  evidenceTokens: number;
  outputReserveTokens: number;
  safetyTokens: number;
  requiredTokens: number;
}

/** Per-worker context allocation, isolated from every other worker. */
export interface WorkerFleetContext {
  allocationKey: string;
  sessionId: string;
  allocatedTokens: number;
  requestedTokens: number;
  budgetTokens: number;
  usedTokens: number;
  inputTokens: number;
  outputTokens: number;
  modelContextTokens?: number;
  effectiveContextTokens?: number;
  requirement: WorkerContextRequirement;
  source:
    | "measured"
    | "effective"
    | "loaded"
    | "configured"
    | "context-per-slot"
    | "model"
    | "unknown";
  isolation: "worker";
  queued?: boolean;
  queueReason?: string;
  fallbackReason?: string;
  evidence?: WorkerFleetContextEvidence;
}

export const WORKER_MIN_CONTEXT_TOKENS = 32768;

const validTokens = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
const countTokens = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;

/**
 * Measured parallel slots at one requested window. Weights are shared
 * once per loaded instance, KV cache is per slot. Free VRAM bounds
 * additional slots, total VRAM bounds all slots for the instance.
 * Unknown inputs stay unknown, never a guessed slot count.
 */
export function measuredContextSlots(args: {
  requestedTokens: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  modelWeightsMiB?: number;
  kvCacheBytesPerToken?: number;
  vramPerSlotMiB?: number;
  parallelSlots?: number;
  activeSlots?: number;
  resident?: boolean;
}): {
  kvCacheMiBPerSlot?: number;
  requiredVramMiBPerSlot?: number;
  measuredSlots?: number;
  capacityScore: number;
} {
  const kvBytes = validTokens(args.kvCacheBytesPerToken);
  const kvCacheMiBPerSlot = kvBytes
    ? Math.ceil((kvBytes * args.requestedTokens) / (1024 * 1024))
    : undefined;
  const requiredVramMiBPerSlot =
    kvCacheMiBPerSlot ?? validTokens(args.vramPerSlotMiB);
  const weights = countTokens(args.modelWeightsMiB);
  const candidates: number[] = [];
  if (validTokens(args.parallelSlots)) {
    candidates.push(validTokens(args.parallelSlots)!);
  }
  if (requiredVramMiBPerSlot && args.vramTotalMiB !== undefined) {
    candidates.push(
      Math.max(
        0,
        Math.floor(
          Math.max(0, args.vramTotalMiB - weights) / requiredVramMiBPerSlot,
        ),
      ),
    );
  }
  if (requiredVramMiBPerSlot && args.vramFreeMiB !== undefined) {
    const free = Math.max(0, args.vramFreeMiB);
    // An unloaded candidate must fit weights plus KV in free VRAM
    // beside resident models; resident weights are already counted
    // in used VRAM, so only KV bounds additional resident slots.
    candidates.push(
      args.resident === false && weights > 0
        ? free < weights + requiredVramMiBPerSlot
          ? 0
          : 1 +
            Math.floor(
              (free - weights - requiredVramMiBPerSlot) /
                requiredVramMiBPerSlot,
            )
        : countTokens(args.activeSlots) +
            Math.floor(free / requiredVramMiBPerSlot),
    );
  }
  const measuredSlots = candidates.length ? Math.min(...candidates) : undefined;
  return {
    ...(kvCacheMiBPerSlot ? { kvCacheMiBPerSlot } : {}),
    ...(requiredVramMiBPerSlot ? { requiredVramMiBPerSlot } : {}),
    ...(measuredSlots !== undefined ? { measuredSlots } : {}),
    capacityScore:
      (measuredSlots ?? 0) * 1_000_000 +
      Math.min(999_999, countTokens(args.vramFreeMiB)),
  };
}

/**
 * Allocate one worker window: max(configured floor, task estimate),
 * capped only by a model or provider hard limit. A loaded window
 * below the floor is not a hard limit when trained context supports
 * growth, the request asks the provider for the allocated window.
 * Capacity shortfall queues the worker at the full allocation
 * instead of shrinking it to a tiny context.
 */
export function allocateWorkerFleetContext(args: {
  endpointId?: string;
  deviceId?: string;
  instanceId?: string;
  modelId: string;
  workerId: string;
  runId?: string;
  attempt?: number;
  budgetTokens?: number;
  minContextTokens?: number;
  requirement?: Partial<Omit<WorkerContextRequirement, "requiredTokens">>;
  trainedContextTokens?: number;
  loadedContextTokens?: number;
  configuredContextTokens?: number;
  effectiveContextTokens?: number;
  modelContextTokens?: number;
  contextPerSlot?: number;
  parallelSlots?: number;
  activeSlots?: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  vramPerSlotMiB?: number;
  modelWeightsMiB?: number;
  kvCacheBytesPerToken?: number;
  provider?: string;
  observedAt?: number;
  usedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
}): WorkerFleetContext {
  const enc = (value: string | undefined) =>
    encodeURIComponent(value?.trim() ?? "");
  const attempt = validTokens(args.attempt) ?? 1;
  const sessionId = `worker:${enc(args.runId ?? "run")}:${enc(args.workerId)}:${attempt}`;
  const allocationKey = `fleet-context:${enc(args.endpointId)}/${enc(args.deviceId)}/${enc(args.instanceId)}/${enc(args.modelId)}/${sessionId}`;
  const requirement: WorkerContextRequirement = {
    systemTokens: countTokens(args.requirement?.systemTokens),
    toolTokens: countTokens(args.requirement?.toolTokens),
    taskTokens: countTokens(args.requirement?.taskTokens),
    evidenceTokens: countTokens(args.requirement?.evidenceTokens),
    outputReserveTokens: countTokens(args.requirement?.outputReserveTokens),
    safetyTokens: countTokens(args.requirement?.safetyTokens),
    requiredTokens: 0,
  };
  requirement.requiredTokens =
    requirement.systemTokens +
    requirement.toolTokens +
    requirement.taskTokens +
    requirement.evidenceTokens +
    requirement.outputReserveTokens +
    requirement.safetyTokens;
  const floor = validTokens(args.minContextTokens) ?? WORKER_MIN_CONTEXT_TOKENS;
  const budgetTokens = Math.max(
    validTokens(args.budgetTokens) ?? 0,
    requirement.requiredTokens,
    floor,
  );
  const requestedTokens = Math.max(floor, budgetTokens);
  const trained = validTokens(args.trainedContextTokens);
  const loaded = validTokens(args.loadedContextTokens);
  const configured = validTokens(args.configuredContextTokens);
  const effective = validTokens(args.effectiveContextTokens);
  const modelContext = validTokens(args.modelContextTokens) ?? trained;
  const perSlot = validTokens(args.contextPerSlot);
  const parallelSlots = validTokens(args.parallelSlots);
  const activeSlots = countTokens(args.activeSlots);
  const measured = measuredContextSlots({
    requestedTokens,
    vramFreeMiB: args.vramFreeMiB,
    vramTotalMiB: args.vramTotalMiB,
    modelWeightsMiB: args.modelWeightsMiB,
    kvCacheBytesPerToken: args.kvCacheBytesPerToken,
    vramPerSlotMiB: args.vramPerSlotMiB,
    parallelSlots,
    activeSlots,
    resident: loaded !== undefined,
  });
  // Hard caps: trained max, explicit user window, per-slot window.
  // Ollama can grow num_ctx per request, so its loaded window is
  // evidence only. llama.cpp context is fixed at instance load, so
  // loaded and effective windows cap preferred providers.
  const hardCaps: Array<{
    value: number;
    source: WorkerFleetContext["source"];
  }> = [];
  if (trained) hardCaps.push({ value: trained, source: "model" });
  if (configured) hardCaps.push({ value: configured, source: "configured" });
  if (perSlot) hardCaps.push({ value: perSlot, source: "context-per-slot" });
  if (isPreferredProvider(args.provider)) {
    if (loaded) hardCaps.push({ value: loaded, source: "loaded" });
    if (effective) hardCaps.push({ value: effective, source: "effective" });
  }
  const hardCap = hardCaps.sort((a, b) => a.value - b.value)[0];
  const knownWindow = effective ?? loaded ?? modelContext;
  // Allocation never shrinks below the requested floor. A hard cap
  // or VRAM fit below the floor queues the worker for measured
  // capacity on another endpoint or device instead of starting it
  // in a tiny context that cannot hold the bounded packet.
  let allocatedTokens = requestedTokens;
  const evidence: WorkerFleetContextEvidence = {
    ...(args.provider?.trim()
      ? { provider: args.provider.trim().slice(0, 128) }
      : {}),
    ...(loaded ? { loadedContextTokens: loaded } : {}),
    ...(configured ? { configuredContextTokens: configured } : {}),
    ...(perSlot ? { contextPerSlot: perSlot } : {}),
    ...(parallelSlots ? { parallelSlots } : {}),
    activeSlots,
    ...(args.vramFreeMiB !== undefined && Number.isFinite(args.vramFreeMiB)
      ? { vramFreeMiB: Math.max(0, Math.floor(args.vramFreeMiB)) }
      : {}),
    ...(validTokens(args.vramTotalMiB)
      ? { vramTotalMiB: validTokens(args.vramTotalMiB) }
      : {}),
    ...(validTokens(args.vramPerSlotMiB)
      ? { vramPerSlotMiB: validTokens(args.vramPerSlotMiB) }
      : {}),
    ...(validTokens(args.modelWeightsMiB)
      ? { modelWeightsMiB: validTokens(args.modelWeightsMiB) }
      : {}),
    ...(validTokens(args.kvCacheBytesPerToken)
      ? { kvCacheBytesPerToken: validTokens(args.kvCacheBytesPerToken) }
      : {}),
    ...(measured.kvCacheMiBPerSlot
      ? { kvCacheMiBPerSlot: measured.kvCacheMiBPerSlot }
      : {}),
    ...(measured.requiredVramMiBPerSlot
      ? { requiredVramMiBPerSlot: measured.requiredVramMiBPerSlot }
      : {}),
    ...(measured.measuredSlots !== undefined
      ? { measuredSlots: measured.measuredSlots }
      : {}),
    capacityScore: measured.capacityScore,
    ...(args.observedAt !== undefined &&
    Number.isFinite(args.observedAt) &&
    args.observedAt > 0
      ? { observedAt: args.observedAt }
      : {}),
  };
  const proof =
    `trained ${trained ?? "unknown"}, loaded ${loaded ?? "unknown"}, ` +
    `effective ${effective ?? "unknown"}, contextPerSlot ${perSlot ?? "unknown"}, ` +
    `parallelSlots ${parallelSlots ?? "unknown"}, activeSlots ${activeSlots}, ` +
    `measuredSlots ${measured.measuredSlots ?? "unknown"}, ` +
    `weights ${evidence.modelWeightsMiB ?? "unknown"} MiB, ` +
    `KV ${evidence.kvCacheBytesPerToken ?? "unknown"} bytes/token, ` +
    `KV/slot ${measured.kvCacheMiBPerSlot ?? "unknown"} MiB, ` +
    `VRAM free ${evidence.vramFreeMiB ?? "unknown"}/${evidence.vramTotalMiB ?? "unknown"} MiB, ` +
    `provider ${evidence.provider ?? "unknown"}`;
  let queued = false;
  let queueReason: string | undefined;
  let fallbackReason: string | undefined;
  const kvBytes = validTokens(args.kvCacheBytesPerToken);
  if (
    allocatedTokens >= requestedTokens &&
    measured.measuredSlots === 0 &&
    kvBytes &&
    args.vramTotalMiB !== undefined
  ) {
    const fitTokens = Math.floor(
      (Math.max(0, args.vramTotalMiB - countTokens(args.modelWeightsMiB)) *
        1024 *
        1024) /
        kvBytes,
    );
    if (fitTokens < requestedTokens) {
      queued = true;
      queueReason =
        `Queued for a ${requestedTokens} token slot: device VRAM fits ` +
        `${fitTokens} tokens at this KV size, below the worker floor; ` +
        `allocation was not shrunk. ${proof}.`;
      fallbackReason = queueReason;
    }
  }
  if (hardCap && hardCap.value < requestedTokens) {
    queued = true;
    queueReason =
      `Queued for a ${requestedTokens} token slot: ${hardCap.source} ` +
      `hard limit is ${hardCap.value}, below the worker floor; ` +
      `allocation was not shrunk. ${proof}.`;
    fallbackReason = queueReason;
  } else if (!knownWindow && !hardCap) {
    fallbackReason =
      `Allocated ${allocatedTokens} tokens with no live model context ` +
      `reported; measured capacity must confirm the slot. ${proof}.`;
  } else if (
    !queued &&
    measured.measuredSlots !== undefined &&
    activeSlots >= measured.measuredSlots
  ) {
    queued = true;
    queueReason =
      `Queued for a ${allocatedTokens} token slot: ${activeSlots} active, ` +
      `${measured.measuredSlots} measured slots at this window; ${proof}.`;
  }
  const source: WorkerFleetContext["source"] =
    allocatedTokens >= requestedTokens &&
    measured.measuredSlots !== undefined &&
    measured.measuredSlots > 0
      ? "measured"
      : hardCap && hardCap.value >= requestedTokens
        ? hardCap.source
        : effective
          ? "effective"
          : loaded
            ? "loaded"
            : modelContext
              ? "model"
              : "unknown";
  return {
    allocationKey,
    sessionId,
    allocatedTokens,
    requestedTokens,
    budgetTokens,
    usedTokens: countTokens(args.usedTokens),
    inputTokens: countTokens(args.inputTokens),
    outputTokens: countTokens(args.outputTokens),
    ...(modelContext ? { modelContextTokens: modelContext } : {}),
    ...(hardCap
      ? {
          effectiveContextTokens: Math.min(
            hardCap.value,
            allocatedTokens || hardCap.value,
          ),
        }
      : knownWindow
        ? { effectiveContextTokens: knownWindow }
        : {}),
    requirement,
    source,
    isolation: "worker",
    ...(queued ? { queued, queueReason } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    evidence,
  };
}

export function normalizeWorkerFleetContext(
  value: WorkerFleetContext | undefined,
): WorkerFleetContext | undefined {
  if (!value || value.isolation !== "worker") return undefined;
  const bounded = (text: string | undefined, max: number) => {
    const trimmed = text?.trim().slice(0, max);
    return trimmed ? trimmed : undefined;
  };
  const allocationKey = bounded(value.allocationKey, 1024);
  const sessionId = bounded(value.sessionId, 512);
  if (!allocationKey || !sessionId) return undefined;
  const count = (n: number | undefined) =>
    n !== undefined && Number.isFinite(n) && n > 0
      ? Math.min(Math.floor(n), 10_000_000)
      : 0;
  const evidenceKeys = [
    "loadedContextTokens",
    "configuredContextTokens",
    "contextPerSlot",
    "parallelSlots",
    "activeSlots",
    "vramFreeMiB",
    "vramTotalMiB",
    "vramPerSlotMiB",
    "modelWeightsMiB",
    "kvCacheBytesPerToken",
    "kvCacheMiBPerSlot",
    "requiredVramMiBPerSlot",
    "measuredSlots",
    "capacityScore",
    "observedAt",
  ] as const;
  const evidence = value.evidence
    ? {
        ...(bounded(value.evidence.provider, 128)
          ? { provider: bounded(value.evidence.provider, 128) }
          : {}),
        ...Object.fromEntries(
          evidenceKeys
            .filter(
              (key) =>
                value.evidence![key] !== undefined &&
                Number.isFinite(value.evidence![key]) &&
                value.evidence![key]! >= 0,
            )
            .map((key) => [key, Math.floor(value.evidence![key]!)]),
        ),
      }
    : undefined;
  const req = value.requirement;
  const requirement: WorkerContextRequirement = {
    systemTokens: count(req?.systemTokens),
    toolTokens: count(req?.toolTokens),
    taskTokens: count(req?.taskTokens),
    evidenceTokens: count(req?.evidenceTokens),
    outputReserveTokens: count(req?.outputReserveTokens),
    safetyTokens: count(req?.safetyTokens),
    requiredTokens: 0,
  };
  requirement.requiredTokens =
    count(req?.requiredTokens) ||
    requirement.systemTokens +
      requirement.toolTokens +
      requirement.taskTokens +
      requirement.evidenceTokens +
      requirement.outputReserveTokens +
      requirement.safetyTokens;
  return {
    allocationKey,
    sessionId,
    allocatedTokens: count(value.allocatedTokens),
    requestedTokens:
      count(value.requestedTokens) || count(value.allocatedTokens),
    budgetTokens: count(value.budgetTokens),
    usedTokens: count(value.usedTokens),
    inputTokens: count(value.inputTokens),
    outputTokens: count(value.outputTokens),
    ...(validTokens(value.modelContextTokens)
      ? { modelContextTokens: validTokens(value.modelContextTokens) }
      : {}),
    ...(validTokens(value.effectiveContextTokens)
      ? { effectiveContextTokens: validTokens(value.effectiveContextTokens) }
      : {}),
    requirement,
    source: [
      "measured",
      "effective",
      "loaded",
      "configured",
      "context-per-slot",
      "model",
      "unknown",
    ].includes(value.source)
      ? value.source
      : "unknown",
    isolation: "worker",
    ...(value.queued ? { queued: true } : {}),
    ...(bounded(value.queueReason, 1024)
      ? { queueReason: bounded(value.queueReason, 1024) }
      : {}),
    ...(bounded(value.fallbackReason, 1024)
      ? { fallbackReason: bounded(value.fallbackReason, 1024) }
      : {}),
    ...(evidence && Object.keys(evidence).length ? { evidence } : {}),
  };
}

export interface WorkerFleetProvenance {
  agentId: string;
  attemptId?: string;
  machine: string;
  origin: "local" | "ssh" | "remote" | "cloud" | "unknown";
  endpointId?: string;
  deviceId?: string;
  instanceId?: string;
  modelId: string;
  modelIdentityId?: string;
  modelTitle: string;
  task: string;
  status: WorkerStatus;
  resultSummary?: string;
  blocker?: string;
  context?: WorkerFleetContext;
}

export function workerFleetProvenance(args: {
  agentId: string;
  attemptId?: string;
  task: string;
  status: WorkerStatus;
  machine?: string;
  origin: WorkerFleetProvenance["origin"];
  endpointId?: string;
  deviceId?: string;
  instanceId?: string;
  modelId?: string;
  modelIdentityId?: string;
  modelTitle?: string;
  result?: WorkerResult;
  waitingReason?: string;
  error?: string;
  context?: WorkerFleetContext;
}): WorkerFleetProvenance | undefined {
  const bounded = (value: string | undefined, max: number) => {
    const text = value?.trim().slice(0, max);
    return text ? text : undefined;
  };
  const agentId = bounded(args.agentId, 128);
  const task = bounded(args.task, 600);
  const modelId = bounded(args.modelId, 300);
  const modelTitle = bounded(args.modelTitle, 300) ?? modelId;
  const machine = bounded(args.machine, 128) ?? args.origin;
  if (!agentId || !task || !modelId || !modelTitle) return undefined;
  const blocker = bounded(
    args.result?.blockers[0] ?? args.waitingReason ?? args.error,
    1024,
  );
  return {
    agentId,
    ...(bounded(args.attemptId, 512)
      ? { attemptId: bounded(args.attemptId, 512) }
      : {}),
    machine,
    origin: args.origin,
    ...(bounded(args.endpointId, 512)
      ? { endpointId: bounded(args.endpointId, 512) }
      : {}),
    ...(bounded(args.deviceId, 200)
      ? { deviceId: bounded(args.deviceId, 200) }
      : {}),
    ...(bounded(args.instanceId, 200)
      ? { instanceId: bounded(args.instanceId, 200) }
      : {}),
    modelId,
    ...(bounded(args.modelIdentityId, 512)
      ? { modelIdentityId: bounded(args.modelIdentityId, 512) }
      : {}),
    modelTitle,
    task,
    status: args.status,
    ...(bounded(args.result?.summary, 1200)
      ? { resultSummary: bounded(args.result?.summary, 1200) }
      : {}),
    ...(blocker ? { blocker } : {}),
    ...(normalizeWorkerFleetContext(args.context)
      ? { context: normalizeWorkerFleetContext(args.context) }
      : {}),
  };
}

export interface FleetBlocker {
  kind: "tailscale-approval";
  machine: string;
  user?: string;
  sshPort: number;
  remotePort: number;
  approvalUrl: string;
  recordedAt: number;
  expiresAt: number;
}

export function validateTailscaleApprovalUrl(
  value: unknown,
): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "login.tailscale.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !/^\/a\/[A-Za-z0-9_-]{1,256}$/.test(url.pathname)
  ) {
    return undefined;
  }
  return url.toString();
}

export function normalizeFleetBlocker(
  value: unknown,
): FleetBlocker | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const approvalUrl = validateTailscaleApprovalUrl(record.approvalUrl);
  const machine =
    typeof record.machine === "string" ? record.machine.trim() : "";
  const user =
    typeof record.user === "string" && record.user.trim()
      ? record.user.trim()
      : undefined;
  const sshPort = record.sshPort;
  const remotePort = record.remotePort;
  const recordedAt = record.recordedAt;
  const expiresAt = record.expiresAt;
  if (
    record.kind !== "tailscale-approval" ||
    !approvalUrl ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(machine) ||
    machine.includes("..") ||
    (user !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(user)) ||
    !Number.isInteger(sshPort) ||
    (sshPort as number) < 1 ||
    (sshPort as number) > 65535 ||
    !Number.isInteger(remotePort) ||
    (remotePort as number) < 1 ||
    (remotePort as number) > 65535 ||
    typeof recordedAt !== "number" ||
    !Number.isFinite(recordedAt) ||
    recordedAt <= 0 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= recordedAt
  ) {
    return undefined;
  }
  return {
    kind: "tailscale-approval",
    machine,
    ...(user ? { user } : {}),
    sshPort: sshPort as number,
    remotePort: remotePort as number,
    approvalUrl,
    recordedAt,
    expiresAt,
  };
}

export interface WorkerSnapshot {
  workerId: string;
  attemptId?: string;
  /** Execution attempt, 1-based. Retry creates a new attempt (442). */
  attempt?: number;
  /** Owning run for this worker when a snapshot merges parallel runs. */
  runId?: string;
  /** Decomposition subtask id when this worker runs a plan subtask. */
  subtaskId?: string;
  /** Explicit dependency or budget waiting reason, issue #17. */
  waitingReason?: string;
  scheduling?: WorkerSchedulingState;
  routing?: WorkerRoutingTrace;
  fleet?: WorkerFleetProvenance;
  repairAttempts?: number;
  decisionReason?: string;
  title: string;
  status: WorkerStatus;
  modelTitle: string;
  modelLocation: string;
  startedAt?: number;
  endedAt?: number;
  elapsedMs: number;
  tokensUsed: number;
  contextTokens: number;
  toolsAllowed: string[];
  toolsCalled: string[];
  validationFailures: number;
  error?: string;
  result?: WorkerResult;
  mode?: "read" | "write";
  isolation?: WorkerIsolationState;
  diff?: WorkerDiffSummary;
  applyState?:
    "pending" | "applied" | "rejected" | "conflict" | "abandoned" | "none";
  /** Verification checks bound to this worker diff, issue #26. */
  checks?: CheckRecord[];
  verificationOutcome?: CheckOutcome;
  /** Why Apply is unavailable, when verification does not pass. */
  applyBlockedReason?: string;
}

export interface WorkerRunSynthesis {
  status: "completed" | "partial" | "blocked" | "failed";
  objective: string;
  totals: {
    contextTokens: number;
    toolCalls: number;
    tokens: number;
    wallMs: number;
    costUsd?: number;
    repairTurns: number;
  };
  subtasks: Array<{
    id: string;
    title?: string;
    status: WorkerStatus | "pending" | "waiting";
    attempt: number;
    waitingReason?: string;
    repairTurns: number;
    decisionReason?: string;
    blockers?: string[];
  }>;
  completedDependencies?: Array<{ id: string; title: string }>;
  blockedDependencies?: Array<{
    id: string;
    title: string;
    status: string;
    blocker: string;
  }>;
}

export interface WorkerRunSnapshot {
  runId: string;
  sessionId?: string;
  toolCallId?: string;
  createdAt: number;
  workers: WorkerSnapshot[];
  status?: WorkerRunSynthesis["status"];
  synthesis?: string | WorkerRunSynthesis;
  synthesisState?: WorkerRunSynthesis;
  verification?: {
    outcome: CheckOutcome;
    checks: Array<{
      id: string;
      outcome: CheckOutcome;
      evidenceKind: string;
      reason: string;
    }>;
  };
  notice?: string;
  workersStarted?: number;
  autoDelegation?: {
    outcome: "completed" | "partial" | "blocked" | "failed" | "not-started";
    failures: string[];
    notice?: string;
    untrustedEvidence: true;
    doNotRedelegate: true;
  };
  /**
   * Durable journal health when Phase C journaling is configured.
   * durable is false whenever persistence is degraded: the run is
   * then session-only and must not be presented as durable.
   */
  persistence?: {
    durable: boolean;
    degraded: boolean;
    error?: string;
  };
  /** Deterministic verification checks for this run (issue #19). */
  checks?: CheckRecord[];
  verificationOutcome?: CheckOutcome;
  /** Repair, replan, approval, and blocker state, issue #20. */
  repairReplan?: RepairReplanState;
  /** Bounded capacity snapshot behind scheduling, issue #21. */
  capacity?: CapacitySnapshot;
  blockers?: FleetBlocker[];
}

export const workerSnapshotSchema = z.object({
  workerId: z.string(),
  attemptId: z.string().min(1).max(512).optional(),
  attempt: z.number().int().min(1).optional(),
  runId: z.string().optional(),
  subtaskId: z.string().optional(),
  waitingReason: z.string().max(512).optional(),
  scheduling: z
    .object({
      parallelEnabled: z.boolean(),
      origin: z.enum(["local", "ssh", "remote", "cloud", "unknown"]),
      resourceLimit: z.number().int().min(1).max(64),
      poolKey: z.string().max(256),
      capacityStatus: z.string().max(64),
      usage: z.object({
        contextTokens: z.number().min(0).max(10_000_000),
        toolCalls: z.number().int().min(0).max(100_000),
        tokens: z.number().min(0).max(10_000_000),
        costUsd: z.number().min(0).max(1_000_000).optional(),
      }),
    })
    .optional(),
  routing: z
    .object({
      traceVersion: z.literal(1),
      policyVersion: z.literal(1),
      modelSetVersion: z.string().max(32),
      modelId: z.string().max(128),
      source: z.enum(["explicit", "pinned", "automatic", "default", "none"]),
      origin: z.enum(["local", "ssh", "remote", "cloud", "unknown"]),
      tier: z.enum(["fast", "balanced", "strong"]).optional(),
      estimatedCost: z.number().nonnegative().optional(),
      reason: z.string().max(240),
      excluded: z
        .array(
          z.object({
            modelId: z.string().max(128),
            reasons: z.array(z.string().max(80)).max(2),
          }),
        )
        .max(2),
    })
    .optional(),
  fleet: z
    .object({
      agentId: z.string().min(1).max(128),
      attemptId: z.string().min(1).max(512).optional(),
      machine: z.string().min(1).max(128),
      origin: z.enum(["local", "ssh", "remote", "cloud", "unknown"]),
      endpointId: z.string().min(1).max(512).optional(),
      deviceId: z.string().min(1).max(200).optional(),
      instanceId: z.string().min(1).max(200).optional(),
      modelId: z.string().min(1).max(300),
      modelIdentityId: z.string().min(1).max(512).optional(),
      modelTitle: z.string().min(1).max(300),
      task: z.string().min(1).max(600),
      status: workerStatusSchema,
      resultSummary: z.string().max(1200).optional(),
      blocker: z.string().max(1024).optional(),
      context: z
        .object({
          allocationKey: z.string().min(1).max(1024),
          sessionId: z.string().min(1).max(512),
          allocatedTokens: z.number().int().min(0).max(10_000_000),
          requestedTokens: z.number().int().min(0).max(10_000_000),
          budgetTokens: z.number().int().min(0).max(10_000_000),
          usedTokens: z.number().int().min(0).max(10_000_000),
          inputTokens: z.number().int().min(0).max(10_000_000),
          outputTokens: z.number().int().min(0).max(10_000_000),
          modelContextTokens: z
            .number()
            .int()
            .min(1)
            .max(10_000_000)
            .optional(),
          effectiveContextTokens: z
            .number()
            .int()
            .min(1)
            .max(10_000_000)
            .optional(),
          requirement: z
            .object({
              systemTokens: z.number().int().min(0),
              toolTokens: z.number().int().min(0),
              taskTokens: z.number().int().min(0),
              evidenceTokens: z.number().int().min(0),
              outputReserveTokens: z.number().int().min(0),
              safetyTokens: z.number().int().min(0),
              requiredTokens: z.number().int().min(0),
            })
            .strict(),
          source: z.enum([
            "measured",
            "effective",
            "loaded",
            "configured",
            "context-per-slot",
            "model",
            "unknown",
          ]),
          isolation: z.literal("worker"),
          queued: z.boolean().optional(),
          queueReason: z.string().max(1024).optional(),
          fallbackReason: z.string().max(1024).optional(),
          evidence: z
            .object({
              provider: z.string().max(128).optional(),
              loadedContextTokens: z.number().int().min(0).optional(),
              configuredContextTokens: z.number().int().min(0).optional(),
              contextPerSlot: z.number().int().min(0).optional(),
              parallelSlots: z.number().int().min(0).optional(),
              activeSlots: z.number().int().min(0).optional(),
              vramFreeMiB: z.number().int().min(0).optional(),
              vramTotalMiB: z.number().int().min(0).optional(),
              vramPerSlotMiB: z.number().int().min(0).optional(),
              modelWeightsMiB: z.number().int().min(0).optional(),
              kvCacheBytesPerToken: z.number().int().min(0).optional(),
              kvCacheMiBPerSlot: z.number().int().min(0).optional(),
              requiredVramMiBPerSlot: z.number().int().min(0).optional(),
              measuredSlots: z.number().int().min(0).optional(),
              capacityScore: z.number().int().min(0).optional(),
              observedAt: z.number().min(0).optional(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  repairAttempts: z.number().int().min(0).max(32).optional(),
  decisionReason: z.string().max(512).optional(),
  title: z.string(),
  status: workerStatusSchema,
  modelTitle: z.string(),
  modelLocation: z.string(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  elapsedMs: z.number(),
  tokensUsed: z.number(),
  contextTokens: z.number(),
  toolsAllowed: z.array(z.string()),
  toolsCalled: z.array(z.string()),
  validationFailures: z.number(),
  error: z.string().optional(),
  result: workerResultSchema.optional(),
  mode: z.enum(["read", "write"]).optional(),
  isolation: z
    .object({
      workspace: z.literal("git-worktree"),
      process: z.literal("host"),
      testExecution: z.enum(["blocked", "host-approved"]),
      description: z.string().max(512),
    })
    .optional(),
  diff: z
    .object({
      baseCommit: z.string(),
      files: z.array(
        z.object({
          path: z.string(),
          status: z.string(),
          additions: z.number().optional(),
          deletions: z.number().optional(),
          binary: z.boolean().optional(),
          renamedFrom: z.string().optional(),
        }),
      ),
      patchPreview: z.string(),
      truncated: z.boolean().optional(),
      taskId: z.string().min(1).max(200).optional(),
      attemptId: z.string().min(1).max(512).optional(),
      artifacts: z
        .array(cappedString(RESULT_CAPS.pathChars))
        .max(40)
        .optional(),
      tests: z.array(cappedString(RESULT_CAPS.blockerChars)).max(40).optional(),
      contentHash: z.string().max(128).optional(),
    })
    .optional(),
  applyState: z
    .enum(["pending", "applied", "rejected", "conflict", "abandoned", "none"])
    .optional(),
  checks: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  verificationOutcome: z
    .enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"])
    .optional(),
  applyBlockedReason: z.string().max(1024).optional(),
});

const workerRunSynthesisSchema = z.object({
  status: z.enum(["completed", "partial", "blocked", "failed"]),
  objective: z.string().max(600),
  totals: z.object({
    contextTokens: z.number().min(0).max(10_000_000),
    toolCalls: z.number().int().min(0).max(100_000),
    tokens: z.number().min(0).max(10_000_000),
    wallMs: z.number().min(0).max(86_400_000),
    costUsd: z.number().min(0).max(1_000_000).optional(),
    repairTurns: z.number().int().min(0).max(32),
  }),
  subtasks: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        title: z.string().max(300).optional(),
        status: z.enum([
          "pending",
          "waiting",
          "queued",
          "running",
          "cancelling",
          "completed",
          "failed",
          "cancelled",
          "timed_out",
          "budget_exhausted",
          "blocked",
          "interrupted",
        ]),
        attempt: z.number().int().min(0).max(32),
        waitingReason: z.string().max(512).optional(),
        repairTurns: z.number().int().min(0).max(32),
        decisionReason: z.string().max(512).optional(),
        blockers: z.array(z.string().max(400)).max(8).optional(),
      }),
    )
    .max(8),
  completedDependencies: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        title: z.string().min(1).max(300),
      }),
    )
    .max(8)
    .optional(),
  blockedDependencies: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        title: z.string().min(1).max(300),
        status: z.string().min(1).max(64),
        blocker: z.string().min(1).max(512),
      }),
    )
    .max(8)
    .optional(),
});

export const workerRunSnapshotSchema = z.object({
  runId: z.string(),
  sessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  createdAt: z.number(),
  workers: z.array(workerSnapshotSchema),
  status: z.enum(["completed", "partial", "blocked", "failed"]).optional(),
  synthesis: z
    .union([z.string().max(20000), workerRunSynthesisSchema])
    .optional(),
  synthesisState: workerRunSynthesisSchema.optional(),
  verification: z
    .object({
      outcome: z.enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"]),
      checks: z
        .array(
          z.object({
            id: z.string().min(1).max(128),
            outcome: z.enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"]),
            evidenceKind: z.string().min(1).max(64),
            reason: z.string().max(512),
          }),
        )
        .max(64),
    })
    .optional(),
  notice: z.string().max(2000).optional(),
  workersStarted: z.number().int().min(0).max(1000).optional(),
  autoDelegation: z
    .object({
      outcome: z.enum([
        "completed",
        "partial",
        "blocked",
        "failed",
        "not-started",
      ]),
      failures: z.array(z.string().max(512)).max(32),
      notice: z.string().max(2000).optional(),
      untrustedEvidence: z.literal(true),
      doNotRedelegate: z.literal(true),
    })
    .optional(),
  persistence: z
    .object({
      durable: z.boolean(),
      degraded: z.boolean(),
      error: z.string().optional(),
    })
    .optional(),
  checks: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  verificationOutcome: z
    .enum(["PASS", "FAIL", "SKIPPED", "NOT RUN"])
    .optional(),
  repairReplan: z.record(z.string(), z.unknown()).optional(),
  capacity: z.record(z.string(), z.unknown()).optional(),
  blockers: z.array(z.record(z.string(), z.unknown())).max(32).optional(),
});

/** Parse a run snapshot from tool output text, for the chat UI. */
export function parseWorkerRunSnapshot(
  text: string,
): WorkerRunSnapshot | undefined {
  const candidate = extractJsonObject(text);
  const parsed = workerRunSnapshotSchema.safeParse(candidate);
  if (!parsed.success) {
    return undefined;
  }
  // Normalize check records on the way in: inconsistent PASS
  // downgrades to NOT RUN before the UI can render it (issue #19).
  return {
    ...parsed.data,
    workers: parsed.data.workers.map((worker) => ({
      ...worker,
      checks: worker.checks ? parseCheckRecords(worker.checks) : undefined,
    })),
    checks: parsed.data.checks
      ? parseCheckRecords(parsed.data.checks)
      : undefined,
    repairReplan: parsed.data.repairReplan
      ? parseRepairReplanState(parsed.data.repairReplan)
      : undefined,
    capacity: parsed.data.capacity
      ? parseCapacitySnapshot(parsed.data.capacity)
      : undefined,
    blockers: parsed.data.blockers
      ?.map((blocker) => normalizeFleetBlocker(blocker))
      .filter((blocker): blocker is FleetBlocker => blocker !== undefined),
  };
}

export const SUBAGENT_PHASE_A_LIMITS = {
  maxWorkers: 3,
  maxStepsPerWorker: 12,
  runTimeoutMs: 10 * 60 * 1000,
  maxToolsPerWorker: 8,
  parentOverheadTokenBudget: 600,
} as const;

export function clampMaxWorkers(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SUBAGENT_PHASE_A_LIMITS.maxWorkers;
  }
  return Math.min(
    SUBAGENT_PHASE_A_LIMITS.maxWorkers,
    Math.max(1, Math.floor(value)),
  );
}

export const SUBAGENT_PHASE_C_LIMITS = {
  defaultMaxWriters: 2,
  hardMaxWriters: 3,
} as const;

/** Phase C writer cap: default 2, hard max 3, minimum 1. */
export function clampMaxWriters(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return SUBAGENT_PHASE_C_LIMITS.defaultMaxWriters;
  }
  return Math.min(
    SUBAGENT_PHASE_C_LIMITS.hardMaxWriters,
    Math.max(1, Math.floor(value)),
  );
}
