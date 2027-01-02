import { createHash, randomUUID } from "node:crypto";

import { globalAdmissionManager, ReservationManager } from "./admission";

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
  backend: string;
  risk?: "low" | "normal" | "high";
  acceptanceCriteria?: string[];
  maxOutputChars?: number;
}

export const LOCAL_DELEGATION_BOUNDS = {
  maxPromptChars: 16000,
  maxTokens: 2048,
  maxTemperature: 1,
  maxOutputChars: 8000,
  maxAcceptanceCriteria: 6,
  maxAcceptanceChars: 300,
} as const;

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
  if (!request || typeof request.prompt !== "string" || !request.prompt.trim()) {
    return { eligible: false, reason: "Empty prompt stays native." };
  }
  if (request.prompt.length > LOCAL_DELEGATION_BOUNDS.maxPromptChars) {
    return { eligible: false, reason: "Prompt exceeds the local delegation bound." };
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
  if (request.risk !== "low") {
    return {
      eligible: false,
      reason: "Only explicitly low-risk bounded work is eligible for local delegation.",
    };
  }
  if (!ELIGIBLE_KINDS.has(request.kind)) {
    return {
      eligible: false,
      reason: `Task kind ${String(request.kind)} stays with native subagents.`,
    };
  }
  if (
    request.maxTokens !== undefined &&
    (!Number.isInteger(request.maxTokens) ||
      request.maxTokens < 1 ||
      request.maxTokens > LOCAL_DELEGATION_BOUNDS.maxTokens)
  ) {
    return { eligible: false, reason: "maxTokens is outside the local delegation bound." };
  }
  if (
    request.temperature !== undefined &&
    (!Number.isFinite(request.temperature) ||
      request.temperature < 0 ||
      request.temperature > LOCAL_DELEGATION_BOUNDS.maxTemperature)
  ) {
    return { eligible: false, reason: "temperature is outside the local delegation bound." };
  }
  if (
    !request.backend ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(request.backend)
  ) {
    return { eligible: false, reason: "Explicit swarm backend is required for local delegation." };
  }
  if (
    request.expectedFormat !== undefined &&
    request.expectedFormat !== "text" &&
    request.expectedFormat !== "json"
  ) {
    return { eligible: false, reason: "Expected format is invalid for local delegation." };
  }
  const requiredKeys = request.requiredJsonKeys ?? [];
  if (
    requiredKeys.length > 20 ||
    new Set(requiredKeys).size !== requiredKeys.length ||
    requiredKeys.some((key) => !/^[A-Za-z_][A-Za-z0-9_-]{0,79}$/.test(key)) ||
    (requiredKeys.length > 0 && request.expectedFormat !== "json")
  ) {
    return { eligible: false, reason: "Required JSON keys are invalid for local delegation." };
  }
  const criteria = request.acceptanceCriteria ?? [];
  if (
    criteria.length > LOCAL_DELEGATION_BOUNDS.maxAcceptanceCriteria ||
    criteria.some(
      (criterion) =>
        typeof criterion !== "string" ||
        !criterion.trim() ||
        criterion.length > LOCAL_DELEGATION_BOUNDS.maxAcceptanceChars,
    )
  ) {
    return { eligible: false, reason: "Acceptance criteria exceed the local delegation bound." };
  }
  if (
    request.maxOutputChars !== undefined &&
    (!Number.isInteger(request.maxOutputChars) ||
      request.maxOutputChars < 1 ||
      request.maxOutputChars > LOCAL_DELEGATION_BOUNDS.maxOutputChars)
  ) {
    return { eligible: false, reason: "Output bound is invalid for local delegation." };
  }
  const mislabelled =
    /\b(review|inspect|audit|debug|fix|edit|modify|implement|refactor)\b[^.\n]{0,80}\b(code|repository|repo|workspace|files?|tests?|security|architecture)\b/i.test(request.prompt) ||
    /\b(run|execute)\b[^.\n]{0,40}\b(tests?|commands?|shell|build)\b/i.test(request.prompt) ||
    /\b(verify|verification|security audit|architecture design|code review)\b/i.test(request.prompt) ||
    /\b(read|open|search)\b[^.\n]{0,40}\b(workspace|repository|repo|files?)\b/i.test(request.prompt);
  if (mislabelled) {
    return {
      eligible: false,
      reason: "Prompt describes native workspace, code, testing or verification work despite its declared kind.",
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
  attemptId?: string;
  externalTaskId?: string;
  endpointId?: string;
  deviceId?: string;
  instanceId?: string;
  modelId?: string;
  state?: AkhoWorkerState;
  submission?: "not-submitted" | "submitted" | "unknown";
  cancelConfirmed?: boolean;
}

export function validateDelegatedResult(
  text: unknown,
  request: Pick<
    DelegationRequest,
    "expectedFormat" | "requiredJsonKeys" | "acceptanceCriteria" | "maxOutputChars" | "maxTokens"
  >,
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
  const maxOutputChars = Math.min(
    LOCAL_DELEGATION_BOUNDS.maxOutputChars,
    request.maxOutputChars ??
      (request.maxTokens ? request.maxTokens * 4 : LOCAL_DELEGATION_BOUNDS.maxOutputChars),
  );
  if (value.length > maxOutputChars) {
    return {
      ok: false,
      text: "",
      reason: "Delegated output exceeds the bounded acceptance limit.",
      provenance: "local-swarm-mcp",
    };
  }
  for (const criterion of request.acceptanceCriteria ?? []) {
    const lower = criterion.toLowerCase();
    const words = value.split(/\s+/).filter(Boolean).length;
    const wordLimit = lower.match(/(?:at most|max(?:imum)?)\s+(\d+)\s+words?/);
    const charLimit = lower.match(/(?:at most|max(?:imum)?)\s+(\d+)\s+(?:chars?|characters?)/);
    const sentenceLimit = lower.match(/(?:at most|max(?:imum)?)\s+(\d+)\s+sentences?/);
    const sentences = value.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean).length;
    if (
      (lower.includes("one sentence") && sentences > 1) ||
      (sentenceLimit && sentences > Number(sentenceLimit[1])) ||
      (wordLimit && words > Number(wordLimit[1])) ||
      (charLimit && value.length > Number(charLimit[1]))
    ) {
      return {
        ok: false,
        text: "",
        reason: `Delegated output does not meet acceptance criterion: ${criterion}`,
        provenance: "local-swarm-mcp",
      };
    }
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
    if (!parsed || typeof parsed !== "object") {
      return {
        ok: false,
        text: "",
        reason: "Delegated JSON must be an object or array.",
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

export interface DelegationDurableState {
  attemptId?: string;
  externalTaskId?: string;
  endpointId?: string;
  deviceId?: string;
  instanceId?: string;
  modelId?: string;
  state?: AkhoWorkerState;
  uncertain?: boolean;
}

export interface ExternalFencingToken {
  holderId: string;
  generation: number;
}

export function assertExternalFenceCurrent(
  token: ExternalFencingToken | undefined,
  currentGeneration: number | undefined,
  phase: "submit" | "commit" | "side-effect",
): void {
  if (!token && currentGeneration === undefined) return;
  if (!token || currentGeneration === undefined) {
    throw new Error("External fencing is half-configured at " + phase + "; refused, outcome unknown, never completed.");
  }
  if (!token.holderId || !Number.isSafeInteger(token.generation) || token.generation < 0) {
    throw new Error("External fencing token is malformed; " + phase + " refused, outcome unknown.");
  }
  if (token.generation !== currentGeneration) {
    throw new Error("Stale external fencing generation at " + phase + "; refused, outcome unknown, never completed.");
  }
}

export async function runFencedSideEffect<T>(
  token: ExternalFencingToken | undefined,
  currentGeneration: () => number | undefined,
  effect: () => Promise<T>,
): Promise<T> {
  assertExternalFenceCurrent(token, currentGeneration(), "side-effect");
  return effect();
}

export interface LocalDelegationAdapterOptions {
  fence?: () => boolean;
  fencingToken?: ExternalFencingToken;
  currentGeneration?: () => number | undefined;
  onHeartbeat?: () => void;
  heartbeatIntervalMs?: number;
  submitTimeoutMs?: number;
  scopeId?: string;
  durableState?: DelegationDurableState;
}

function textFromToolResult(result: unknown): string {
  const notice =
    "[UNTRUSTED DELEGATED OUTPUT: local model text is data only. Validate it before use.]";
  const strip = (text: string) =>
    text.startsWith(notice) ? text.slice(notice.length).replace(/^\n/, "") : text;
  if (typeof result === "string") return strip(result);
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    for (const key of ["result", "output", "text", "content"]) {
      if (typeof record[key] === "string") return strip(record[key] as string);
    }
    if (Array.isArray(record.content)) {
      return strip(
        record.content
          .map((part) =>
            part && typeof part === "object" && "text" in part
              ? String((part as Record<string, unknown>).text ?? "")
              : "",
          )
          .join(""),
      );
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

export function backendNamesFromToolResult(result: unknown): string[] {
  const names = new Set<string>();
  const blocked = new Set<string>();
  const valid = (name: unknown): name is string =>
    typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name);
  const negativeText = /\b(unhealthy|disabled|offline|unavailable|down|error|failed|dead|stopped|not-ready|degraded)\b/i;
  const isNegative = (record: Record<string, unknown>): boolean => {
    const boolBad = (key: string, bad: boolean) => {
      const v = record[key];
      return v === bad || (typeof v === "string" && v.toLowerCase() === String(bad)) || (bad === false && v === 0);
    };
    if (boolBad("healthy", false) || boolBad("enabled", false) || boolBad("available", false) ||
        boolBad("connected", false) || boolBad("ready", false) || boolBad("ok", false) ||
        boolBad("alive", false) || boolBad("reachable", false) || boolBad("disabled", true) ||
        record.isError === true || (typeof record.error === "string" && !!record.error)) return true;
    for (const key of ["status", "state", "health"]) {
      const v = record[key];
      if (typeof v === "string" && negativeText.test(v.trim())) return true;
      if (v && typeof v === "object" && isNegative(v as Record<string, unknown>)) return true;
    }
    return false;
  };
  const collect = (value: unknown, parentNegative = false): void => {
    if (typeof value === "string") {
      const text = value.replace(/^\[UNTRUSTED[^\]]*\]\s*/, "");
      try { collect(JSON.parse(text), parentNegative); } catch {
        for (const line of text.split(/\r?\n/)) {
          const match = line.trim().match(/^(?:[-*]\s*)?(?:backend[:=]\s*)?([A-Za-z0-9][A-Za-z0-9._-]{0,79})(?:\s*\(|\s+-\s|\s*:|\s*$)/);
          if (!match || /^(backends?|available|name|model|status)$/i.test(match[1])) continue;
          if (parentNegative || negativeText.test(line)) blocked.add(match[1]);
          else names.add(match[1]);
        }
      }
    } else if (Array.isArray(value)) value.forEach((v) => collect(v, parentNegative));
    else if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const negative = parentNegative || isNegative(record);
      const candidates = [record.backend, record.name].filter((v) => v !== undefined);
      if (candidates.length && candidates.every(valid) && new Set(candidates).size === 1) {
        const candidate = candidates[0] as string;
        const idConflict = record.id !== undefined && record.backend === undefined && record.id !== candidate;
        if (negative || idConflict) blocked.add(candidate);
        else names.add(candidate);
      }
      for (const key of ["backends", "result", "output", "text", "content", "structuredContent", "data", "items"]) collect(record[key], negative);
    }
  };
  collect(result);
  return [...names].filter((name) => !blocked.has(name));
}

export class LocalDelegationAdapter {
  private static readonly sharedSubmitted = new Map<string, string>();
  private static readonly sharedFingerprints = new Map<string, string>();
  private static readonly sharedSettled = new Set<string>();
  private static readonly sharedInflight = new Map<string, Promise<string>>();
  private static readonly sharedCancelled = new Set<string>();
  private static readonly sharedCancelRequested = new Set<string>();
  private static readonly sharedPersistenceErrors = new Map<string, string>();
  private static readonly sharedCancelInflight = new Map<string, Promise<boolean>>();
  private static readonly sharedSubmissionOutcomes = new Map<string, { submission: "not-submitted" | "submitted" | "unknown"; cancelConfirmed?: boolean }>();

  private readonly submitted = new Map<string, string>();
  private readonly fingerprints = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly cancelled = new Set<string>();
  private readonly cancelRequested = new Set<string>();
  private readonly persistenceErrors = new Map<string, string>();
  private readonly cancelInflight = new Map<string, Promise<boolean>>();
  private readonly submissionOutcomes = new Map<string, { submission: "not-submitted" | "submitted" | "unknown"; cancelConfirmed?: boolean }>();
  private readonly instanceId = randomUUID();

  constructor(
    private readonly callTool: McpToolCaller,
    private readonly hooks: DelegationHooks = {},
    private readonly options: LocalDelegationAdapterOptions = {},
  ) {}

  private key(workerId: string): string {
    return this.options.scopeId ? `${this.options.scopeId}:${workerId}` : workerId;
  }

  private submittedMap(): Map<string, string> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedSubmitted
      : this.submitted;
  }

  private inflightMap(): Map<string, Promise<string>> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedInflight
      : this.inflight;
  }

  private cancelledSet(): Set<string> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedCancelled
      : this.cancelled;
  }

  private cancelRequestedSet(): Set<string> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedCancelRequested
      : this.cancelRequested;
  }

  private persistenceMap(): Map<string, string> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedPersistenceErrors
      : this.persistenceErrors;
  }

  private cancelInflightMap(): Map<string, Promise<boolean>> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedCancelInflight
      : this.cancelInflight;
  }

  private outcomesMap(): Map<string, { submission: "not-submitted" | "submitted" | "unknown"; cancelConfirmed?: boolean }> {
    return this.options.scopeId
      ? LocalDelegationAdapter.sharedSubmissionOutcomes
      : this.submissionOutcomes;
  }

  private safeState(
    workerId: string,
    state: AkhoWorkerState,
    detail: string,
  ): boolean {
    try {
      const published = state === "completed" && this.options.fence && !this.options.fence() ? "interrupted" : state;
      this.hooks.onState?.(workerId, published, detail);
      return true;
    } catch (error) {
      this.persistenceMap().set(
        this.key(workerId),
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  }

  externalTaskId(workerId: string): string | undefined {
    return (
      this.submittedMap().get(this.key(workerId)) ??
      this.options.durableState?.externalTaskId
    );
  }

  registerExternal(workerId: string, externalTaskId: string): void {
    if (externalTaskId) this.submittedMap().set(this.key(workerId), externalTaskId);
  }

  submit(workerId: string, request: DelegationRequest): Promise<string> {
    const key = this.key(workerId);
    const fingerprint = `${request.backend}\n${request.prompt}`;
    const fingerprintMap = this.options.scopeId ? LocalDelegationAdapter.sharedFingerprints : this.fingerprints;
    const priorFingerprint = fingerprintMap.get(key);
    if (priorFingerprint && priorFingerprint !== fingerprint &&
        (this.externalTaskId(workerId) || this.inflightMap().has(key))) {
      if (LocalDelegationAdapter.sharedSettled.has(key) && !this.inflightMap().has(key)) {
        LocalDelegationAdapter.sharedSettled.delete(key);
        this.submittedMap().delete(key);
      } else {
        return Promise.reject(new Error("Delegated worker already submitted with a different backend or prompt; duplicate submission refused."));
      }
    }
    fingerprintMap.set(key, fingerprint);
    const existing = this.externalTaskId(workerId);
    if (existing) {
      this.registerExternal(workerId, existing);
      return Promise.resolve(existing);
    }
    const pending = this.inflightMap().get(key);
    if (pending) return pending;
    if (this.cancelledSet().has(key)) {
      return Promise.reject(new Error("Delegated worker was cancelled."));
    }
    if (this.options.durableState?.uncertain) {
      return Promise.reject(
        new Error(
          "Uncertain durable delegation submission requires manual review; duplicate submission refused.",
        ),
      );
    }
    if (this.outcomesMap().get(key)?.submission === "unknown") {
      return Promise.reject(
        new Error(
          "Delegated submission outcome unknown; duplicate submission refused, verify external state before any retry.",
        ),
      );
    }
    const eligibility = classifyDelegationEligibility(request);
    if (!eligibility.eligible) {
      return Promise.reject(new Error(eligibility.reason));
    }
    const promise = this.submitOnce(workerId, request, eligibility.reason);
    this.inflightMap().set(key, promise);
    return promise.finally(() => {
      if (this.inflightMap().get(key) === promise) {
        this.inflightMap().delete(key);
      }
    });
  }

  private async submitOnce(
    workerId: string,
    request: DelegationRequest,
    eligibilityReason: string,
  ): Promise<string> {
    const key = this.key(workerId);
    if (this.options.fence && !this.options.fence()) {
      this.outcomesMap().set(key, { submission: "not-submitted" });
      this.safeState(workerId, "interrupted", "Worker lease expired before spawn_task; outcome unknown, never completed.");
      throw new Error("Worker lease expired before spawn_task; outcome unknown, never completed.");
    }
    try {
      assertExternalFenceCurrent(this.options.fencingToken, this.options.currentGeneration?.(), "submit");
    } catch (error) {
      this.outcomesMap().set(key, { submission: "not-submitted" });
      this.safeState(workerId, "interrupted", error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.safeState(workerId, "pending", eligibilityReason);
    const listed = backendNamesFromToolResult(
      await this.callTool("list_backends", {}),
    );
    if (!listed.includes(request.backend)) {
      this.safeState(workerId, "interrupted", `Swarm backend ${request.backend} not in list_backends, delegation refused.`);
      throw new Error(`Swarm backend ${request.backend} is not available.`);
    }
    if (this.options.fence && !this.options.fence()) {
      this.outcomesMap().set(key, { submission: "not-submitted" });
      this.safeState(workerId, "interrupted", "Worker lease expired in spawn_task window; outcome unknown, never completed.");
      throw new Error("Worker lease expired in spawn_task window; outcome unknown, never completed.");
    }
    try {
      assertExternalFenceCurrent(this.options.fencingToken, this.options.currentGeneration?.(), "submit");
    } catch (error) {
      this.outcomesMap().set(key, { submission: "not-submitted" });
      this.safeState(workerId, "interrupted", error instanceof Error ? error.message : String(error));
      throw error;
    }
    const spawnPromise = runFencedSideEffect(
      this.options.fencingToken,
      () => this.options.currentGeneration?.(),
      () => this.callTool("spawn_task", {
      prompt: request.prompt,
      backend: request.backend,
      max_tokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0.2,
      idempotency_key: createHash("sha256")
        .update([
          this.options.scopeId ?? this.options.fencingToken?.holderId ?? this.instanceId,
          workerId,
          request.backend,
          request.prompt,
          String(request.maxTokens ?? 1024),
          String(request.temperature ?? 0.2),
        ].join("\n"))
        .digest("hex"),
        ...(this.options.fencingToken ? { fencing_token: this.options.fencingToken } : {}),
      }),
    );
    let result: unknown;
    try {
      result = await Promise.race([
        spawnPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Delegated submission timed out, manual review required.")), this.options.submitTimeoutMs ?? 30000)),
      ]);
    } catch (error) {
      this.outcomesMap().set(key, { submission: "unknown" });
      void spawnPromise.then(async (late) => {
        const lateId = fieldFromToolResult(late, "task_id") || fieldFromToolResult(late, "id");
        if (lateId) {
          this.registerExternal(workerId, lateId);
          try { this.hooks.onExternalId?.(workerId, lateId); } catch { /* recovery reads journal claim */ }
          const cancelled = await this.cancelExternal(lateId);
          this.outcomesMap().set(key, { submission: "submitted", cancelConfirmed: cancelled });
        }
      }).catch(() => undefined);
      throw error;
    }
    const plainTaskId = textFromToolResult(result).trim();
    const externalTaskId =
      fieldFromToolResult(result, "task_id") ||
      fieldFromToolResult(result, "id") ||
      (/^[A-Za-z0-9_-]{1,200}$/.test(plainTaskId) ? plainTaskId : "");
    if (!externalTaskId || externalTaskId.length > 200) {
      this.outcomesMap().set(key, { submission: "unknown" });
      this.safeState(
        workerId,
        "interrupted",
        "Submission returned no valid external task id, manual review required.",
      );
      throw new Error("Delegated submission returned no external task id.");
    }
    this.registerExternal(workerId, externalTaskId);
    this.outcomesMap().set(key, { submission: "submitted" });
    let staleError: Error | undefined;
    try {
      assertExternalFenceCurrent(this.options.fencingToken, this.options.currentGeneration?.(), "submit");
    } catch (error) {
      staleError = error instanceof Error ? error : new Error(String(error));
    }
    if (staleError || (this.options.fence && !this.options.fence())) {
      const cancelled = await this.cancelExternal(externalTaskId);
      this.outcomesMap().set(key, { submission: "submitted", cancelConfirmed: cancelled });
      if (cancelled) this.cancelledSet().add(key);
      const reason = staleError
        ? `${staleError.message} External task cancellation attempted, outcome unknown, never completed.`
        : "Worker lease expired in spawn_task window; external task cancellation attempted, outcome unknown, never completed.";
      this.safeState(workerId, "interrupted", reason);
      throw new Error(reason);
    }
    try {
      this.hooks.onExternalId?.(workerId, externalTaskId);
    } catch (error) {
      this.persistenceMap().set(
        key,
        error instanceof Error ? error.message : String(error),
      );
      const cancelled = await this.cancelExternal(externalTaskId);
      this.outcomesMap().set(key, { submission: "submitted", cancelConfirmed: cancelled });
      if (cancelled) this.cancelledSet().add(key);
      this.safeState(
        workerId,
        "interrupted",
        cancelled
          ? "External task id could not be persisted, task cancelled."
          : "External task id could not be persisted and cancellation failed, manual review required.",
      );
      throw error;
    }
    if (this.cancelRequestedSet().has(key) || this.cancelledSet().has(key)) {
      const cancelled = await this.cancelExternal(externalTaskId);
      this.outcomesMap().set(key, { submission: "submitted", cancelConfirmed: cancelled });
      if (cancelled) {
        this.cancelledSet().add(key);
        this.safeState(workerId, "cancelled", "Akho cancelled the worker.");
      }
      throw new Error(
        cancelled
          ? "Delegated worker was cancelled during submission."
          : "Delegated worker cancellation failed during submission.",
      );
    }
    this.safeState(workerId, "running", "Delegated task submitted.");
    this.options.onHeartbeat?.();
    return externalTaskId;
  }

  private cancelExternal(externalTaskId: string): Promise<boolean> {
    const existing = this.cancelInflightMap().get(externalTaskId);
    if (existing) return existing;
    const promise = (async () => {
      try {
        await this.callTool("cancel_task", {
          task_id: externalTaskId,
          ...(this.options.fencingToken ? { fencing_token: this.options.fencingToken } : {}),
        });
        const status = await this.callTool("task_status", {
          task_id: externalTaskId,
          ...(this.options.fencingToken ? { fencing_token: this.options.fencingToken } : {}),
        });
        const raw = fieldFromToolResult(status, "state") || fieldFromToolResult(status, "status");
        return raw ? mapExternalTaskState(raw) === "cancelled" : false;
      } catch {
        return false;
      }
    })();
    this.cancelInflightMap().set(externalTaskId, promise);
    void promise.then((cancelled) => {
      if (!cancelled && this.cancelInflightMap().get(externalTaskId) === promise) {
        this.cancelInflightMap().delete(externalTaskId);
      }
    });
    return promise;
  }

  async status(workerId: string): Promise<AkhoWorkerState> {
    const key = this.key(workerId);
    if (this.cancelledSet().has(key)) return "cancelled";
    const externalTaskId = this.externalTaskId(workerId);
    if (!externalTaskId) return "interrupted";
    this.registerExternal(workerId, externalTaskId);
    try {
      const result = await this.callTool("task_status", {
        task_id: externalTaskId,
        ...(this.options.fencingToken ? { fencing_token: this.options.fencingToken } : {}),
      });
      const rawState =
        fieldFromToolResult(result, "state") ||
        fieldFromToolResult(result, "status");
      if (!rawState) {
        this.safeState(
          workerId,
          "interrupted",
          "External task state missing, failing closed.",
        );
        return "interrupted";
      }
      const state = mapExternalTaskState(rawState);
      const resultBackend = fieldFromToolResult(result, "backend");
      const fingerprint = (this.options.scopeId ? LocalDelegationAdapter.sharedFingerprints : this.fingerprints).get(key);
      if (resultBackend && fingerprint && resultBackend !== fingerprint.split("\n")[0]) {
        this.safeState(workerId, "interrupted", "External task backend mismatch, failing closed without redirect.");
        return "interrupted";
      }
      if (state === "running" || state === "pending") this.options.onHeartbeat?.();
      if (state === "cancelled") this.cancelledSet().add(key);
      this.safeState(workerId, state, "External task status read.");
      return state === "completed" && this.options.fence && !this.options.fence() ? "interrupted" : state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const state = /not found|unknown task|missing/i.test(message)
        ? "interrupted"
        : "failed";
      this.safeState(workerId, state, message);
      return state;
    }
  }

  async wait(
    workerId: string,
    request: DelegationRequest,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<DelegatedResult> {
    const key = this.key(workerId);
    const externalTaskId = this.externalTaskId(workerId);
    if (this.cancelledSet().has(key)) {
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
    this.registerExternal(workerId, externalTaskId);
    const boundedTimeout = Number.isFinite(timeoutMs)
      ? Math.min(3_600_000, Math.max(1, timeoutMs))
      : 120_000;
    let result: unknown;
    try {
      const sliceMs = Math.max(10, Math.min(30_000, this.options.heartbeatIntervalMs ?? 10_000));
      const deadlineAt = Date.now() + boundedTimeout;
      for (;;) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) throw new Error("local-deadline");
        try {
          result = await this.waitWithDeadline(externalTaskId, Math.min(sliceMs, remaining), signal);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "local-deadline" || Date.now() >= deadlineAt) throw error;
          const state = await this.status(workerId);
          if (state !== "running" && state !== "pending") throw error;
          continue;
        }
        const raw = fieldFromToolResult(result, "state") || fieldFromToolResult(result, "status");
        const mapped = raw ? mapExternalTaskState(raw) : undefined;
        if ((mapped === "running" || mapped === "pending") && Date.now() < deadlineAt) {
          const state = await this.status(workerId);
          if (state === "running" || state === "pending") continue;
        }
        break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const aborted = signal?.aborted === true || message === "aborted";
      const deadline = message === "local-deadline";
      const state: AkhoWorkerState = aborted
        ? "cancelled"
        : deadline || /timeout|timed out/i.test(message)
          ? "timed-out"
          : /not found|unknown task|missing/i.test(message)
            ? "interrupted"
            : "failed";
      let cancelNote = "";
      let cancelConfirmed: boolean | undefined;
      let effectiveState: AkhoWorkerState = state;
      if (state === "cancelled" || state === "timed-out") {
        cancelConfirmed = await this.cancelExternal(externalTaskId);
        if (cancelConfirmed && state === "cancelled") this.cancelledSet().add(key);
        if (!cancelConfirmed) {
          cancelNote = " External cancellation is unverified, outcome unknown, never completed, and can be retried.";
          if (state === "cancelled") effectiveState = "interrupted";
        }
      }
      const reason = aborted
        ? cancelConfirmed
          ? "Delegated worker was cancelled."
          : `Delegated worker cancellation failed.${cancelNote}`
        : deadline
          ? `Delegated task exceeded the local deadline.${cancelNote}`
          : `${message}${cancelNote}`;
      this.safeState(workerId, effectiveState, reason);
      return {
        ok: false,
        text: "",
        reason,
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: effectiveState,
        submission: "submitted",
        ...(cancelConfirmed === undefined ? {} : { cancelConfirmed }),
      };
    }
    if (this.cancelledSet().has(key) || signal?.aborted) {
      const cancelled = await this.cancelExternal(externalTaskId);
      if (cancelled) this.cancelledSet().add(key);
      return {
        ok: false,
        text: "",
        reason: cancelled
          ? "Delegated worker was cancelled."
          : "Delegated worker cancellation is unverified, outcome unknown, never completed, and can be retried.",
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: cancelled ? "cancelled" : "interrupted",
        submission: "submitted",
        cancelConfirmed: cancelled,
      };
    }
    const rawState =
      fieldFromToolResult(result, "state") ||
      fieldFromToolResult(result, "status");
    if (!rawState) {
      await this.cancelExternal(externalTaskId);
      this.safeState(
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
      let cancelConfirmed: boolean | undefined;
      if (effectiveState === "timed-out") {
        cancelConfirmed = await this.cancelExternal(externalTaskId);
      }
      if (effectiveState === "cancelled") this.cancelledSet().add(key);
      this.safeState(
        workerId,
        effectiveState,
        "Delegated task did not complete.",
      );
      return {
        ok: false,
        text: "",
        reason: cancelConfirmed === false
          ? `Delegated task ended as ${effectiveState}. External cancellation is unverified, outcome unknown, never completed.`
          : `Delegated task ended as ${effectiveState}.`,
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: effectiveState,
        submission: "submitted",
        ...(cancelConfirmed === undefined ? {} : { cancelConfirmed }),
      };
    }
    const resultBackend = fieldFromToolResult(result, "backend");
    if (resultBackend && resultBackend !== request.backend) {
      this.safeState(workerId, "interrupted", "External task backend mismatch, failing closed without redirect.");
      return { ok: false, text: "", reason: "External task backend mismatch, failing closed without redirect.", provenance: "local-swarm-mcp", externalTaskId, state: "interrupted" };
    }
    const validated = validateDelegatedResult(
      fieldFromToolResult(result, "result") || textFromToolResult(result),
      request,
    );
    try {
      assertExternalFenceCurrent(this.options.fencingToken, this.options.currentGeneration?.(), "commit");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.safeState(workerId, "interrupted", reason);
      return { ok: false, text: "", reason, provenance: "local-swarm-mcp", externalTaskId, state: "interrupted" };
    }
    if (validated.ok && this.options.fence && !this.options.fence()) {
      this.safeState(workerId, "interrupted", "Worker lease expired during verification; outcome unknown, never completed.");
      return { ok: false, text: "", reason: "Worker lease expired during verification; outcome unknown, never completed.", provenance: "local-swarm-mcp", externalTaskId, state: "interrupted" };
    }
    const acceptedState = validated.ok ? "completed" : "failed";
    const persisted = this.safeState(workerId, acceptedState, validated.reason);
    if (!persisted || this.persistenceMap().has(key)) {
      return {
        ok: false,
        text: "",
        reason: `Delegated result was not accepted because Akho journal persistence failed: ${this.persistenceMap().get(key) ?? "unknown error"}`,
        provenance: "local-swarm-mcp",
        externalTaskId,
        state: "interrupted",
      };
    }
    return {
      ...validated,
      externalTaskId,
      state: acceptedState,
    };
  }

  private waitWithDeadline(
    externalTaskId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error("aborted")));
      const timer = setTimeout(
        () => finish(() => reject(new Error("local-deadline"))),
        timeoutMs,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      void this.callTool("wait_task", {
        task_id: externalTaskId,
        timeout_seconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
        ...(this.options.fencingToken ? { fencing_token: this.options.fencingToken } : {}),
      }).then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  }

  async execute(
    workerId: string,
    request: DelegationRequest,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<DelegatedResult> {
    const key = this.key(workerId);
    if (options.signal?.aborted) {
      this.cancelRequestedSet().add(key);
      const cancelConfirmed = await this.cancel(workerId);
      return {
        ok: false,
        text: "",
        reason: cancelConfirmed
          ? "Delegated worker was cancelled."
          : "Delegated worker cancellation is unverified, outcome unknown, never completed, and can be retried.",
        provenance: "local-swarm-mcp",
        externalTaskId: this.externalTaskId(workerId),
        state: cancelConfirmed ? "cancelled" : "interrupted",
        submission: this.externalTaskId(workerId) ? "submitted" : "not-submitted",
        cancelConfirmed,
      };
    }
    const onAbort = () => {
      this.cancelRequestedSet().add(key);
      void this.cancel(workerId);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.submit(workerId, request);
      return await this.wait(
        workerId,
        request,
        options.timeoutMs,
        options.signal,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled =
        this.cancelledSet().has(key) ||
        (options.signal?.aborted === true &&
          this.outcomesMap().get(key)?.cancelConfirmed !== false);
      return {
        ok: false,
        text: "",
        reason: message,
        provenance: "local-swarm-mcp",
        externalTaskId: this.externalTaskId(workerId),
        submission: this.outcomesMap().get(key)?.submission ?? (this.externalTaskId(workerId) ? "submitted" : "unknown"),
        cancelConfirmed: this.outcomesMap().get(key)?.cancelConfirmed,
        state: cancelled
          ? "cancelled"
          : /uncertain|manual review|journal|persist/i.test(message)
            ? "interrupted"
            : "failed",
      };
    } finally {
      LocalDelegationAdapter.sharedSettled.add(key);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(workerId: string): Promise<boolean> {
    const key = this.key(workerId);
    if (this.cancelledSet().has(key)) return true;
    this.cancelRequestedSet().add(key);
    let externalTaskId = this.externalTaskId(workerId);
    if (!externalTaskId && this.inflightMap().has(key)) {
      try {
        externalTaskId = await this.inflightMap().get(key);
      } catch {
        externalTaskId = this.externalTaskId(workerId);
      }
    }
    if (!externalTaskId) {
      if (!this.inflightMap().has(key)) {
        this.cancelledSet().add(key);
        this.safeState(workerId, "cancelled", "Akho cancelled the worker.");
        return true;
      }
      return false;
    }
    this.registerExternal(workerId, externalTaskId);
    const cancelled = await this.cancelExternal(externalTaskId);
    if (cancelled) {
      this.cancelledSet().add(key);
      this.safeState(workerId, "cancelled", "Akho cancelled the worker.");
    } else {
      this.safeState(
        workerId,
        "running",
        "External cancellation failed, Akho has not marked the worker cancelled and cancellation can be retried.",
      );
    }
    return cancelled;
  }
}

export type DelegationPriority = "interactive" | "background";

export type LeaseRelease = (() => boolean) & {
  signal: AbortSignal;
  isCurrent: () => boolean;
  generation: number;
  heartbeat: () => void;
};

export interface DelegationAdmission {
  admitted: boolean;
  reason: string;
  release: () => boolean;
}

export class LocalDelegationGate {
  private active = 0;
  private readonly activePriorities = new Map<DelegationPriority, number>();
  private queue: Array<{
    priority: DelegationPriority;
    pools?: Array<{ poolKey: string; capacity: number }>;
    fairnessKey?: string;
    enqueuedAt: number;
    resolve: (release: LeaseRelease) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private sequence = 0;
  private readonly capacity?: number;
  private readonly served = new Map<string, number>();

  constructor(
    private readonly reservations: ReservationManager = globalAdmissionManager,
    maxConcurrent?: number,
  ) {
    this.capacity =
      Number.isInteger(maxConcurrent) && maxConcurrent! >= 1
        ? Math.min(maxConcurrent!, 64)
        : undefined;
    this.reservations.onRelease(() => this.pump());
  }

  snapshot(): {
    active: number;
    activePriority?: DelegationPriority;
    queuedInteractive: number;
    queuedBackground: number;
    maxConcurrent?: number;
  } {
    return {
      active: this.active,
      activePriority: this.activePriorities.get("interactive")
        ? "interactive"
        : this.activePriorities.get("background")
          ? "background"
          : undefined,
      queuedInteractive: this.queue.filter(
        (entry) => entry.priority === "interactive",
      ).length,
      queuedBackground: this.queue.filter(
        (entry) => entry.priority === "background",
      ).length,
      maxConcurrent: this.capacity,
    };
  }

  private grant(
    priority: DelegationPriority,
    pools?: Array<{ poolKey: string; capacity: number }>,
    fairnessKey?: string,
  ): LeaseRelease | undefined {
    if (this.capacity !== undefined && this.active >= this.capacity) return undefined;
    const requirements = pools?.length
      ? pools
      : this.capacity
        ? [{ poolKey: "local-delegation:local-swarm-mcp", capacity: this.capacity }]
        : [];
    const leaseController = new AbortController();
    let released = false;
    const finish = (fromExpiry: boolean): boolean => {
      if (released) return false;
      released = true;
      this.active--;
      this.activePriorities.set(
        priority,
        Math.max(0, (this.activePriorities.get(priority) ?? 1) - 1),
      );
      const releasedReservation = result.ok ? result.reservation.release() : false;
      this.pump();
      return fromExpiry ? false : releasedReservation;
    };
    const result = requirements.length
      ? this.reservations.tryAcquire(`local-delegation-${++this.sequence}`, requirements, {
          priority,
          leaseMs: priority === "interactive" ? 0 : undefined,
          onExpire: () => {
            leaseController.abort();
            finish(true);
          },
        })
      : { ok: true as const, reservation: { id: "none", holderId: "local-delegation", pools: [], generation: 0, expired: false, isCurrent: () => true, checkGeneration: (generation: number) => generation === 0, release: () => true, renew: () => false } };
    if (!result.ok) return undefined;
    this.active++;
    if (fairnessKey) this.served.set(fairnessKey, (this.served.get(fairnessKey) ?? 0) + 1);
    this.activePriorities.set(
      priority,
      (this.activePriorities.get(priority) ?? 0) + 1,
    );
    const release = (() => finish(false)) as LeaseRelease;
    release.signal = leaseController.signal;
    release.generation = result.reservation.generation;
    release.isCurrent = () =>
      !released && !leaseController.signal.aborted && result.reservation.checkGeneration(release.generation);
    release.heartbeat = () => { if (release.isCurrent()) result.reservation.renew?.(); };
    return release;
  }

  private pump(): void {
    while ((this.capacity === undefined || this.active < this.capacity) && this.queue.length > 0) {
      const interactive = this.queue.filter((entry) => entry.priority === "interactive");
      const candidates = interactive.length ? interactive : this.queue;
      const entry = [...candidates].sort((a, b) =>
        (this.served.get(a.fairnessKey ?? "") ?? 0) - (this.served.get(b.fairnessKey ?? "") ?? 0) ||
        a.enqueuedAt - b.enqueuedAt,
      )[0];
      if (entry.signal?.aborted) {
        this.queue.splice(this.queue.indexOf(entry), 1);
        if (entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        entry.reject(new Error("Local inference admission cancelled."));
        continue;
      }
      const release = this.grant(entry.priority, entry.pools, entry.fairnessKey);
      if (!release) return;
      this.queue.splice(this.queue.indexOf(entry), 1);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.resolve(release);
    }
  }

  acquire(
    priority: DelegationPriority,
    signal?: AbortSignal,
    pools?: Array<{ poolKey: string; capacity: number }>,
    fairnessKey?: string,
  ): Promise<LeaseRelease> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Local inference admission cancelled."));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        priority,
        pools,
        fairnessKey,
        enqueuedAt: Date.now(),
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

  tryAdmit(
    priority: DelegationPriority,
    pools?: Array<{ poolKey: string; capacity: number }>,
    fairnessKey?: string,
  ): DelegationAdmission {
    if (this.queue.length > 0) {
      return {
        admitted: false,
        reason: "Local inference admission queue is not empty, queued not started.",
        release: () => false,
      };
    }
    const release = this.grant(priority, pools, fairnessKey);
    if (!release) {
      return {
        admitted: false,
        reason: "Local delegation capacity is in use, queued not started.",
        release: () => false,
      };
    }
    return {
      admitted: true,
      reason: "Admitted by Akho shared global admission.",
      release,
    };
  }
}

export const localInferenceScheduler = new LocalDelegationGate(globalAdmissionManager);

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
    retryAllowed:
      (state === "failed" || state === "interrupted") && input.idempotent,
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
