import type {
  AgentExecutor,
  AgentResult,
  AgentTask,
  ExecutionContext,
} from "./types";
import { verifyAgentResult } from "./verification";

export interface DelegationPort {
  delegate(task: AgentTask, context: ExecutionContext): Promise<AgentResult>;
}

export function delegationFromExecutor(
  executor: AgentExecutor,
): DelegationPort {
  return {
    delegate: async (task, context) => {
      const result = await executor.execute(task, context);
      const verification = verifyAgentResult(result, {
        taskId: task.id,
        attemptId: context.attemptId,
      });
      if (!verification.accepted)
        return {
          ...result,
          status: "blocked" as const,
          blockers: [...result.blockers, verification.reason],
        };
      return result;
    },
  };
}
