import { createHash } from "node:crypto";

export type ModelTier = "fast" | "balanced" | "strong";
export type ModelOrigin = "local" | "ssh" | "remote" | "cloud" | "unknown";

/**
 * Adapter contract: integration code must populate this from the existing
 * ModelDescription / ModelCapability metadata (shared/llm/modelCapabilities.ts,
 * modelSelection.ts), not invent a second capability source of truth.
 * Unknown vision/tool support stays undefined here, never true, so required
 * capabilities fail closed.
 */
export interface RoutableModel {
  id: string;
  tier?: ModelTier;
  origin?: ModelOrigin;
  contextLength?: number;
  capabilities?: {
    toolUse?: boolean;
    imageInput?: boolean;
  };
  // Pricing per 1M tokens, only when provider exposes it.
  pricing?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    source?: string;
    /** ISO date the pricing was supplied or verified, when known. */
    asOf?: string;
  };
  healthy?: boolean;
  inferenceScore?: number;
  providerRank?: number;
}

export type RoutingTaskType = "simple" | "standard" | "complex";
export type RoutingRisk = "low" | "normal" | "high";
export type CloudApprovalState = "approved" | "denied" | "pending";

export interface RoutingRequirements {
  requiresTools?: boolean;
  requiresVision?: boolean;
  estimatedInputTokens: number;
  outputReserveTokens: number;
  preferredTier?: ModelTier;
  /** Explicit deterministic task signals. These outrank advisory input. */
  taskType?: RoutingTaskType;
  risk?: RoutingRisk;
  /**
   * Advisory LLM input only. It can suggest a tier when no explicit
   * signal is present, and it can never bypass a hard eligibility
   * filter, a cost cap, or cloud approval.
   */
  advisoryTier?: ModelTier;
  advisoryScore?: number;
  allowedOrigins?: ModelOrigin[];
  allowLegacyFallback?: boolean;
  maxCost?: number;
  cloudApproved?: boolean;
  cloudApproval?: CloudApprovalState;
  /** Deterministic freshness check inputs, supplied by the caller. */
  pricingReferenceTime?: string;
  maxPricingAgeDays?: number;
}

export interface CloudApprovalRequest {
  modelId: string;
  origin: ModelOrigin;
  reason: string;
  costClass: RoutingDecision["costClass"];
  estimatedCost?: number;
  pricingSource?: string;
  pricingAsOf?: string;
}

export interface RoutingInput {
  enabled: boolean;
  models: RoutableModel[];
  explicitModelId?: string;
  pinnedModelId?: string;
  defaultModelId?: string;
  requirements: RoutingRequirements;
}

export interface ExcludedModel {
  id: string;
  reasons: string[];
}
export interface RoutingDecision {
  status: "selected" | "no-eligible-model" | "approval-required";
  modelId?: string;
  source: "explicit" | "pinned" | "automatic" | "default" | "none";
  reason: string;
  costClass: "free-local" | "paid-cloud" | "unknown";
  estimatedCost?: number;
  approvalRequest?: CloudApprovalRequest;
  excluded: ExcludedModel[];
  trace: RoutingTrace;
}

/**
 * Compact candidate summary recorded in the trace. Only routing
 * metadata is copied, never credentials, API bases, or headers, so
 * the trace can reproduce the decision without exposing secrets.
 */
export interface RoutingTraceCandidate {
  id: string;
  tier?: string;
  origin: ModelOrigin;
  contextLength?: number;
  toolUse?: boolean;
  imageInput?: boolean;
  healthy?: boolean;
  pricing?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    source?: string;
    asOf?: string;
  };
  estimatedCost?: number;
  costClass: RoutingDecision["costClass"];
}

/**
 * Bounded decision trace (issue #14). Candidate and exclusion lists
 * are capped, strings are truncated, and no prompt content or
 * credential material is included. When truncatedCandidates is 0,
 * replayRoutingTrace reproduces the same decision from the trace
 * alone.
 */
export interface RoutingTrace {
  traceVersion: 1;
  policyVersion: 1;
  enabled: boolean;
  /** Deterministic hash of the sorted candidate capability metadata. */
  modelSetVersion: string;
  overrides: {
    explicitModelId?: string;
    pinnedModelId?: string;
    defaultModelId?: string;
  };
  candidateIds: string[];
  candidates: RoutingTraceCandidate[];
  truncatedCandidates: number;
  requirements: RoutingRequirements;
  chosenTier?: ModelTier;
  excluded: ExcludedModel[];
  chosenOrigin?: ModelOrigin;
  pricingSource?: string;
  pricingAsOf?: string;
  approvalState: "approved" | "required" | "denied" | "not-required";
  final: {
    status: RoutingDecision["status"];
    source: RoutingDecision["source"];
    modelId?: string;
    reason: string;
    costClass: RoutingDecision["costClass"];
    estimatedCost?: number;
  };
}

