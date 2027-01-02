import { DatabaseSync } from "node:sqlite";

import { validateDecompositionPlan } from "../../internal/subagents/decompositionPlan";
import type { SequentialExecutionResult } from "../../subagents/sequentialExecutor";
import type { PlanActCaller, PlanActCallerInput } from "./planAct";

export const PHASE_WORKFLOW_ENGINE = "native" as const;

export type PhaseName =
  | "inventory"
  | "synthesizePlan"
  | "validateGraph"
  | "humanApproval"
  | "executePlan"
  | "finalReview";

export type PhaseWorkflowStatus =
  | "awaiting-approval"
  | "passed"
  | "rejected"
  | "invalid-graph"
  | "replan-exhausted";

export interface PhaseContext {
  runId: string;
  planVersion: number;
  attempt: number;
  attemptId: string;
}

export interface ApprovalDecision {
  approved: boolean;
  decisionId: string;
}

export interface PhaseWorkflowInput {
  runId: string;
  planVersion?: number;
  maxReplans?: number;
  requireApproval?: boolean;
  approvalDecision?: ApprovalDecision;
}

export interface PhaseWorkflowResult {
  status: PhaseWorkflowStatus;
  runId: string;
  planVersion: number;
  attempt: number;
  attemptId: string;
  phases: PhaseName[];
  inventoryRef?: string;
  planRef?: string;
  executionRef?: string;
  reviewRef?: string;
  errors: string[];
  duplicate: boolean;
}

export interface PhaseWorkflowDeps {
  inventory(ctx: PhaseContext): Promise<string>;
  synthesizePlan(ctx: PhaseContext): Promise<string>;
  loadPlanInput(ctx: PhaseContext, planRef: string): Promise<unknown>;
  validateGraph?(
    ctx: PhaseContext,
    planInput: unknown,
  ): Promise<{ valid: boolean; errors: string[] }>;
  planAct: PlanActCaller;
  planActInput(
    ctx: PhaseContext,
    planInput: unknown,
  ): Omit<
    PlanActCallerInput,
    "planInput" | "idempotencyKey" | "runId" | "planVersion"
  >;
  finalReview(
    ctx: PhaseContext,
    executionRef: string,
    result: SequentialExecutionResult,
  ): Promise<{ pass: boolean; ref: string }>;
  claims?: PhaseClaimStore;
  idempotencyKey?(ctx: PhaseContext): string;
  onPhase?(phase: PhaseName, ctx: PhaseContext): void;
}

export interface PhaseClaim {
  claimed: boolean;
  ref?: string;
}

export interface PhaseClaimStore {
  claim(key: string): PhaseClaim;
  complete(key: string, ref: string): void;
  release(key: string): void;
}

export class MemoryPhaseClaimStore implements PhaseClaimStore {
  private readonly claims = new Map<string, string | undefined>();

  claim(key: string): PhaseClaim {
    if (this.claims.has(key))
      return { claimed: false, ref: this.claims.get(key) };
    this.claims.set(key, undefined);
    return { claimed: true };
  }

  complete(key: string, ref: string): void {
    this.claims.set(key, ref);
  }

  release(key: string): void {
    if (this.claims.get(key) === undefined) this.claims.delete(key);
  }
}

export class SqlitePhaseClaimStore implements PhaseClaimStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS phase_claims (key TEXT PRIMARY KEY, ref TEXT)",
    );
  }

  claim(key: string): PhaseClaim {
    const inserted = this.db
      .prepare("INSERT OR IGNORE INTO phase_claims (key, ref) VALUES (?, NULL)")
      .run(key);
    if (Number(inserted.changes) === 1) return { claimed: true };
    const row = this.db
      .prepare("SELECT ref FROM phase_claims WHERE key = ?")
      .get(key) as { ref: string | null } | undefined;
    return { claimed: false, ref: row?.ref ?? undefined };
  }

  complete(key: string, ref: string): void {
    this.db
      .prepare("UPDATE phase_claims SET ref = ? WHERE key = ?")
      .run(ref, key);
  }

  release(key: string): void {
    this.db
      .prepare("DELETE FROM phase_claims WHERE key = ? AND ref IS NULL")
      .run(key);
  }

  close(): void {
    this.db.close();
  }
}

export function phaseContext(
  runId: string,
  planVersion: number,
  attempt: number,
): PhaseContext {
  return {
    runId,
    planVersion,
    attempt,
    attemptId: `${runId}:v${planVersion}:a${attempt}`,
  };
}

export function claimKey(ctx: PhaseContext, phase: PhaseName): string {
  return `phase:${ctx.attemptId}:${phase}`;
}

export async function fencedPhase(
  deps: PhaseWorkflowDeps,
  ctx: PhaseContext,
  phase: PhaseName,
  run: () => Promise<string>,
): Promise<string> {
  const store = deps.claims;
  if (!store) return run();
  const key = claimKey(ctx, phase);
  const claim = store.claim(key);
  if (!claim.claimed) {
    if (claim.ref !== undefined) return claim.ref;
    throw new Error(
      `Phase ${phase} for ${ctx.attemptId} was claimed but never completed; outcome unknown, refusing to repeat its side effect.`,
    );
  }
  try {
    const ref = await run();
    store.complete(key, ref);
    return ref;
  } catch (error) {
    store.release(key);
    throw error;
  }
}

