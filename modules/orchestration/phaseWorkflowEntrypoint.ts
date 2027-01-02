import { validateDecompositionPlan } from "../../internal/subagents/decompositionPlan";
import type { SequentialExecutionResult } from "../../subagents/sequentialExecutor";
import type { PlanActCaller, PlanActCallerInput } from "./planAct";
import {
  dedupeInFlight,
  runNativePhaseWorkflow,
  SqlitePhaseClaimStore,
  type ApprovalDecision,
  type PhaseName,
  type PhaseWorkflowDeps,
  type PhaseWorkflowInput,
  type PhaseWorkflowResult,
} from "./phaseWorkflow";

export interface PhaseWorkflowOptions {
  resumeDecision?: ApprovalDecision;
}

export async function runPhaseWorkflow(
  input: PhaseWorkflowInput,
  deps: PhaseWorkflowDeps,
  options: PhaseWorkflowOptions = {},
): Promise<PhaseWorkflowResult> {
  const key = `native:${input.runId}:v${input.planVersion ?? 1}`;
  return dedupeInFlight(key, async () =>
    runNativePhaseWorkflow(
      options.resumeDecision
        ? { ...input, approvalDecision: options.resumeDecision }
        : input,
      deps,
    ),
  );
}

export interface ProductionPhaseWorkflowInput {
  runId: string;
  planVersion: number;
  plan: unknown;
  planHash?: string;
  idempotencyKey?: string;
  claimsPath?: string;
  planAct: PlanActCaller;
  planActInput: () => Omit<
    PlanActCallerInput,
    "planInput" | "idempotencyKey" | "runId" | "planVersion"
  >;
  onPhase?: (phase: PhaseName) => void;
}

const productionInFlight = new Map<
  string,
  Promise<{
    workflow: PhaseWorkflowResult;
    execution?: SequentialExecutionResult;
  }>
>();

export async function runProductionPhaseWorkflow(
  input: ProductionPhaseWorkflowInput,
): Promise<{
  workflow: PhaseWorkflowResult;
  execution?: SequentialExecutionResult;
}> {
  const key = `${input.runId}:v${input.planVersion}`;
  const existing = productionInFlight.get(key);
  if (existing) return existing;
  const promise = runProductionPhaseWorkflowOnce(input).finally(() =>
    productionInFlight.delete(key),
  );
  productionInFlight.set(key, promise);
  return promise;
}

async function runProductionPhaseWorkflowOnce(
  input: ProductionPhaseWorkflowInput,
): Promise<{
  workflow: PhaseWorkflowResult;
  execution?: SequentialExecutionResult;
}> {
  let execution: SequentialExecutionResult | undefined;
  const planRef = `plan:${input.runId}:v${input.planVersion}${input.planHash ? `:${input.planHash}` : ""}`;
  const workflow = await runPhaseWorkflow(
    {
      runId: input.runId,
      planVersion: input.planVersion,
      maxReplans: 0,
      requireApproval: false,
    },
    {
      onPhase: (phase) => input.onPhase?.(phase),
      inventory: async () => `inventory:${planRef}`,
      synthesizePlan: async () => planRef,
      loadPlanInput: async () => input.plan,
      validateGraph: async (_ctx, planInput) => {
        const { limits, validationOptions } = input.planActInput();
        const validation = validateDecompositionPlan(
          planInput,
          limits,
          validationOptions,
        );
        return validation.ok
          ? { valid: true, errors: [] }
          : { valid: false, errors: validation.errors };
      },
      planAct: input.planAct,
      claims: input.claimsPath ? new SqlitePhaseClaimStore(input.claimsPath) : undefined,
      idempotencyKey: input.idempotencyKey
        ? () => input.idempotencyKey!
        : undefined,
      planActInput: () => input.planActInput(),
      finalReview: async (_ctx, _executionRef, result) => {
        execution = result;
        const pass =
          result.records.length > 0 &&
          result.records.every((record) => record.status === "completed");
        return {
          pass,
          ref: `review:${planRef}:${pass ? "passed" : "incomplete"}`,
        };
      },
    },
  );
  return { workflow, execution };
}

export const PHASE_WORKFLOW_PRODUCTION_ADOPTION = {
  status: "wired",
  engine: "native-only",
  consumer: "delegateResearch decomposition plan dispatch",
  reason:
    "LangGraph.js verdict is DROP. The native phase workflow wraps the already validated, already approved decomposition plan in delegateResearch: inventory and plan refs derive from runId, planVersion and planHash, graph validation reuses validateDecompositionPlan, execution stays on PlanExecutionService, final review passes only when every record completed, and maxReplans 0 prevents a second execution. No canonical state leaves Akho and no approval flow is invented.",
} as const;
