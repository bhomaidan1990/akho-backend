import type { DecompositionSubtask } from "../internal/subagents/decompositionPlan";
import {
  classifyDelegationEligibility,
  classifyDelegationRecovery,
  localInferenceScheduler,
  DelegationDurableState,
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
    requiresWorkspace:
      (subtask.files?.length ?? 0) > 0 ||
      subtask.requiredReadCapabilities.length > 0 ||
      subtask.mode === "write",
    requiresCodeEdit:
      subtask.kind === "write" || subtask.writeCapabilities.length > 0,
    requiresVerification:
      subtask.localDelegation.kind === "verification" ||
      subtask.localDelegation.kind === "testing",
    expectedFormat: subtask.localDelegation.expectedFormat,
    requiredJsonKeys: subtask.localDelegation.requiredJsonKeys,
    risk: subtask.risk,
    acceptanceCriteria: subtask.acceptanceCriteria,
    maxTokens: 1024,
    temperature: 0.2,
    maxOutputChars: 1200,
  };
}

export function isLocalDelegationEligible(
  subtask: DecompositionSubtask,
  prompt: string,
): boolean {
  const request = localDelegationRequestForSubtask(subtask, prompt);
  return !!request && classifyDelegationEligibility(request).eligible;
}


function durableDelegationState(
  journal: WorkerJournal | undefined,
  runId: string,
  workerId: string,
  attempt: number,
): DelegationDurableState & { claimSeq?: number } {
  if (!journal?.readAll) return {};
  let externalTaskId: string | undefined;
  let state: DelegationDurableState["state"];
  let claimSeq: number | undefined;
  let hasClaim = false;
  let terminal = false;
  for (const event of journal.readAll()) {
    if (
      event.runId !== runId ||
      event.workerId !== workerId ||
      event.attempt !== attempt ||
      event.payload?.provenance !== "local-swarm-mcp"
    ) {
      continue;
    }
    if (typeof event.payload.externalTaskId === "string") {
      externalTaskId = event.payload.externalTaskId;
    }
    if (typeof event.payload.submissionClaim === "string") {
      hasClaim = true;
      claimSeq ??= event.seq;
    }
    if (event.type === "worker_result") {
      terminal = true;
      state =
        event.payload.status === "completed"
          ? "completed"
          : event.payload.status === "cancelled"
            ? "cancelled"
            : event.payload.status === "timed_out"
              ? "timed-out"
              : event.payload.status === "blocked"
                ? "interrupted"
                : "failed";
    } else if (typeof event.payload.status === "string") {
      state = event.payload.status as DelegationDurableState["state"];
    }
  }
  return {
    externalTaskId,
    state,
    claimSeq,
    uncertain: !externalTaskId && hasClaim && !terminal,
  };
}

function claimDelegationSubmission(
  journal: WorkerJournal | undefined,
  runId: string,
  workerId: string,
  attempt: number,
  kind: string,
): DelegationDurableState {
  const existing = durableDelegationState(journal, runId, workerId, attempt);
  if (!journal || existing.externalTaskId || existing.uncertain) return existing;
  const claim = journal.append({
    runId,
    workerId,
    attempt,
    type: "worker_state",
    payload: {
      status: "pending",
      provenance: "local-swarm-mcp",
      submissionClaim: `${runId}:${attempt}:${workerId}`,
      kind,
    },
  });
  const after = durableDelegationState(journal, runId, workerId, attempt);
  if (after.claimSeq !== undefined && after.claimSeq < claim.seq) {
    return { ...after, uncertain: !after.externalTaskId };
  }
  return { ...after, uncertain: false };
}