export const MAX_TRACE_CANDIDATES = 32;
const MAX_TRACE_TEXT = 200;

function boundedText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.slice(0, MAX_TRACE_TEXT);
}

function boundedExcluded(excluded: ExcludedModel[]): ExcludedModel[] {
  return excluded.slice(0, MAX_TRACE_CANDIDATES).map((entry) => ({
    id: entry.id.slice(0, MAX_TRACE_TEXT),
    reasons: entry.reasons
      .slice(0, 8)
      .map((reason) => reason.slice(0, MAX_TRACE_TEXT)),
  }));
}

/** FNV-1a hash, deterministic across runs and input order. */
function modelSetVersion(models: RoutableModel[]): string {
  const stable = [...models]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) =>
      [
        m.id,
        m.tier ?? "",
        normalizedOrigin(m),
        m.contextLength ?? "",
        m.capabilities?.toolUse ?? "",
        m.capabilities?.imageInput ?? "",
        m.healthy ?? "",
        m.pricing?.inputPerMillion ?? "",
        m.pricing?.outputPerMillion ?? "",
        m.pricing?.source ?? "",
        m.pricing?.asOf ?? "",
      ].join("|"),
    )
    .join(";");
  let hash = 0x811c9dc5;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `v1-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Reproduce a routing decision from its trace alone. Throws when
 * the trace was truncated, since a partial candidate set cannot
 * honestly reproduce the original decision.
 */
export function replayRoutingTrace(trace: RoutingTrace): RoutingDecision {
  if (trace.truncatedCandidates > 0) {
    throw new Error(
      "routing trace was truncated and cannot reproduce the decision",
    );
  }
  return routeModel({
    enabled: trace.enabled,
    models: trace.candidates.map((candidate) => ({
      id: candidate.id,
      tier: candidate.tier as ModelTier | undefined,
      origin: candidate.origin,
      contextLength: candidate.contextLength,
      capabilities: {
        toolUse: candidate.toolUse,
        imageInput: candidate.imageInput,
      },
      pricing: candidate.pricing,
      healthy: candidate.healthy,
    })),
    explicitModelId: trace.overrides.explicitModelId,
    pinnedModelId: trace.overrides.pinnedModelId,
    defaultModelId: trace.overrides.defaultModelId,
    requirements: trace.requirements,
  });
}

/**
 * Concise human explanation for the model or run surface: why the
 * model was selected, or why each candidate was excluded. Bounded
 * length, no dashboard, no prompt or credential content.
 */
export function explainRoutingDecision(decision: RoutingDecision): string {
  const excluded = decision.trace.excluded;
  const shown = excluded
    .slice(0, 4)
    .map((entry) => `${entry.id} (${entry.reasons.join(", ")})`)
    .join("; ");
  const more =
    excluded.length > 4 ? `; and ${excluded.length - 4} more excluded` : "";
  const excludedText = shown ? ` Excluded: ${shown}${more}.` : "";
  let head: string;
  if (decision.status === "selected" && decision.modelId) {
    const verb =
      decision.source === "automatic"
        ? "selected"
        : decision.source === "default"
          ? "kept default"
          : `kept ${decision.source}`;
    const tier = decision.trace.chosenTier
      ? `, tier ${decision.trace.chosenTier}`
      : "";
    const origin = decision.trace.chosenOrigin
      ? `, origin ${decision.trace.chosenOrigin}`
      : "";
    const cost =
      decision.estimatedCost !== undefined
        ? `, estimated cost ${decision.estimatedCost.toFixed(4)}` +
          (decision.trace.pricingSource
            ? ` from ${decision.trace.pricingSource}`
            : "")
        : `, cost class ${decision.costClass}`;
    head = `Model routing ${verb} ${decision.modelId}${tier}${origin}${cost}.`;
  } else if (decision.status === "approval-required") {
    head = `Model routing needs approval for ${decision.modelId ?? "the selected model"}: ${decision.reason}.`;
  } else {
    head = `Model routing found no eligible model: ${decision.reason}.`;
  }
  return (head + excludedText).slice(0, 600);
}

const tierRank: Record<ModelTier, number> = { fast: 0, balanced: 1, strong: 2 };

const validNonNegative = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
function normalizedTier(m: RoutableModel): ModelTier | undefined {
  if (m.tier === undefined) return "balanced";
  return m.tier === "fast" || m.tier === "balanced" || m.tier === "strong"
    ? m.tier
    : undefined;
}
function normalizedOrigin(m: RoutableModel): ModelOrigin {
  return m.origin === "local" ||
    m.origin === "ssh" ||
    m.origin === "remote" ||
    m.origin === "cloud"
    ? m.origin
    : "unknown";
}
function costClass(m: RoutableModel): RoutingDecision["costClass"] {
  const origin = normalizedOrigin(m);
  if (origin === "local" || origin === "ssh") return "free-local";
  if (origin === "cloud") return "paid-cloud";
  return "unknown";
}
export function cloudApprovalState(r: RoutingRequirements): CloudApprovalState {
  if (r.cloudApproval === "approved" || r.cloudApproval === "denied") {
    return r.cloudApproval;
  }
  return r.cloudApproved ? "approved" : "pending";
}

function needsCloudApproval(m: RoutableModel): boolean {
  const origin = normalizedOrigin(m);
  return origin === "cloud" || origin === "remote" || origin === "unknown";
}

const validTier = (t: unknown): t is ModelTier =>
  t === "fast" || t === "balanced" || t === "strong";

/**
 * Deterministic tier preference. Explicit preferredTier wins, then
 * explicit task type and risk, then advisory LLM input, then balanced.
 * Advisory input never affects eligibility, only this preference.
 */
export function preferredTierForRequirements(
  r: RoutingRequirements,
): ModelTier {
  if (validTier(r.preferredTier)) return r.preferredTier;
  if (r.risk === "high" || r.taskType === "complex") return "strong";
  if (r.taskType === "simple" && r.risk !== "normal") return "fast";
  if (r.taskType === "standard" || r.risk === "normal" || r.risk === "low") {
    return r.taskType === "simple" ? "fast" : "balanced";
  }
  if (validTier(r.advisoryTier)) return r.advisoryTier;
  if (
    typeof r.advisoryScore === "number" &&
    Number.isFinite(r.advisoryScore) &&
    r.advisoryScore >= 0 &&
    r.advisoryScore <= 1
  ) {
    return r.advisoryScore < 0.34
      ? "fast"
      : r.advisoryScore < 0.67
        ? "balanced"
        : "strong";
  }
  return "balanced";
}

function pricingIsUsable(m: RoutableModel, r: RoutingRequirements): boolean {
  const p = m.pricing;
  if (
    !validNonNegative(p?.inputPerMillion) ||
    !validNonNegative(p?.outputPerMillion)
  ) {
    return false;
  }
  if (p?.asOf !== undefined && Number.isNaN(Date.parse(p.asOf))) {
    return false;
  }
  if (r.maxPricingAgeDays !== undefined) {
    if (!validNonNegative(r.maxPricingAgeDays) || !p?.asOf) return false;
    const reference = r.pricingReferenceTime
      ? Date.parse(r.pricingReferenceTime)
      : Number.NaN;
    if (Number.isNaN(reference)) return false;
    const ageMs = reference - Date.parse(p.asOf);
    if (ageMs < 0 || ageMs > r.maxPricingAgeDays * 86_400_000) return false;
  }
  return true;
}

function estimatedCost(
  m: RoutableModel,
  r: RoutingRequirements,
): number | undefined {
  const p = m.pricing;
  // Invalid pricing or token estimates are unknown pricing, never a
  // numeric estimate that could slip past a cost cap (NaN > cap is false).
  if (
    !pricingIsUsable(m, r) ||
    !validNonNegative(r.estimatedInputTokens) ||
    !validNonNegative(r.outputReserveTokens)
  )
    return undefined;
  return (
    (r.estimatedInputTokens * (p?.inputPerMillion ?? 0) +
      r.outputReserveTokens * (p?.outputPerMillion ?? 0)) /
    1_000_000
  );
}
function exclusionReasons(m: RoutableModel, r: RoutingRequirements): string[] {
  const reasons: string[] = [];
  if (m.healthy === false) reasons.push("unhealthy");
  if (normalizedTier(m) === undefined) reasons.push("tier metadata malformed");
  if (
    !validNonNegative(r.estimatedInputTokens) ||
    !validNonNegative(r.outputReserveTokens)
  )
    reasons.push("token estimate invalid");
  if (r.maxCost !== undefined && !validNonNegative(r.maxCost))
    reasons.push("cost cap invalid, cannot verify");
  if (r.requiresTools && m.capabilities?.toolUse !== true)
    reasons.push("tool-use capability missing or unknown");
  if (r.requiresVision && m.capabilities?.imageInput !== true)
    reasons.push("image-input capability missing or unknown");
  if (
    m.contextLength === undefined ||
    !Number.isFinite(m.contextLength) ||
    m.contextLength <= 0
  ) {
    reasons.push("context length missing or malformed");
  } else if (m.contextLength < r.estimatedInputTokens + r.outputReserveTokens) {
    reasons.push("context too small for estimated input plus output reserve");
  }
  if (r.allowedOrigins && !r.allowedOrigins.includes(normalizedOrigin(m)))
    reasons.push("origin not allowed");
  const cost = estimatedCost(m, r);
  if (r.maxCost !== undefined && cost !== undefined && cost > r.maxCost)
    reasons.push("estimated cost exceeds cap");
  if (
    r.maxCost !== undefined &&
    validNonNegative(r.maxCost) &&
    cost === undefined &&
    needsCloudApproval(m)
  )
    reasons.push("paid cost unknown, cannot verify cap");
  return reasons;
}

export function routeModel(input: RoutingInput): RoutingDecision {
  const r = input.requirements;
  const makeTrace = (
    excluded: ExcludedModel[],
    chosen: RoutableModel | undefined,
    approvalState: RoutingTrace["approvalState"],
    final: RoutingTrace["final"],
  ): RoutingTrace => {
    const sorted = [...input.models].sort((a, b) => a.id.localeCompare(b.id));
    return {
      traceVersion: 1,
      policyVersion: 1,
      enabled: input.enabled,
      modelSetVersion: modelSetVersion(input.models),
      overrides: {
        explicitModelId: boundedText(input.explicitModelId),
        pinnedModelId: boundedText(input.pinnedModelId),
        defaultModelId: boundedText(input.defaultModelId),
      },
      candidateIds: sorted
        .slice(0, MAX_TRACE_CANDIDATES)
        .map((m) => m.id.slice(0, MAX_TRACE_TEXT)),
      candidates: sorted.slice(0, MAX_TRACE_CANDIDATES).map((m) => ({
        id: m.id.slice(0, MAX_TRACE_TEXT),
        tier: boundedText(m.tier),
        origin: normalizedOrigin(m),
        contextLength: m.contextLength,
        toolUse: m.capabilities?.toolUse,
        imageInput: m.capabilities?.imageInput,
        healthy: m.healthy,
        pricing: m.pricing
          ? {
              inputPerMillion: m.pricing.inputPerMillion,
              outputPerMillion: m.pricing.outputPerMillion,
              source: boundedText(m.pricing.source),
              asOf: boundedText(m.pricing.asOf),
            }
          : undefined,
        estimatedCost: estimatedCost(m, r),
        costClass: costClass(m),
      })),
      truncatedCandidates: Math.max(0, sorted.length - MAX_TRACE_CANDIDATES),
      requirements: {
        ...r,
        allowedOrigins: r.allowedOrigins?.slice(0, 8),
      },
      chosenTier: chosen ? normalizedTier(chosen) : undefined,
      excluded: boundedExcluded(excluded),
      chosenOrigin: chosen ? normalizedOrigin(chosen) : undefined,
      pricingSource: boundedText(chosen?.pricing?.source),
      pricingAsOf: boundedText(chosen?.pricing?.asOf),
      approvalState,
      final: {
        ...final,
        modelId: boundedText(final.modelId),
        reason: final.reason.slice(0, MAX_TRACE_TEXT * 2),
      },
    };
  };
  const finish = (
    decision: Omit<RoutingDecision, "trace">,
    chosen?: RoutableModel,
    approvalState: RoutingTrace["approvalState"] = "not-required",
  ): RoutingDecision => ({
    ...decision,
    trace: makeTrace(decision.excluded, chosen, approvalState, {
      status: decision.status,
      source: decision.source,
      modelId: decision.modelId,
      reason: decision.reason,
      costClass: decision.costClass,
      estimatedCost: decision.estimatedCost,
    }),
  });
  const byId = (id?: string) => input.models.find((m) => m.id === id);
  const approvalRequestFor = (
    model: RoutableModel,
    reason: string,
  ): CloudApprovalRequest => ({
    modelId: model.id,
    origin: normalizedOrigin(model),
    reason,
    costClass: costClass(model),
    estimatedCost: estimatedCost(model, r),
    pricingSource: model.pricing?.source,
    pricingAsOf: model.pricing?.asOf,
  });

  // Explicit and pinned selection always win, even when routing is enabled.
  // Capability problems are reported, never silently routed around.
  for (const [id, source] of [
    [input.explicitModelId, "explicit"],
    [input.pinnedModelId, "pinned"],
  ] as const) {
    if (!id) continue;
    const model = byId(id);
    if (!model) {
      // Never silently substitute another model for a stale reference.
      // Flag-off keeps legacy default behavior, documented below.
      if (!input.enabled) continue;
      const excluded = [{ id, reasons: ["configured model is unavailable"] }];
      return finish({
        status: "no-eligible-model",
        source,
        reason: `${source} model ${id} is unavailable. Choose another model; no substitute was selected.`,
        costClass: "unknown",
        excluded,
      });
    }
    const reasons = exclusionReasons(model, r);
    // Explicit selection is precedence, not consent to cloud processing.
    const approval = cloudApprovalState(r);
    const paid = needsCloudApproval(model);
    const needsApproval =
      input.enabled && !reasons.length && paid && approval === "pending";
    const denied =
      input.enabled && !reasons.length && paid && approval === "denied";
    const blocked = reasons.length > 0 || denied;
    const excluded = reasons.length
      ? [{ id: model.id, reasons }]
      : denied
        ? [{ id: model.id, reasons: ["cloud approval denied"] }]
        : [];
    const reason = reasons.length
      ? `${source} model ${model.id} cannot meet requirements: ${reasons.join(", ")}. Choose another model or change requirements.`
      : denied
        ? `${source} model ${model.id} (origin ${normalizedOrigin(model)}, cost class ${costClass(model)}) was denied cloud approval. No substitute was selected.`
        : needsApproval
          ? `${source} model ${model.id} (origin ${normalizedOrigin(model)}, cost class ${costClass(model)}) requires approval before use`
          : `${source} model selection takes precedence over automatic routing`;
    return finish(
      {
        status: blocked
          ? "no-eligible-model"
          : needsApproval
            ? "approval-required"
            : "selected",
        modelId: blocked ? undefined : model.id,
        source,
        reason,
        costClass: costClass(model),
        estimatedCost: estimatedCost(model, r),
        approvalRequest:
          needsApproval || denied
            ? approvalRequestFor(model, reason)
            : undefined,
        excluded,
      },
      model,
      needsApproval
        ? "required"
        : denied
          ? "denied"
          : paid && approval === "approved"
            ? "approved"
            : "not-required",
    );
  }

  if (!input.enabled) {
    // Flag-off keeps the existing default, except legacy providers:
    // when a preferred provider is configured, a legacy default is
    // not routed silently. Explicit/pinned legacy above still wins,
    // and allowLegacyFallback opts back in.
    const preferredPresent = input.models.some((m) => m.providerRank === 0);
    const legacyBlocked = (m: RoutableModel) =>
      preferredPresent && m.providerRank === 2 && !r.allowLegacyFallback;
    const named = byId(input.defaultModelId);
    const model =
      (named && !legacyBlocked(named) ? named : undefined) ??
      [...input.models]
        .filter((m) => !legacyBlocked(m))
        .sort((a, b) => (a.providerRank ?? 1) - (b.providerRank ?? 1))[0];
    return model
      ? finish(
          {
            status: "selected",
            modelId: model.id,
            source: "default",
            reason: "model routing disabled, existing default behavior",
            costClass: costClass(model),
            estimatedCost: estimatedCost(model, r),
            excluded: [],
          },
          model,
        )
      : finish({
          status: "no-eligible-model",
          source: "none",
          reason: "no models configured",
          costClass: "unknown",
          excluded: [],
        });
  }

  const excluded: ExcludedModel[] = [];
  const approval = cloudApprovalState(r);
  const preferredPresent = input.models.some((m) => m.providerRank === 0);
  const eligible = input.models.filter((m) => {
    const reasons = exclusionReasons(m, r);
    if (preferredPresent && m.providerRank === 2 && !r.allowLegacyFallback) {
      reasons.push(
        "legacy provider fallback not enabled while a preferred provider is configured; reconnect the preferred provider, explicitly select the legacy model, or enable allowLegacyProviderFallback",
      );
    }
    if (approval === "denied" && needsCloudApproval(m)) {
      reasons.push("cloud approval denied");
    }
    if (reasons.length) excluded.push({ id: m.id, reasons });
    return reasons.length === 0;
  });
  excluded.sort((a, b) => a.id.localeCompare(b.id));
  if (!eligible.length) {
    return finish({
      status: "no-eligible-model",
      source: "none",
      reason: `no eligible model: ${excluded.map((e) => `${e.id} (${e.reasons.join(", ")})`).join("; ") || "no models configured"}`,
      costClass: "unknown",
      excluded,
    });
  }
  const preferredTier = preferredTierForRequirements(r);
  const preferred = tierRank[preferredTier];
  const ranked = [...eligible].sort((a, b) => {
    const da = Math.abs(tierRank[normalizedTier(a) ?? "balanced"] - preferred);
    const db = Math.abs(tierRank[normalizedTier(b) ?? "balanced"] - preferred);
    if (da !== db) return da - db;
    // Same tier fit: never escalate to a paid or unknown-origin model
    // while a local or SSH model is eligible.
    const originRank = (m: RoutableModel) =>
      needsCloudApproval(m) ? (normalizedOrigin(m) === "cloud" ? 2 : 1) : 0;
    const oa = originRank(a);
    const ob = originRank(b);
    if (oa !== ob) return oa - ob;
    const pa = a.providerRank ?? 1;
    const pb = b.providerRank ?? 1;
    if (pa !== pb) return pa - pb;
    const ia = a.inferenceScore ?? Number.POSITIVE_INFINITY;
    const ib = b.inferenceScore ?? Number.POSITIVE_INFINITY;
    if (ia !== ib) return ia - ib;
    const ca = estimatedCost(a, r) ?? Number.POSITIVE_INFINITY;
    const cb = estimatedCost(b, r) ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
  const chosen = ranked[0];
  const needsApproval = needsCloudApproval(chosen) && approval === "pending";
  const reason = needsApproval
    ? `model ${chosen.id} (origin ${normalizedOrigin(chosen)}, cost class ${costClass(chosen)}) selected by tier and capability routing, approval required before use`
    : `selected ${chosen.id} by capability filter, tier fit, origin, cost, deterministic tie-break`;
  return finish(
    {
      status: needsApproval ? "approval-required" : "selected",
      modelId: chosen.id,
      source: "automatic",
      reason,
      costClass: costClass(chosen),
      estimatedCost: estimatedCost(chosen, r),
      approvalRequest: needsApproval
        ? approvalRequestFor(chosen, reason)
        : undefined,
      excluded,
    },
    chosen,
    needsApproval
      ? "required"
      : approval === "denied"
        ? "denied"
        : needsCloudApproval(chosen) && approval === "approved"
          ? "approved"
          : "not-required",
  );
}

export type PlannerExecutorRole = "planner" | "executor";

export interface RoleModelIdentity {
  role: PlannerExecutorRole;
  sessionId: string;
  modelId: string;
  origin?: ModelOrigin;
  contextLength?: number;
  toolUse?: boolean;
  imageInput?: boolean;
  healthy?: boolean;
  pricing?: RoutableModel["pricing"];
  source?: RoutingDecision["source"];
  fallbackFromModelId?: string;
}

export interface ExecutorDependencyArtifact {
  taskId: string;
  summary: string;
  evidence: Array<{
    path?: string;
    line?: number;
    observation: string;
    verified: true;
  }>;
}

export interface ExecutorPacket {
  packetVersion: 1;
  ledger: { runId: string; planId: string; planVersion: number };
  approvedObjective: string;
  task: {
    id: string;
    objective: string;
    context?: string;
    filesInScope: string[];
    acceptanceCriteria: string[];
    requiredCapabilities: string[];
    dependencies: string[];
  };
  architectureDecisions: string[];
  constraints: string[];
  dependencyArtifacts: ExecutorDependencyArtifact[];
  repair?: { errors: string[] };
  modelContext: {
    executorModelId: string;
    executorSessionId: string;
    minContextTokens: number;
    effectiveContextTokens: number;
  };
  scopeHash: string;
}

export interface ExecutorPacketInput {
  ledger: ExecutorPacket["ledger"];
  approvedObjective: string;
  task: ExecutorPacket["task"];
  architectureDecisions?: string[];
  constraints?: string[];
  dependencyArtifacts?: ExecutorDependencyArtifact[];
  repair?: { errors: string[] };
  executor: RoleModelIdentity;
  minContextTokens?: number;
  measuredCapacityTokens?: number;
}

export const DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS = 32768;

function packetText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`Executor packet ${label} must be non-empty bounded text`);
  return value.trim();
}

function packetList(
  value: string[] | undefined,
  label: string,
  maxItems: number,
  maxChars: number,
): string[] {
  const list = value ?? [];
  if (!Array.isArray(list) || list.length > maxItems)
    throw new Error(`Executor packet ${label} exceeds ${maxItems} items`);
  return list.map((item) => packetText(item, label, maxChars));
}

function scopeHashOf(scope: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(scope), "utf8").digest("hex")}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

export function assertExecutorCapability(
  executor: RoleModelIdentity,
  requirements: {
    requiresTools?: boolean;
    requiresVision?: boolean;
    estimatedInputTokens?: number;
    outputReserveTokens?: number;
    minContextTokens?: number;
    measuredCapacityTokens?: number;
  } = {},
): number {
  if (!executor || executor.role !== "executor")
    throw new Error("Executor capability check requires an executor identity");
  packetText(executor.sessionId, "executor sessionId", 200);
  packetText(executor.modelId, "executor modelId", 300);
  if (executor.healthy !== true)
    throw new Error(
      `Executor model ${executor.modelId} health is not confirmed, dispatch fails closed`,
    );
  if (requirements.requiresTools && executor.toolUse !== true)
    throw new Error(
      `Executor model ${executor.modelId} tool-use capability is missing or unknown, dispatch fails closed`,
    );
  if (requirements.requiresVision && executor.imageInput !== true)
    throw new Error(
      `Executor model ${executor.modelId} image-input capability is missing or unknown, dispatch fails closed`,
    );
  const floor =
    requirements.minContextTokens ?? DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS;
  if (!Number.isSafeInteger(floor) || floor < 1)
    throw new Error("Executor minContextTokens must be a positive integer");
  const estimated = requirements.estimatedInputTokens ?? 0;
  const reserve = requirements.outputReserveTokens ?? 0;
  if (
    !validNonNegative(estimated) ||
    !validNonNegative(reserve) ||
    (requirements.measuredCapacityTokens !== undefined &&
      !validNonNegative(requirements.measuredCapacityTokens))
  )
    throw new Error("Executor token and capacity inputs must be non-negative");
  const required = Math.max(floor, estimated + reserve);
  if (
    executor.contextLength === undefined ||
    !Number.isFinite(executor.contextLength) ||
    executor.contextLength <= 0
  )
    throw new Error(
      `Executor model ${executor.modelId} context length is unknown, dispatch fails closed`,
    );
  const effective = Math.min(
    executor.contextLength,
    requirements.measuredCapacityTokens ?? executor.contextLength,
  );
  if (effective < required)
    throw new Error(
      `Executor model ${executor.modelId} effective context ${effective} is below required ${required} (floor ${floor}, capped by trained max and measured capacity); queue or choose another model, no dispatch`,
    );
  return effective;
}

export function buildExecutorPacket(
  input: ExecutorPacketInput,
): ExecutorPacket {
  const minContextTokens =
    input.minContextTokens ?? DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS;
  const effectiveContextTokens = assertExecutorCapability(input.executor, {
    minContextTokens,
    measuredCapacityTokens: input.measuredCapacityTokens,
  });
  const runId = packetText(input.ledger?.runId, "ledger runId", 200);
  const planId = packetText(input.ledger?.planId, "ledger planId", 200);
  if (
    !Number.isSafeInteger(input.ledger?.planVersion) ||
    input.ledger.planVersion < 1
  )
    throw new Error("Executor packet ledger planVersion must be positive");
  const filesInScope = packetList(
    input.task?.filesInScope,
    "filesInScope",
    40,
    300,
  );
  for (const file of filesInScope) {
    if (file.startsWith("/") || file.split("/").includes(".."))
      throw new Error(
        `Executor packet file must stay workspace relative: ${file}`,
      );
  }
  const dependencyArtifacts = (input.dependencyArtifacts ?? []).map(
    (artifact) => {
      if (!Array.isArray(artifact?.evidence) || artifact.evidence.length > 32)
        throw new Error("Executor packet dependency evidence is unbounded");
      return {
        taskId: packetText(artifact.taskId, "dependency taskId", 200),
        summary: packetText(artifact.summary, "dependency summary", 2000),
        evidence: artifact.evidence.map((item) => {
          if (item?.verified !== true)
            throw new Error(
              "Executor packet dependency artifacts must be verified",
            );
          const path =
            item.path === undefined
              ? undefined
              : packetText(item.path, "evidence path", 300);
          if (path && (path.startsWith("/") || path.split("/").includes("..")))
            throw new Error(
              `Executor packet evidence path must stay workspace relative: ${path}`,
            );
          if (
            item.line !== undefined &&
            (!Number.isSafeInteger(item.line) || item.line < 1)
          )
            throw new Error("Executor packet evidence line must be positive");
          return {
            ...(path ? { path } : {}),
            ...(item.line !== undefined ? { line: item.line } : {}),
            observation: packetText(
              item.observation,
              "evidence observation",
              1000,
            ),
            verified: true as const,
          };
        }),
      };
    },
  );
  if (dependencyArtifacts.length > 16)
    throw new Error("Executor packet dependency artifacts exceed 16 items");
  const task = {
    id: packetText(input.task?.id, "task id", 200),
    objective: packetText(input.task?.objective, "task objective", 2000),
    ...(input.task?.context
      ? { context: packetText(input.task.context, "task context", 12000) }
      : {}),
    filesInScope,
    acceptanceCriteria: packetList(
      input.task?.acceptanceCriteria,
      "acceptanceCriteria",
      32,
      1000,
    ),
    requiredCapabilities: packetList(
      input.task?.requiredCapabilities,
      "requiredCapabilities",
      32,
      200,
    ),
    dependencies: packetList(input.task?.dependencies, "dependencies", 32, 200),
  };
  if (task.acceptanceCriteria.length === 0)
    throw new Error("Executor packet requires acceptance criteria");
  const scope = {
    approvedObjective: packetText(
      input.approvedObjective,
      "approvedObjective",
      2000,
    ),
    task,
    architectureDecisions: packetList(
      input.architectureDecisions,
      "architectureDecisions",
      32,
      1000,
    ),
    constraints: packetList(input.constraints, "constraints", 32, 1000),
    dependencyArtifacts,
  };
  const packet: ExecutorPacket = {
    packetVersion: 1,
    ledger: { runId, planId, planVersion: input.ledger.planVersion },
    ...scope,
    ...(input.repair
      ? {
          repair: {
            errors: packetList(input.repair.errors, "repair errors", 16, 1000),
          },
        }
      : {}),
    modelContext: {
      executorModelId: input.executor.modelId,
      executorSessionId: input.executor.sessionId,
      minContextTokens,
      effectiveContextTokens,
    },
    scopeHash: scopeHashOf(scope),
  };
  return deepFreeze(packet);
}

export interface RoleUsage {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  wallMs: number;
  costUsd?: number;
}

export interface RoleAccountingBucket {
  role: PlannerExecutorRole;
  sessionId: string;
  modelId: string;
  usage: RoleUsage;
}

export interface RoleAccounting {
  planner: RoleAccountingBucket;
  executor: RoleAccountingBucket;
}

function checkedUsage(usage: Partial<RoleUsage> | undefined): RoleUsage {
  const fields = [
    "inputTokens",
    "outputTokens",
    "toolCalls",
    "wallMs",
  ] as const;
  const checked = {} as RoleUsage;
  for (const field of fields) {
    const value = usage?.[field] ?? 0;
    if (!validNonNegative(value))
      throw new Error(`Role usage ${field} must be non-negative`);
    checked[field] = value;
  }
  if (usage?.costUsd !== undefined) {
    if (!validNonNegative(usage.costUsd))
      throw new Error("Role usage costUsd must be non-negative");
    checked.costUsd = usage.costUsd;
  }
  return checked;
}

function usageCost(
  identity: RoleModelIdentity,
  usage: RoleUsage,
): number | undefined {
  if (usage.costUsd !== undefined) return usage.costUsd;
  const pricing = identity.pricing;
  if (
    !validNonNegative(pricing?.inputPerMillion) ||
    !validNonNegative(pricing?.outputPerMillion)
  )
    return undefined;
  return (
    (usage.inputTokens * (pricing?.inputPerMillion ?? 0) +
      usage.outputTokens * (pricing?.outputPerMillion ?? 0)) /
    1_000_000
  );
}

function bucket(
  identity: RoleModelIdentity,
  usage: Partial<RoleUsage> | undefined,
): RoleAccountingBucket {
  const checked = checkedUsage(usage);
  const costUsd = usageCost(identity, checked);
  return {
    role: identity.role,
    sessionId: identity.sessionId,
    modelId: identity.modelId,
    usage: { ...checked, ...(costUsd !== undefined ? { costUsd } : {}) },
  };
}

export function createRoleAccounting(
  planner: RoleModelIdentity,
  executor: RoleModelIdentity,
  plannerUsage?: Partial<RoleUsage>,
  executorUsage?: Partial<RoleUsage>,
): RoleAccounting {
  if (planner.role !== "planner" || executor.role !== "executor")
    throw new Error("Role accounting requires planner and executor identities");
  if (!planner.sessionId.trim() || planner.sessionId === executor.sessionId)
    throw new Error("Planner and executor sessions must be distinct");
  return {
    planner: bucket(planner, plannerUsage),
    executor: bucket(executor, executorUsage),
  };
}

export function recordRoleUsage(
  accounting: RoleAccounting,
  identity: RoleModelIdentity,
  usage: Partial<RoleUsage>,
): RoleAccounting {
  const current = accounting[identity.role];
  if (
    current.sessionId !== identity.sessionId ||
    current.modelId !== identity.modelId
  )
    throw new Error(
      `Role accounting identity mismatch for ${identity.role}, usage was not recorded`,
    );
  const added = checkedUsage(usage);
  const addedCost = usageCost(identity, added);
  const costUsd =
    current.usage.costUsd !== undefined && addedCost !== undefined
      ? current.usage.costUsd + addedCost
      : undefined;
  const next: RoleAccountingBucket = {
    ...current,
    usage: {
      inputTokens: current.usage.inputTokens + added.inputTokens,
      outputTokens: current.usage.outputTokens + added.outputTokens,
      toolCalls: current.usage.toolCalls + added.toolCalls,
      wallMs: current.usage.wallMs + added.wallMs,
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
  };
  return { ...accounting, [identity.role]: next };
}
