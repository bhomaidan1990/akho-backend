import { ReservationManager } from "./admission";

export type DelegationTaskKind =
  | "summarization"
  | "formatting"
  | "transformation"
  | "structured-extraction"
  | "lightweight-analysis"
  | "code-edit"
  | "code-review"
  | "testing"
  | "verification"
  | "workspace"
  | "architecture"
  | "security"
  | "other";

export interface DelegationRequest {
  kind: DelegationTaskKind;
  prompt: string;
  requiresWorkspace?: boolean;
  requiresCodeEdit?: boolean;
  requiresVerification?: boolean;
  expectedFormat?: "text" | "json";
  requiredJsonKeys?: string[];
  maxTokens?: number;
  temperature?: number;
}

export interface Eligibility {
  eligible: boolean;
  reason: string;
}

const ELIGIBLE_KINDS = new Set<DelegationTaskKind>([
  "summarization",
  "formatting",
  "transformation",
  "structured-extraction",
  "lightweight-analysis",
]);

export function classifyDelegationEligibility(
  request: DelegationRequest,
): Eligibility {
  if (!request.prompt.trim()) {
    return { eligible: false, reason: "Empty prompt stays native." };
  }
  if (
    request.requiresWorkspace ||
    request.requiresCodeEdit ||
    request.requiresVerification
  ) {
    return {
      eligible: false,
      reason: "Workspace, code edit and verification work stays native.",
    };
  }
  if (!ELIGIBLE_KINDS.has(request.kind)) {
    return {
      eligible: false,
      reason: `Task kind ${request.kind} stays with native subagents.`,
    };
  }
  return {
    eligible: true,
    reason: `Bounded ${request.kind} task is eligible for local delegation.`,
  };
}

export type AkhoWorkerState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed-out"
  | "interrupted";

export function mapExternalTaskState(state: string): AkhoWorkerState {
  switch (state) {
    case "pending":
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "completed":
    case "complete":
    case "succeeded":
      return "completed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "timeout":
    case "timed-out":
    case "timed_out":
      return "timed-out";
    case "not-found":
    case "not_found":
    case "missing":
      return "interrupted";
    default:
      return "failed";
  }
}

export interface DelegatedResult {
  ok: boolean;
  text: string;
  reason: string;
  provenance: "local-swarm-mcp";
}

export function validateDelegatedResult(
  text: unknown,
  request: Pick<DelegationRequest, "expectedFormat" | "requiredJsonKeys">,
): DelegatedResult {
  const value = typeof text === "string" ? text.trim() : "";
  if (!value) {
    return {
      ok: false,
      text: "",
      reason: "Empty delegated output is a failed task.",
      provenance: "local-swarm-mcp",
    };
  }
  if (request.expectedFormat === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return {
        ok: false,
        text: value,
        reason: "Delegated output is not valid JSON.",
        provenance: "local-swarm-mcp",
      };
    }
    for (const key of request.requiredJsonKeys ?? []) {
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !(key in (parsed as Record<string, unknown>))
      ) {
        return {
          ok: false,
          text: value,
          reason: `Delegated JSON is missing required key ${key}.`,
          provenance: "local-swarm-mcp",
        };
      }
    }
  }
  return {
    ok: true,
    text: value,
    reason: "Delegated output passed validation.",
    provenance: "local-swarm-mcp",
  };
}

export type McpToolCaller = (
  tool: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface DelegationHooks {
  onExternalId?: (workerId: string, externalTaskId: string) => void;
  onState?: (workerId: string, state: AkhoWorkerState, detail: string) => void;
}

function textFromToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    for (const key of ["result", "output", "text", "content"]) {
      if (typeof record[key] === "string") return record[key] as string;
    }
    if (Array.isArray(record.content)) {
      return record.content
        .map((part) =>
          part && typeof part === "object" && "text" in part
            ? String((part as Record<string, unknown>).text ?? "")
            : "",
        )
        .join("");
    }
  }
  return "";
}

function fieldFromToolResult(result: unknown, field: string): string {
  if (result && typeof result === "object") {
    const value = (result as Record<string, unknown>)[field];
    if (typeof value === "string") return value;
  }
  const text = textFromToolResult(result);
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed[field] === "string") return parsed[field] as string;
  } catch {
    return "";
  }
  return "";
}

export class LocalDelegationAdapter {
  private readonly submitted = new Map<string, string>();

  constructor(
    private readonly callTool: McpToolCaller,
    private readonly hooks: DelegationHooks = {},
  ) {}

  async submit(
    workerId: string,
    request: DelegationRequest,
  ): Promise<string> {
    const existing = this.submitted.get(workerId);
    if (existing) return existing;
    const eligibility = classifyDelegationEligibility(request);
    if (!eligibility.eligible) {
      throw new Error(eligibility.reason);
    }
    this.hooks.onState?.(workerId, "pending", eligibility.reason);
    const result = await this.callTool("spawn_task", {
      prompt: request.prompt,
      backend: "llamarack-local",
      max_tokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0.2,
    });
    const externalTaskId =
      fieldFromToolResult(result, "task_id") ||
      fieldFromToolResult(result, "id") ||
      textFromToolResult(result).trim();
    if (!externalTaskId) {
      this.hooks.onState?.(
        workerId,
        "interrupted",
        "Submission returned no external task id, manual review required.",
      );
      throw new Error("Delegated submission returned no external task id.");
    }
    this.submitted.set(workerId, externalTaskId);
    this.hooks.onExternalId?.(workerId, externalTaskId);
    this.hooks.onState?.(workerId, "running", "Delegated task submitted.");
    return externalTaskId;
  }

