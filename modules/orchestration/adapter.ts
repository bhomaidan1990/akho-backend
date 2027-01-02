import {
  READ_CAPABILITIES,
  WRITE_CAPABILITIES,
  type DecompositionSubtask,
  type ReadCapability,
  type WriteCapability,
} from "../../internal/subagents/decompositionPlan";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import { assertValidTaskGraph } from "./graph";
import type {
  AgentExecutor,
  AgentResult,
  AgentTask,
  ExecutionContext,
  ExecutionStatus,
} from "./types";
import { verifyAgentResult } from "./verification";

function toSubtask(task: AgentTask): DecompositionSubtask {
  const readCapabilities: ReadCapability[] = [];
  const writeCapabilities: WriteCapability[] = [];
  let requiresVision = task.requiresVision === true;
  for (const capability of [
    ...task.requiredCapabilities,
    ...(task.writeCapabilities ?? []),
  ]) {
    if ((READ_CAPABILITIES as readonly string[]).includes(capability)) {
      readCapabilities.push(capability as ReadCapability);
    } else if ((WRITE_CAPABILITIES as readonly string[]).includes(capability)) {
      writeCapabilities.push(capability as WriteCapability);
    } else if (capability === "vision") {
      requiresVision = true;
    } else {
      throw new Error(`unsupported capability: ${capability}`);
    }
  }
  const kind = task.kind ?? (writeCapabilities.length > 0 ? "write" : "read");
  if (kind === "read" && writeCapabilities.length > 0) {
    throw new Error(
      `read task ${task.id} must not declare write capabilities: ${writeCapabilities.join(", ")}`,
    );
  }
  if (kind === "write" && writeCapabilities.length === 0) {
    throw new Error(`write task ${task.id} must declare write capabilities`);
  }
  return {
    id: task.id,
    objective: task.prompt || task.title,
    acceptanceCriteria: task.acceptanceCriteria.length
      ? task.acceptanceCriteria
      : [`Complete: ${task.title}`],
    dependencies: task.dependencies,
    requiredReadCapabilities: [...new Set(readCapabilities)],
    requiresVision,
    kind,
    writeCapabilities: [...new Set(writeCapabilities)],
    risk: "normal",
    budget: {
      contextTokens: task.contextBudgetTokens ?? 32768,
      toolCalls: 20,
      timeSeconds: 600,
    },
    status: "pending",
    mode: kind === "write" ? "write" : "read-only",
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
      let subtask: DecompositionSubtask;
      try {
        subtask = toSubtask(task);
      } catch (error) {
        statuses.set(executionId, "blocked");
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "blocked" as const,
          evidence: [],
          blockers: [error instanceof Error ? error.message : String(error)],
        };
      }
      if (signal.aborted) {
        statuses.set(executionId, "cancelled");
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "cancelled" as const,
          evidence: [],
          blockers: ["cancelled before dispatch"],
        };
      }
      statuses.set(executionId, "running");
      try {
        const outcome = await runner({
          subtask,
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
        if (signal.aborted || statuses.get(executionId) === "cancelled") {
          result.status = "cancelled";
          result.blockers = [...result.blockers, "cancelled"];
          statuses.set(executionId, "cancelled");
          return result;
        }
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
        const status =
          signal.aborted || statuses.get(executionId) === "cancelled"
            ? "cancelled"
            : "failed";
        statuses.set(executionId, status);
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status,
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
