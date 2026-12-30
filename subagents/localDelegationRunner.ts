import type { DecompositionSubtask } from "../internal/subagents/decompositionPlan";
import {
  classifyDelegationEligibility,
  classifyDelegationRecovery,
  DelegationRequest,
  LocalDelegationAdapter,
  LocalDelegationGate,
  localInferenceScheduler,
  McpToolCaller,
} from "../internal/subagents/localDelegation";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import {
  LOCAL_SWARM_ALLOWED_TOOLS,
  mcpPresetToolPolicy,
} from "../internal/context/mcp/mcpPresets";
import {
  emptyWorkerResult,
  WorkerResult,
  WorkerSnapshot,
} from "../internal/subagents/workerResult";

import type { WorkerJournal } from "./journal";
import type { SubtaskRunner } from "./sequentialExecutor";

export function findLocalSwarmToolCaller(): McpToolCaller | undefined {
  for (const connection of MCPManagerSingleton.getInstance()
    .getAdapters()
    .values()) {
    const policy = mcpPresetToolPolicy(connection.options ?? {});
    const tools = new Set(connection.tools.map((tool) => tool.name));
    if (
      policy?.id !== "local-swarm-mcp" ||
      connection.status !== "connected" ||
      !tools.has("spawn_task") ||
      !tools.has("wait_task") ||
      !tools.has("cancel_task") ||
      tools.has("spawn_agent_task")
    ) {
      continue;
    }
    return async (tool, args) => {
      if (
        !(LOCAL_SWARM_ALLOWED_TOOLS as readonly string[]).includes(tool) ||
        !tools.has(tool)
      ) {
        throw new Error(`Local delegation tool ${tool} is not allowlisted.`);
      }
      const result = await connection.callTool(tool, args);
      if (result.isError) {
        const text = Array.isArray(result.content)
          ? result.content
              .map((part: any) =>
                part?.type === "text" ? String(part.text ?? "") : "",
              )
              .join("\n")
          : "";
        throw new Error(text || `Local delegation tool ${tool} failed.`);
      }
      return result.structuredContent ?? result;
    };
  }
  return undefined;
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
  scheduler?: LocalDelegationGate;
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
            idempotent: true,
            expectedFormat: request.expectedFormat,
            requiredJsonKeys: request.requiredJsonKeys,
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
    let releaseAdmission: (() => boolean) | undefined;
    let delegated;
    try {
      releaseAdmission = await (
        deps.scheduler ?? localInferenceScheduler
      ).acquire("background", args.signal);
      delegated = await adapter.execute(workerId, request, {
        timeoutMs: Math.max(1000, args.subtask.budget.timeSeconds * 1000),
        signal: args.signal,
      });
    } catch (error) {
      delegated = {
        ok: false,
        text: "",
        reason: error instanceof Error ? error.message : String(error),
        provenance: "local-swarm-mcp" as const,
        state: args.signal.aborted
          ? ("cancelled" as const)
          : ("failed" as const),
      };
    } finally {
      releaseAdmission?.();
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
