import type { DecompositionSubtask } from "../internal/subagents/decompositionPlan";
import {
  classifyDelegationEligibility,
  DelegationRequest,
  LocalDelegationAdapter,
  McpToolCaller,
} from "../internal/subagents/localDelegation";
import {
  emptyWorkerResult,
  WorkerResult,
  WorkerSnapshot,
} from "../internal/subagents/workerResult";

import type { WorkerJournal } from "./journal";
import type { SubtaskRunner } from "./sequentialExecutor";

export function localDelegationRequestForSubtask(
  subtask: DecompositionSubtask,
  prompt: string,
): DelegationRequest | undefined {
  if (!subtask.localDelegation) return undefined;
  return {
    kind: subtask.localDelegation.kind,
    prompt: [
      subtask.objective,
      subtask.context ?? prompt,
      `Acceptance: ${subtask.acceptanceCriteria.join("; ")}`,
    ].join("\n\n"),
    requiresWorkspace: (subtask.files?.length ?? 0) > 0,
    requiresCodeEdit: subtask.kind === "write",
    requiresVerification:
      subtask.localDelegation.kind === "verification" ||
      subtask.localDelegation.kind === "testing",
    expectedFormat: subtask.localDelegation.expectedFormat,
    requiredJsonKeys: subtask.localDelegation.requiredJsonKeys,
    risk: subtask.risk,
  };
}

export function isLocalDelegationEligible(
  subtask: DecompositionSubtask,
  prompt: string,
): boolean {
  const request = localDelegationRequestForSubtask(subtask, prompt);
  return !!request && classifyDelegationEligibility(request).eligible;
}

export function createLocalDelegationSubtaskRunner(deps: {
  nativeRunner: SubtaskRunner;
  callTool?: McpToolCaller;
  journal?: WorkerJournal;
  runId: string;
}): SubtaskRunner {
  return async (args) => {
    const request = localDelegationRequestForSubtask(args.subtask, args.prompt);
    if (
      !request ||
      !deps.callTool ||
      !classifyDelegationEligibility(request).eligible
    ) {
      return deps.nativeRunner(args);
    }
    const startedAt = Date.now();
    const workerId = args.subtask.id;
    const snapshot = (
      status: WorkerSnapshot["status"],
      result?: WorkerResult,
    ): WorkerSnapshot => ({
      workerId,
      subtaskId: workerId,
      attempt: args.attempt,
      runId: deps.runId,
      title: args.subtask.objective.slice(0, 80),
      status,
      modelTitle: "local-swarm-mcp",
      modelLocation: "local",
      startedAt,
      endedAt: status === "running" ? undefined : Date.now(),
      elapsedMs: Date.now() - startedAt,
      tokensUsed: 0,
      contextTokens: 0,
      toolsAllowed: [],
      toolsCalled: ["spawn_task", "wait_task"],
      validationFailures: result && !result.summary ? 1 : 0,
      result,
      mode: "read",
    });
    args.onWorkerSnapshot?.(snapshot("running"));
    const adapter = new LocalDelegationAdapter(deps.callTool, {
      onExternalId: (_worker, externalTaskId) => {
        deps.journal?.append({
          runId: deps.runId,
          workerId,
          attempt: args.attempt,
          type: "worker_state",
          payload: {
            status: "running",
            provenance: "local-swarm-mcp",
            externalTaskId,
            kind: request.kind,
          },
        });
      },
      onState: (_worker, state, detail) => {
        deps.journal?.append({
          runId: deps.runId,
          workerId,
          attempt: args.attempt,
          type: "worker_state",
          payload: {
            status: state,
            detail: detail.slice(0, 500),
            provenance: "local-swarm-mcp",
            externalTaskId: adapter.externalTaskId(workerId),
            kind: request.kind,
          },
        });
      },
    });
    const delegated = await adapter.execute(workerId, request, {
      timeoutMs: Math.max(1000, args.subtask.budget.timeSeconds * 1000),
      signal: args.signal,
    });
    const status: WorkerResult["status"] = delegated.ok
      ? "completed"
      : delegated.state === "cancelled"
        ? "cancelled"
        : delegated.state === "timed-out"
          ? "timed_out"
          : delegated.state === "interrupted"
            ? "blocked"
            : "failed";
    const result = emptyWorkerResult(
      status,
      delegated.ok ? delegated.text : delegated.reason,
      delegated.ok ? [] : [delegated.reason],
      {
        source: "local-swarm-mcp",
        externalTaskId: delegated.externalTaskId,
        kind: request.kind,
      },
    );
    deps.journal?.append({
      runId: deps.runId,
      workerId,
      attempt: args.attempt,
      type: "worker_result",
      payload: {
        status,
        provenance: "local-swarm-mcp",
        externalTaskId: delegated.externalTaskId,
        kind: request.kind,
        accepted: delegated.ok,
        reason: delegated.reason.slice(0, 500),
      },
    });
    const worker = snapshot(status === "blocked" ? "blocked" : status, result);
    args.onWorkerSnapshot?.(worker);
    return {
      result,
      usage: {
        contextTokens: 0,
        toolCalls: 2,
        tokens: 0,
        wallMs: Date.now() - startedAt,
      },
      worker,
    };
  };
}
