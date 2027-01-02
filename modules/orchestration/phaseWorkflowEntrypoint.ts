import {
  dedupeInFlight,
  runNativePhaseWorkflow,
  type ApprovalDecision,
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

export const PHASE_WORKFLOW_PRODUCTION_ADOPTION = {
  status: "not-wired",
  engine: "native-only",
  reason:
    "No production consumer supplies inventory, plan synthesis, approval, and final review deps. Production plan dispatch stays on PlanExecutionService through delegateResearch, so wiring this entrypoint now would create a second state machine with invented approval flow. Adoption requires a named production consumer and Belal direction.",
} as const;
