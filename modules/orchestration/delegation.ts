import type {
  AgentExecutor,
  AgentResult,
  AgentTask,
  ExecutionContext,
} from "./types";

export interface DelegationPort {
  delegate(task: AgentTask, context: ExecutionContext): Promise<AgentResult>;
}

export function delegationFromExecutor(
  executor: AgentExecutor,
): DelegationPort {
  return {
    delegate: (task, context) => executor.execute(task, context),
  };
}