export function recordApproval(
  deps: PhaseWorkflowDeps,
  ctx: PhaseContext,
  decision: ApprovalDecision,
): ApprovalDecision {
  if (!decision.decisionId.trim())
    throw new Error("Approval decision requires a non-empty decisionId.");
  const store = deps.claims;
  if (!store) return decision;
  const key = claimKey(ctx, "humanApproval");
  const claim = store.claim(key);
  if (claim.claimed) {
    store.complete(
      key,
      JSON.stringify([decision.decisionId, decision.approved]),
    );
    return decision;
  }
  if (claim.ref === undefined)
    throw new Error(
      `Approval for ${ctx.attemptId} was claimed but never completed; outcome unknown, refusing a second decision.`,
    );
  const [decisionId, approved] = JSON.parse(claim.ref) as [string, boolean];
  return { decisionId, approved };
}

export async function validatePhaseGraph(
  deps: PhaseWorkflowDeps,
  ctx: PhaseContext,
  planRef: string,
): Promise<{ valid: boolean; errors: string[] }> {
  const planInput = await deps.loadPlanInput(ctx, planRef);
  if (deps.validateGraph) return deps.validateGraph(ctx, planInput);
  const validation = validateDecompositionPlan(planInput);
  return validation.ok
    ? { valid: true, errors: [] }
    : { valid: false, errors: validation.errors };
}

export async function executePlanPhase(
  deps: PhaseWorkflowDeps,
  ctx: PhaseContext,
  planRef: string,
): Promise<{ executionRef: string; result: SequentialExecutionResult }> {
  const planInput = await deps.loadPlanInput(ctx, planRef);
  const submission = deps.planAct.submit({
    ...deps.planActInput(ctx, planInput),
    planInput,
    idempotencyKey:
      deps.idempotencyKey?.(ctx) ??
      `phase-workflow:${ctx.attemptId}:executePlan`,
    runId: ctx.runId,
    planVersion: ctx.planVersion,
  });
  const result = await submission.promise;
  return { executionRef: `plan-execution:${ctx.attemptId}`, result };
}

const inFlight = new Map<string, Promise<PhaseWorkflowResult>>();

export function dedupeInFlight(
  key: string,
  run: () => Promise<PhaseWorkflowResult>,
): Promise<PhaseWorkflowResult> {
  const existing = inFlight.get(key);
  if (existing)
    return existing.then((result) => ({ ...result, duplicate: true }));
  const promise = run().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

function baseResult(
  input: PhaseWorkflowInput,
  ctx: PhaseContext,
  phases: PhaseName[],
): PhaseWorkflowResult {
  return {
    status: "replan-exhausted",
    runId: input.runId,
    planVersion: ctx.planVersion,
    attempt: ctx.attempt,
    attemptId: ctx.attemptId,
    phases,
    errors: [],
    duplicate: false,
  };
}

export async function runNativePhaseWorkflow(
  input: PhaseWorkflowInput,
  deps: PhaseWorkflowDeps,
): Promise<PhaseWorkflowResult> {
  if (!input.runId.trim()) throw new Error("Phase workflow requires a runId.");
  const maxReplans = input.maxReplans ?? 1;
  const phases: PhaseName[] = [];
  let planVersion = input.planVersion ?? 1;
  let attempt = 1;
  let inventoryRef: string | undefined;
  for (;;) {
    const ctx = phaseContext(input.runId, planVersion, attempt);
    const result = baseResult(input, ctx, phases);
    if (inventoryRef === undefined) {
      deps.onPhase?.("inventory", ctx);
      phases.push("inventory");
      inventoryRef = await fencedPhase(deps, ctx, "inventory", () =>
        deps.inventory(ctx),
      );
    }
    result.inventoryRef = inventoryRef;
    deps.onPhase?.("synthesizePlan", ctx);
    phases.push("synthesizePlan");
    const planRef = await fencedPhase(deps, ctx, "synthesizePlan", () =>
      deps.synthesizePlan(ctx),
    );
    result.planRef = planRef;
    deps.onPhase?.("validateGraph", ctx);
    phases.push("validateGraph");
    const validation = await validatePhaseGraph(deps, ctx, planRef);
    if (!validation.valid) {
      result.errors = validation.errors;
      if (attempt > maxReplans) return { ...result, status: "invalid-graph" };
      planVersion += 1;
      attempt += 1;
      continue;
    }
    deps.onPhase?.("humanApproval", ctx);
    phases.push("humanApproval");
    if (input.requireApproval) {
      if (!input.approvalDecision || attempt > 1)
        return { ...result, status: "awaiting-approval" };
      const decision = recordApproval(deps, ctx, input.approvalDecision);
      if (!decision.approved) return { ...result, status: "rejected" };
    }
    deps.onPhase?.("executePlan", ctx);
    phases.push("executePlan");
    const { executionRef, result: execution } = await executePlanPhase(
      deps,
      ctx,
      planRef,
    );
    result.executionRef = executionRef;
    deps.onPhase?.("finalReview", ctx);
    phases.push("finalReview");
    const review = await fencedPhase(deps, ctx, "finalReview", async () => {
      const verdict = await deps.finalReview(ctx, executionRef, execution);
      return `${verdict.pass}:${verdict.ref}`;
    });
    const pass = review.startsWith("true:");
    result.reviewRef = review.slice(review.indexOf(":") + 1);
    if (pass) return { ...result, status: "passed" };
    if (attempt > maxReplans) return { ...result, status: "replan-exhausted" };
    planVersion += 1;
    attempt += 1;
  }
}