export function createLocalDelegationSubtaskRunner(deps: {
  nativeRunner: SubtaskRunner;
  callTool?: McpToolCaller;
  resolveCallTool?: () => McpToolCaller | undefined;
  journal?: WorkerJournal;
  runId: string;
}): SubtaskRunner {
  return async (args) => {
    const request = localDelegationRequestForSubtask(args.subtask, args.prompt);
    const callTool = deps.resolveCallTool
      ? deps.resolveCallTool()
      : deps.callTool;
    if (
      !request ||
      !callTool ||
      !classifyDelegationEligibility(request).eligible
    ) {
      return deps.nativeRunner(args);
    }
    let durableState: DelegationDurableState;
    try {
      durableState = claimDelegationSubmission(
        deps.journal,
        deps.runId,
        args.subtask.id,
        args.attempt,
        request.kind,
      );
    } catch {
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
    const adapter = new LocalDelegationAdapter(callTool, {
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
    }, {
      scopeId: `${deps.runId}:${args.attempt}`,
      durableState,
    });
    let delegated;
    try {
      const release = await localInferenceScheduler.acquire(
        "background",
        args.signal,
      );
      try {
        delegated = await adapter.execute(workerId, request, {
          timeoutMs: Math.max(1000, args.subtask.budget.timeSeconds * 1000),
          signal: args.signal,
        });
      } finally {
        release();
      }
    } catch (error) {
      delegated = {
        ok: false,
        text: "",
        reason: error instanceof Error ? error.message : String(error),
        provenance: "local-swarm-mcp" as const,
        state: args.signal?.aborted ? ("cancelled" as const) : ("failed" as const),
      };
    }
    const status: WorkerResult["status"] = delegated.ok
      ? "completed"
      : delegated.state === "cancelled"
        ? "cancelled"
        : delegated.state === "timed-out"
          ? "timed_out"
          : delegated.state === "interrupted"
            ? "blocked"
            : "failed";
    let effectiveStatus = status;
    let summary = delegated.ok ? delegated.text : delegated.reason;
    let blockers = delegated.ok ? [] : [delegated.reason];
    try {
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
          resultText: delegated.ok ? delegated.text.slice(0, 1200) : undefined,
        },
      });
    } catch (error) {
      effectiveStatus = "blocked";
      summary = `Delegated result was not accepted because Akho journal persistence failed: ${error instanceof Error ? error.message : String(error)}`;
      blockers = [summary];
    }
    const result = emptyWorkerResult(effectiveStatus, summary, blockers, {
      source: "local-swarm-mcp",
      externalTaskId: delegated.externalTaskId,
      kind: request.kind,
    });
    const worker = snapshot(effectiveStatus === "blocked" ? "blocked" : effectiveStatus, result);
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

export async function recoverLocalDelegations(deps: {
  journal: WorkerJournal;
  callTool: McpToolCaller;
}): Promise<
  Array<{
    runId: string;
    workerId: string;
    state: string;
    retryAllowed: boolean;
  }>
> {
  const latest = new Map<string, any>();
  const settled = new Set<string>();
  for (const event of deps.journal.readAll()) {
    if (!event.workerId || event.payload?.provenance !== "local-swarm-mcp") {
      continue;
    }
    const key = `${event.runId}:${event.attempt}:${event.workerId}`;
    if (event.type === "worker_result") settled.add(key);
    if (event.type === "worker_state" && event.payload.externalTaskId) {
      latest.set(key, event);
    }
  }
  const recovered = [];
  for (const [key, event] of latest) {
    if (settled.has(key)) continue;
    const status = String(event.payload.status ?? "");
    if (
      ["completed", "failed", "cancelled", "timed-out", "interrupted"].includes(
        status,
      )
    ) {
      continue;
    }
    const adapter = new LocalDelegationAdapter(deps.callTool);
    adapter.registerExternal(
      event.workerId,
      String(event.payload.externalTaskId),
    );
    const externalState = await adapter.status(event.workerId);
    const decision = classifyDelegationRecovery({
      externalState,
      idempotent: event.payload.idempotent === true,
    });
    let accepted = false;
    let reason = decision.reason;
    if (externalState === "completed") {
      const result = await adapter.wait(
        event.workerId,
        {
          kind: (event.payload.kind ??
            "summarization") as DelegationRequest["kind"],
          prompt: "recovery",
          expectedFormat: event.payload.expectedFormat,
          requiredJsonKeys: event.payload.requiredJsonKeys,
        },
        1000,
      );
      accepted = result.ok;
      reason = result.reason;
    }
    deps.journal.append({
      runId: event.runId,
      workerId: event.workerId,
      attempt: event.attempt,
      type: "worker_state",
      payload: {
        status: accepted ? "completed" : decision.state,
        detail: reason.slice(0, 500),
        provenance: "local-swarm-mcp",
        externalTaskId: event.payload.externalTaskId,
        kind: event.payload.kind,
        recovery: true,
        retryAllowed: decision.retryAllowed,
      },
    });
    deps.journal.append({
      runId: event.runId,
      workerId: event.workerId,
      attempt: event.attempt,
      type: "worker_result",
      payload: {
        status: accepted ? "completed" : decision.state,
        provenance: "local-swarm-mcp",
        externalTaskId: event.payload.externalTaskId,
        kind: event.payload.kind,
        accepted,
        reason: reason.slice(0, 500),
        recovery: true,
        retryAllowed: decision.retryAllowed,
      },
    });
    recovered.push({
      runId: event.runId,
      workerId: event.workerId,
      state: accepted ? "completed" : decision.state,
      retryAllowed: decision.retryAllowed,
    });
  }
  return recovered;
}