  async status(workerId: string): Promise<AkhoWorkerState> {
    const externalTaskId = this.submitted.get(workerId);
    if (!externalTaskId) return "interrupted";
    try {
      const result = await this.callTool("task_status", {
        task_id: externalTaskId,
      });
      const state = mapExternalTaskState(
        fieldFromToolResult(result, "state") ||
          fieldFromToolResult(result, "status"),
      );
      this.hooks.onState?.(workerId, state, "External task status read.");
      return state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const state = /not found|unknown task|missing/i.test(message)
        ? "interrupted"
        : "failed";
      this.hooks.onState?.(workerId, state, message);
      return state;
    }
  }

  async wait(
    workerId: string,
    request: DelegationRequest,
    timeoutMs = 120_000,
  ): Promise<DelegatedResult> {
    const externalTaskId = this.submitted.get(workerId);
    if (!externalTaskId) {
      return {
        ok: false,
        text: "",
        reason: "No external task id recorded for this worker.",
        provenance: "local-swarm-mcp",
      };
    }
    let result: unknown;
    try {
      result = await this.callTool("wait_task", {
        task_id: externalTaskId,
        timeout_ms: timeoutMs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const state = /not found|unknown task|missing/i.test(message)
        ? "interrupted"
        : /timeout/i.test(message)
          ? "timed-out"
          : "failed";
      this.hooks.onState?.(workerId, state, message);
      return {
        ok: false,
        text: "",
        reason: message,
        provenance: "local-swarm-mcp",
      };
    }
    const state = mapExternalTaskState(
      fieldFromToolResult(result, "state") ||
        fieldFromToolResult(result, "status") ||
        "completed",
    );
    if (state !== "completed") {
      this.hooks.onState?.(workerId, state, "Delegated task did not complete.");
      return {
        ok: false,
        text: "",
        reason: `Delegated task ended as ${state}.`,
        provenance: "local-swarm-mcp",
      };
    }
    const validated = validateDelegatedResult(
      fieldFromToolResult(result, "result") || textFromToolResult(result),
      request,
    );
    this.hooks.onState?.(
      workerId,
      validated.ok ? "completed" : "failed",
      validated.reason,
    );
    return validated;
  }

  async cancel(workerId: string): Promise<boolean> {
    this.hooks.onState?.(workerId, "cancelled", "Akho cancelled the worker.");
    const externalTaskId = this.submitted.get(workerId);
    if (!externalTaskId) return false;
    try {
      await this.callTool("cancel_task", { task_id: externalTaskId });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.hooks.onState?.(
        workerId,
        "cancelled",
        `External cancellation failed: ${message}`,
      );
      return false;
    }
  }
}

export type DelegationPriority = "interactive" | "background";

export interface DelegationAdmission {
  admitted: boolean;
  reason: string;
  release: () => boolean;
}

export class LocalDelegationGate {
  private interactiveActive = 0;

  constructor(
    private readonly reservations = new ReservationManager(),
    private readonly maxConcurrent = 1,
  ) {}

  tryAdmit(priority: DelegationPriority): DelegationAdmission {
    if (priority === "background" && this.interactiveActive > 0) {
      return {
        admitted: false,
        reason: "Background delegation waits for interactive work.",
        release: () => false,
      };
    }
    const result = this.reservations.tryAcquire("local-delegation", [
      {
        poolKey: "local-delegation:llamarack",
        capacity: Math.max(1, this.maxConcurrent),
      },
    ]);
    if (!result.ok) {
      return {
        admitted: false,
        reason: result.waitReason,
        release: () => false,
      };
    }
    if (priority === "interactive") this.interactiveActive += 1;
    let released = false;
    return {
      admitted: true,
      reason: "Admitted by Akho delegation gate.",
      release: () => {
        if (released) return false;
        released = true;
        if (priority === "interactive") {
          this.interactiveActive = Math.max(0, this.interactiveActive - 1);
        }
        return result.reservation.release();
      },
    };
  }
}

export interface RecoveryDecision {
  state: AkhoWorkerState;
  retryAllowed: boolean;
  reason: string;
}

export function classifyDelegationRecovery(input: {
  externalState?: string;
  errorMessage?: string;
  idempotent: boolean;
  submissionUncertain?: boolean;
}): RecoveryDecision {
  if (input.submissionUncertain) {
    return {
      state: "interrupted",
      retryAllowed: false,
      reason:
        "Partial submission is uncertain, manual review, no automatic duplicate.",
    };
  }
  const message = input.errorMessage ?? "";
  if (/not found|unknown task|missing/i.test(message)) {
    return {
      state: "interrupted",
      retryAllowed: input.idempotent,
      reason: input.idempotent
        ? "External task lost after restart, safe idempotent retry allowed."
        : "External task lost after restart, history preserved, no retry.",
    };
  }
  if (/timeout/i.test(message)) {
    return {
      state: "timed-out",
      retryAllowed: input.idempotent,
      reason: "Delegated task timed out, late result is discarded.",
    };
  }
  const state = mapExternalTaskState(input.externalState ?? "failed");
  return {
    state,
    retryAllowed: state === "failed" && input.idempotent,
    reason: `External state mapped to ${state}.`,
  };
}

export interface DelegationObservation {
  workerId: string;
  externalTaskId?: string;
  instanceSlug?: string;
  state: AkhoWorkerState;
  queueMs?: number;
  executionMs?: number;
  detail: string;
}

export function delegationObservation(
  input: DelegationObservation,
): DelegationObservation {
  return {
    ...input,
    detail: input.detail.slice(0, 500),
  };
}
