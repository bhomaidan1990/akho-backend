import {
  dedupeInFlight,
  runNativePhaseWorkflow,
  type ApprovalDecision,
  type PhaseWorkflowDeps,
  type PhaseWorkflowInput,
  type PhaseWorkflowResult,
} from "./phaseWorkflow";

export interface PhaseWorkflowOptions {
  langGraphSpike?: boolean;
  checkpointPath?: string;
  resumeDecision?: ApprovalDecision;
}

export async function runPhaseWorkflow(
  input: PhaseWorkflowInput,
  deps: PhaseWorkflowDeps,
  options: PhaseWorkflowOptions = {},
): Promise<PhaseWorkflowResult> {
  const key = `${options.langGraphSpike ? "langgraph" : "native"}:${input.runId}:v${input.planVersion ?? 1}`;
  return dedupeInFlight(key, async () => {
    if (!options.langGraphSpike)
      return runNativePhaseWorkflow(
        options.resumeDecision
          ? { ...input, approvalDecision: options.resumeDecision }
          : input,
        deps,
      );
    if (!options.checkpointPath)
      throw new Error(
        "LangGraph spike requires an explicit checkpointPath; it is opt-in and never the production default.",
      );
    const spike = await import("./langgraphSpike");
    return spike.runLangGraphPhaseWorkflow(input, deps, {
      checkpointPath: options.checkpointPath,
      resumeDecision: options.resumeDecision,
    });
  });
}
