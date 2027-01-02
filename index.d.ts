import type {
  IDE,
  ILLM,
  FetchFunction,
  Tool,
  ToolCall,
  ContextItem,
  ContinueConfig,
  InternalToolCallOptions,
  WebActivityMetrics,
} from "./internal/index";
import type { CodebaseIndexer } from "./indexing/CodebaseIndexer";

export * from "./internal/index";

export interface ToolExtras {
  ide: IDE;
  llm: ILLM;
  fetch: FetchFunction;
  tool: Tool;
  toolCallId?: string;
  internalOptions?: InternalToolCallOptions;
  modelKey?: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
  autonomousOptedIn?: boolean;
  /**
   * Approval covered one declared session re-init plus one retry
   * (issue 440). Absent means guidance-only recovery.
   */
  mcpSessionRecoveryApproved?: boolean;
  /** One-time binding; boolean alone never authorizes recovery. */
  mcpSessionRecoveryApprovalBinding?: string;
  onPartialOutput?: (params: {
    toolCallId: string;
    contextItems: ContextItem[];
  }) => void;
  onWebActivity?: (params: {
    toolCallId: string;
    webActivity: WebActivityMetrics;
  }) => void;
  onToolExecutionEvent?: (event: {
    toolName: string;
    stage: "start" | "result" | "error";
    detail?: string;
  }) => void;
  recordWebBytes?: (bytes: {
    bytesIn?: number;
    bytesOut?: number;
  }) => void;
  config: ContinueConfig;
  codeBaseIndexer?: CodebaseIndexer;
}
