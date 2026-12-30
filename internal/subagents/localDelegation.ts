import { ReservationManager } from "./admission";

export type DelegationTaskKind =
  | "summarization"
  | "formatting"
  | "transformation"
  | "structured-extraction"
  | "lightweight-analysis"
  | "classification"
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
  backend?: string;
  risk?: "low" | "normal" | "high";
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
  "classification",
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
  if (request.risk && request.risk !== "low") {
    return {
      eligible: false,
      reason: "Only low-risk bounded work is eligible for local delegation.",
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
  externalTaskId?: string;
  state?: AkhoWorkerState;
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
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly cancelled = new Set<string>();
  private readonly externalCancelled = new Set<string>();

  constructor(
    private readonly callTool: McpToolCaller,
    private readonly hooks: DelegationHooks = {},
  ) {}

  externalTaskId(workerId: string): string | undefined {
    return this.submitted.get(workerId);
  }

  registerExternal(workerId: string, externalTaskId: string): void {
    if (externalTaskId) this.submitted.set(workerId, externalTaskId);
  }

  submit(workerId: string, request: DelegationRequest): Promise<string> {
    const existing = this.submitted.get(workerId);
    if (existing) return Promise.resolve(existing);
    const pending = this.inflight.get(workerId);
    if (pending) return pending;
    if (this.cancelled.has(workerId)) {
      return Promise.reject(new Error("Delegated worker was cancelled."));
    }
    const eligibility = classifyDelegationEligibility(request);
    if (!eligibility.eligible) {
      return Promise.reject(new Error(eligibility.reason));
    }
    const promise = this.submitOnce(workerId, request, eligibility.reason);
    this.inflight.set(workerId, promise);
    return promise.finally(() => {
      if (this.inflight.get(workerId) === promise) {
        this.inflight.delete(workerId);
      }
    });
  }

  private async submitOnce(
    workerId: string,
    request: DelegationRequest,
    eligibilityReason: string,
  ): Promise<string> {
    this.hooks.onState?.(workerId, "pending", eligibilityReason);
    const result = await this.callTool("spawn_task", {
      prompt: request.prompt,
      ...(request.backend ? { backend: request.backend } : {}),
      max_tokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0.2,
    });
    const plainTaskId = textFromToolResult(result).trim();
    const externalTaskId =
      fieldFromToolResult(result, "task_id") ||
      fieldFromToolResult(result, "id") ||
      (/^[A-Za-z0-9_-]{1,200}$/.test(plainTaskId) ? plainTaskId : "");
    if (!externalTaskId) {
      this.hooks.onState?.(
        workerId,
        "interrupted",
        "Submission returned no external task id, manual review required.",
      );
      throw new Error("Delegated submission returned no external task id.");
    }
    this.submitted.set(workerId, externalTaskId);
    try {
      this.hooks.onExternalId?.(workerId, externalTaskId);
    } catch (error) {
      await this.cancelExternal(externalTaskId);
      this.hooks.onState?.(
        workerId,
        "interrupted",
        "External task id could not be persisted, task cancelled.",
      );
      throw error;
    }
    if (this.cancelled.has(workerId)) {
      await this.cancelExternal(externalTaskId);
      throw new Error("Delegated worker was cancelled during submission.");
    }
    this.hooks.onState?.(workerId, "running", "Delegated task submitted.");
    return externalTaskId;
  }

  private async cancelExternal(externalTaskId: string): Promise<boolean> {
    if (this.externalCancelled.has(externalTaskId)) return true;
    this.externalCancelled.add(externalTaskId);
    try {
      await this.callTool("cancel_task", { task_id: externalTaskId });
      return true;
    } catch {
      return false;
    }
  }

  async status(workerId: string): Promise<AkhoWorkerState> {
    if (this.cancelled.has(workerId)) return "cancelled";
    const externalTaskId = this.submitted.get(workerId);
    if (!externalTaskId) return "interrupted";
    try {
      const result = await this.callTool("task_status", {
        task_id: externalTaskId,
      });
      const rawState =
        fieldFromToolResult(result, "state") ||
        fieldFromToolResult(result, "status");
      if (!rawState) {
        this.hooks.onState?.(
          workerId,
          "interrupted",
          "External task state missing, failing closed.",
        );
        return "interrupted";
      }
      const state = mapExternalTaskState(rawState);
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
    if (this.cancelled.has(workerId)) {
      return {
        ok: false,
        text: "",
        reason: "Delegated worker was cancelled.",
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: "cancelled",
      };
    }
    if (!externalTaskId) {
      return {
        ok: false,
        text: "",
        reason: "No external task id recorded for this worker.",
        provenance: "local-swarm-mcp",
        state: "interrupted",
      };
    }
    let result: unknown;
    try {
      result = await this.callTool("wait_task", {
        task_id: externalTaskId,
        timeout_seconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const state = /not found|unknown task|missing/i.test(message)
        ? "interrupted"
        : /timeout|timed out/i.test(message)
          ? "timed-out"
          : "failed";
      if (state === "timed-out") await this.cancelExternal(externalTaskId);
      this.hooks.onState?.(workerId, state, message);
      return {
        ok: false,
        text: "",
        reason: message,
        provenance: "local-swarm-mcp",
        externalTaskId,
        state,
      };
    }
    if (this.cancelled.has(workerId)) {
      return {
        ok: false,
        text: "",
        reason: "Delegated worker was cancelled.",
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: "cancelled",
      };
    }
    const rawState =
      fieldFromToolResult(result, "state") ||
      fieldFromToolResult(result, "status");
    if (!rawState) {
      await this.cancelExternal(externalTaskId);
      this.hooks.onState?.(
        workerId,
        "interrupted",
        "External task state missing, failing closed.",
      );
      return {
        ok: false,
        text: "",
        reason: "External task state missing, failing closed.",
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: "interrupted",
      };
    }
    const state = mapExternalTaskState(rawState);
    if (state !== "completed") {
      const effectiveState =
        state === "pending" || state === "running" ? "timed-out" : state;
      if (effectiveState === "timed-out") {
        await this.cancelExternal(externalTaskId);
      }
      this.hooks.onState?.(
        workerId,
        effectiveState,
        "Delegated task did not complete.",
      );
      return {
        ok: false,
        text: "",
        reason: `Delegated task ended as ${effectiveState}.`,
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: effectiveState,
      };
    }
    const validated = validateDelegatedResult(
      fieldFromToolResult(result, "result") || textFromToolResult(result),
      request,
    );
    const accepted = {
      ...validated,
      externalTaskId,
      state: validated.ok ? ("completed" as const) : ("failed" as const),
    };
    this.hooks.onState?.(workerId, accepted.state, validated.reason);
    return accepted;
  }

  async execute(
    workerId: string,
    request: DelegationRequest,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<DelegatedResult> {
    const onAbort = () => {
      void this.cancel(workerId);
    };
    if (options.signal?.aborted) {
      await this.cancel(workerId);
      return {
        ok: false,
        text: "",
        reason: "Delegated worker was cancelled.",
        provenance: "local-swarm-mcp",
        state: "cancelled",
      };
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.submit(workerId, request);
      return await this.wait(workerId, request, options.timeoutMs);
    } catch (error) {
      const cancelled = this.cancelled.has(workerId);
      return {
        ok: false,
        text: "",
        reason: error instanceof Error ? error.message : String(error),
        provenance: "local-swarm-mcp",
        externalTaskId: this.submitted.get(workerId),
        state: cancelled ? "cancelled" : "failed",
      };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(workerId: string): Promise<boolean> {
    this.cancelled.add(workerId);
    this.hooks.onState?.(workerId, "cancelled", "Akho cancelled the worker.");
    let externalTaskId = this.submitted.get(workerId);
    if (!externalTaskId && this.inflight.has(workerId)) {
      try {
        externalTaskId = await this.inflight.get(workerId);
      } catch {
        externalTaskId = this.submitted.get(workerId);
      }
    }
    if (!externalTaskId) return false;
    const cancelled = await this.cancelExternal(externalTaskId);
    if (!cancelled) {
      this.hooks.onState?.(
        workerId,
        "cancelled",
        "External cancellation failed, Akho state remains cancelled.",
      );
    }
    return cancelled;
  }
}

export type DelegationPriority = "interactive" | "background";

export interface DelegationAdmission {
  admitted: boolean;
  reason: string;
  release: () => boolean;
}

export class LocalDelegationGate {
  private activePriority: DelegationPriority | undefined;
  private queue: Array<{
    priority: DelegationPriority;
    resolve: (release: () => boolean) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private sequence = 0;

  constructor(
    private readonly reservations = new ReservationManager(),
    private readonly maxConcurrent = 1,
  ) {}

  snapshot(): {
    active: number;
    activePriority?: DelegationPriority;
    queuedInteractive: number;
    queuedBackground: number;
  } {
    return {
      active: this.activePriority ? 1 : 0,
      activePriority: this.activePriority,
      queuedInteractive: this.queue.filter(
        (entry) => entry.priority === "interactive",
      ).length,
      queuedBackground: this.queue.filter(
        (entry) => entry.priority === "background",
      ).length,
    };
  }

  private grant(priority: DelegationPriority): (() => boolean) | undefined {
    if (this.activePriority) return undefined;
    if (
      priority === "background" &&
      this.queue.some((entry) => entry.priority === "interactive")
    ) {
      return undefined;
    }
    const result = this.reservations.tryAcquire(
      `local-delegation-${++this.sequence}`,
      [
        {
          poolKey: "local-delegation:local-swarm-mcp",
          capacity: Math.max(1, this.maxConcurrent),
        },
      ],
    );
    if (!result.ok) return undefined;
    this.activePriority = priority;
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      this.activePriority = undefined;
      const releasedReservation = result.reservation.release();
      this.pump();
      return releasedReservation;
    };
  }

  private pump(): void {
    if (this.activePriority || this.queue.length === 0) return;
    const index = this.queue.findIndex(
      (entry) => entry.priority === "interactive",
    );
    const [entry] = this.queue.splice(index >= 0 ? index : 0, 1);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    if (entry.signal?.aborted) {
      entry.reject(new Error("Local inference admission cancelled."));
      this.pump();
      return;
    }
    const release = this.grant(entry.priority);
    if (!release) {
      this.queue.unshift(entry);
      return;
    }
    entry.resolve(release);
  }

  acquire(
    priority: DelegationPriority,
    signal?: AbortSignal,
  ): Promise<() => boolean> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Local inference admission cancelled."));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        priority,
        resolve,
        reject,
        signal,
        onAbort: undefined as (() => void) | undefined,
      };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(new Error("Local inference admission cancelled."));
          this.pump();
        }
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.queue.push(entry);
      this.pump();
    });
  }

  tryAdmit(priority: DelegationPriority): DelegationAdmission {
    if (
      priority === "background" &&
      (this.activePriority === "interactive" ||
        this.queue.some((entry) => entry.priority === "interactive"))
    ) {
      return {
        admitted: false,
        reason: "Background delegation waits for interactive work.",
        release: () => false,
      };
    }
    const release = this.grant(priority);
    if (!release) {
      return {
        admitted: false,
        reason: "Local delegation capacity is in use, queued not started.",
        release: () => false,
      };
    }
    return {
      admitted: true,
      reason: "Admitted by Akho delegation gate.",
      release,
    };
  }
}

export const localInferenceScheduler = new LocalDelegationGate();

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
  if (!input.externalState) {
    return {
      state: "interrupted",
      retryAllowed: false,
      reason: "External task state missing, failing closed, no duplicate.",
    };
  }
  if (
    ["interrupted", "not-found", "not_found", "missing"].includes(
      input.externalState,
    )
  ) {
    return {
      state: "interrupted",
      retryAllowed: input.idempotent,
      reason: input.idempotent
        ? "External task lost after restart, safe idempotent retry allowed."
        : "External task lost after restart, history preserved, no retry.",
    };
  }
  const state = mapExternalTaskState(input.externalState);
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
