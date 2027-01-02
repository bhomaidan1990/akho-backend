export interface AgentTask {
  id: string;
  title: string;
  prompt: string;
  dependencies: string[];
  acceptanceCriteria: string[];
  requiredCapabilities: string[];
  writeCapabilities?: string[];
  kind?: "read" | "write";
  status?: "pending" | "completed";
  requiresVision?: boolean;
  contextBudgetTokens?: number;
}

export interface ExecutionContext {
  runId: string;
  planVersion: number;
  attemptId: string;
  attempt: number;
  workspaceId?: string;
  signal?: AbortSignal;
}

export type ExecutionStatus =
  | "pending"
  | "running"
  | "verifying"
  | "completed"
  | "blocked"
  | "failed"
  | "unknown"
  | "cancelled";

export interface AgentResult {
  taskId: string;
  attemptId: string;
  status: ExecutionStatus;
  evidence: string[];
  blockers: string[];
  summary?: string;
}

export interface AgentExecutor {
  execute(task: AgentTask, context: ExecutionContext): Promise<AgentResult>;
  cancel(executionId: string): Promise<void>;
  getStatus(executionId: string): Promise<ExecutionStatus>;
}
