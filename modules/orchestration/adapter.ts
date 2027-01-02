import {
  READ_CAPABILITIES,
  type DecompositionSubtask,
  type ReadCapability,
} from "../../internal/subagents/decompositionPlan";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import { assertValidTaskGraph } from "./graph";
import { executePlanAct, type PlanActResult } from "./planAct";
import type {
  AgentExecutor,
  AgentResult,
  AgentTask,
  ExecutionContext,
  ExecutionStatus,
} from "./types";
import { verifyAgentResult } from "./verification";

function toSubtask(task: AgentTask): DecompositionSubtask {
  return {
    id: task.id,
    objective: task.prompt || task.title,
    acceptanceCriteria: task.acceptanceCriteria.length
      ? task.acceptanceCriteria
      : [`Complete: ${task.title}`],
    dependencies: task.dependencies,
    requiredReadCapabilities: task.requiredCapabilities.filter(
      (capability): capability is ReadCapability =>
        (READ_CAPABILITIES as readonly string[]).includes(capability),
    ),
    requiresVision: false,
    kind: "read",
    writeCapabilities: [],
    risk: "normal",
    budget: {
      contextTokens: task.contextBudgetTokens ?? 32768,
      toolCalls: 20,
      timeSeconds: 600,
    },
    status: "pending",
    mode: "read-only",
  };
}

const STATUS_MAP: Record<string, ExecutionStatus> = {
  completed: "completed",
  blocked: "blocked",
  cancelled: "cancelled",
  failed: "failed",
  timed_out: "failed",
  budget_exhausted: "blocked",
};

export function productionAgentExecutor(runner: SubtaskRunner): AgentExecutor {
  const statuses = new Map<string, ExecutionStatus>();
  const controllers = new Map<string, AbortController>();
  return {
    async execute(
      task: AgentTask,
      context: ExecutionContext,
    ): Promise<AgentResult> {
      assertValidTaskGraph([
        task,
        ...task.dependencies.map((id) => ({
          id,
          title: id,
          prompt: id,
          dependencies: [],
          acceptanceCriteria: [],
          requiredCapabilities: [],
        })),
      ]);
      if (
        !Number.isInteger(context.attempt) ||
        context.attempt < 1 ||
        (context.attemptId !== String(context.attempt) &&
          !context.attemptId.endsWith(":" + context.attempt))
      ) {
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "blocked" as const,
          evidence: [],
          blockers: [
            "attempt identity mismatch: attemptId " +
              context.attemptId +
              " does not carry attempt " +
              context.attempt,
          ],
        };
      }
      const executionId = `${context.runId}:${task.id}:${context.attemptId}`;
      const controller = new AbortController();
      controllers.set(executionId, controller);
      const signal = context.signal
        ? AbortSignal.any([context.signal, controller.signal])
        : controller.signal;
      statuses.set(executionId, "running");
      try {
        const outcome = await runner({
          subtask: toSubtask(task),
          prompt: task.prompt,
          attempt: context.attempt,
          signal,
        });
        const result: AgentResult = {
          taskId: task.id,
          attemptId: context.attemptId,
          status: STATUS_MAP[outcome.result.status] ?? "failed",
          evidence: outcome.result.findings.flatMap((finding) =>
            finding.evidence.map(
              (item) =>
                `${item.path}${item.line ? `:${item.line}` : ""} ${item.observation}`,
            ),
          ),
          blockers: outcome.result.blockers,
          summary: outcome.result.summary,
        };
        const verification = verifyAgentResult(result, {
          taskId: task.id,
          attemptId: context.attemptId,
        });
        if (!verification.accepted && result.status === "completed") {
          result.status = "blocked";
          result.blockers = [...result.blockers, verification.reason];
        }
        statuses.set(executionId, result.status);
        return result;
      } catch (error) {
        statuses.set(executionId, "failed");
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: signal.aborted ? "cancelled" : "failed",
          evidence: [],
          blockers: [error instanceof Error ? error.message : String(error)],
        };
      } finally {
        controllers.delete(executionId);
      }
    },
    async cancel(executionId: string): Promise<void> {
      controllers.get(executionId)?.abort();
      if (statuses.has(executionId)) statuses.set(executionId, "cancelled");
    },
    async getStatus(executionId: string): Promise<ExecutionStatus> {
      return statuses.get(executionId) ?? "unknown";
    },
  };
}

export interface ProductionPlanActInput {
  markdown: string;
  runId: string;
  planVersion: number;
  stateDir: string;
  runner: SubtaskRunner;
  maxParallel?: number;
}

export function executeProductionPlanAct(
  input: ProductionPlanActInput,
): Promise<PlanActResult> {
  return executePlanAct({
    markdown: input.markdown,
    runId: input.runId,
    planVersion: input.planVersion,
    stateDir: input.stateDir,
    executor: productionAgentExecutor(input.runner),
    maxParallel: input.maxParallel,
  });
}
