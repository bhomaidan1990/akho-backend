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
