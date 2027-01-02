import {
  assertExecutorCapability,
  CloudApprovalRequest,
  createRoleAccounting,
  DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS,
  PlannerExecutorRole,
  RoleAccounting,
  RoleModelIdentity,
  RoleUsage,
  explainRoutingDecision,
  routeModel,
  RoutableModel,
  RoutingDecision,
  RoutingRequirements,
  RoutingTrace,
} from "../internal/llm/modelRouter";
import { modelSelectionKey } from "../internal/llm/modelSelection";
import { LLMConfigurationStatuses } from "../internal/llm/constants";
import { resolveModelOrigin } from "../internal/llm/modelOrigin";
import { globalInferenceRegistry } from "../internal/subagents/multiMachineInference";
import { providerPriorityRank } from "../internal/llm/modelKind";

import { ChatMessage, ContinueConfig, IDE, ILLM } from "..";
import { withChatModel } from "./selectedModels";

/**
 * Origin from the canonical shared classifier. Provider identity is not
 * used to infer locality or execution origin.
 */
export function modelOrigin(model: ILLM): RoutableModel["origin"] {
  return resolveModelOrigin(model);
}

function knownContextLength(model: ILLM): number | undefined {
  // BaseLLM.contextLength falls back to a default when unknown, which
  // would invent capacity. knownContextLength keeps unknown unknown
  // so routing fails closed.
  if ("knownContextLength" in model) {
    return model.knownContextLength;
  }
  const raw = (model as { _contextLength?: number })._contextLength;
  if (raw !== undefined || "_contextLength" in model) {
    return raw;
  }
  return model.contextLength;
}

function modelHealthy(model: ILLM): boolean | undefined {
  try {
    return model.getConfigurationStatus() === LLMConfigurationStatuses.VALID;
  } catch {
    return undefined;
  }
}

/**
 * Map one configured chat model into the router contract using only
 * existing metadata: selection identity, explicit or provider-probed
 * capabilities, known context length, configuration health, and
 * origin. Capability support is never inferred from the model name,
 * so missing tool or vision metadata stays undefined and fails
 * closed when a request requires it. Tier and pricing come only
 * from explicit routing metadata in model config, never from model
 * or provider names, and stay undefined when not supplied.
 */
export function toRoutableModel(model: ILLM): RoutableModel {
  const id = modelSelectionKey(model);
  const snapshot = globalInferenceRegistry.snapshot();
  const endpoint = snapshot.endpoints.find((e) =>
    e.models.some((m) => m.selectionId === id),
  );
  const route = globalInferenceRegistry.route({
    priority: "interactive",
    idempotent: true,
    selectionId: id,
  });
  return {
    id,
    origin: modelOrigin(model),
    contextLength: knownContextLength(model),
    capabilities: {
      toolUse: model.capabilities?.tools,
      imageInput: model.capabilities?.uploadImage,
    },
    tier: model.routing?.tier,
    pricing: model.routing?.pricing,
    // Unknown configuration health is not proof of eligibility. SSH
    // models are live discovery only: disconnect purges them from
    // config and the registry, so no connected endpoint is ineligible.
    // Snapshot age alone is not disconnect for an idle machine.
    healthy:
      modelHealthy(model) === true &&
      (modelOrigin(model) === "ssh"
        ? Boolean(
            endpoint &&
            endpoint.connected &&
            endpoint.healthy &&
            !endpoint.identityConflict,
          )
        : !endpoint || (endpoint.connected && endpoint.healthy)),
    inferenceScore: route?.score,
    providerRank: providerPriorityRank(
      model.providerName,
      model.apiBase,
      model.origin,
      model.originName,
    ),
  };
}

function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

export function routingRequirementsForChat(input: {
  messages: ChatMessage[];
  tools?: unknown[];
  maxTokens?: number;
  taskType?: RoutingRequirements["taskType"];
  risk?: RoutingRequirements["risk"];
  advisoryTier?: RoutingRequirements["advisoryTier"];
  advisoryScore?: number;
}): RoutingRequirements {
  const textChars = input.messages.reduce(
    (sum, message) => sum + messageText(message).length,
    0,
  );
  const imageCount = input.messages.reduce(
    (sum, message) =>
      sum +
      (Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "imageUrl").length
        : 0),
    0,
  );
  const toolChars = input.tools?.length
    ? JSON.stringify(input.tools).length
    : 0;
  return {
    requiresTools: !!input.tools?.length,
    requiresVision: imageCount > 0,
    // Deterministic size estimate only. Exact tokenization is
    // model-specific and happens later in context assembly.
    estimatedInputTokens:
      Math.ceil((textChars + toolChars) / 4) + imageCount * 1024,
    outputReserveTokens: input.maxTokens ?? 4096,
    taskType: input.taskType,
    risk: input.risk,
    advisoryTier: input.advisoryTier,
    advisoryScore: input.advisoryScore,
  };
}

export interface RoutedChatSelection {
  config: ContinueConfig;
  decision?: RoutingDecision;
  /** Bounded decision trace, present only when routing and trace are on. */
  trace?: RoutingTrace;
  /** Concise why-selected or why-excluded explanation for the run surface. */
  explanation?: string;
  /**
   * True when automatic routing changed the model away from the
   * configured default, or a denied cloud approval fell back. The
   * explanation is shown to the user only then, so normal explicit
   * or pinned selection stays quiet.
   */
  showExplanation?: boolean;
}

function mergedRequirementsFor(
  config: ContinueConfig,
  requirements: RoutingRequirements,
): RoutingRequirements {
  const policy = config.experimental?.modelRouting ?? {};
  return {
    ...requirements,
    preferredTier: requirements.preferredTier ?? policy.preferredTier,
    taskType: requirements.taskType ?? policy.taskType,
    risk: requirements.risk ?? policy.risk,
    allowedOrigins: requirements.allowedOrigins ?? policy.allowedOrigins,
    allowLegacyFallback:
      requirements.allowLegacyFallback ?? policy.allowLegacyProviderFallback,
    maxCost: requirements.maxCost ?? policy.maxCost,
    maxPricingAgeDays:
      requirements.maxPricingAgeDays ?? policy.maxPricingAgeDays,
    pricingReferenceTime:
      requirements.pricingReferenceTime ??
      (policy.maxPricingAgeDays !== undefined
        ? new Date().toISOString()
        : undefined),
  };
}

/**
 * The chat model selection seam used by llm/streamChat and
 * llm/compileChat.
 *
 * Flag off: existing behavior exactly, the pinned run modelKey wins
 * through withChatModel, otherwise the configured selected model.
 *
 * Flag on: the pinned run modelKey is an explicit per-run selection
 * and retains precedence, validated fail-closed by the router
 * instead of being silently substituted. Without a pinned key,
 * automatic routing chooses among the configured chat models and
 * the decision changes the model that actually executes. No
 * eligible model, or a cloud model that still needs approval, is an
 * actionable error rather than an ineligible fallback.
 */
export function selectRoutedChatConfig(
  config: ContinueConfig,
  pinnedModelKey: string | undefined,
  requirements: RoutingRequirements,
): RoutedChatSelection {
  if (!config.experimental?.enableModelRouting) {
    return { config: withChatModel(config, pinnedModelKey) };
  }

  const models = config.modelsByRole.chat;
  const mergedRequirements = mergedRequirementsFor(config, requirements);
  const decision = routeModel({
    enabled: true,
    models: models.map(toRoutableModel),
    pinnedModelId: pinnedModelKey,
    defaultModelId: config.selectedModelByRole.chat
      ? modelSelectionKey(config.selectedModelByRole.chat)
      : undefined,
    requirements: mergedRequirements,
  });

  if (decision.status !== "selected" || !decision.modelId) {
    throw new Error(
      config.experimental?.enableModelRoutingTrace === false
        ? `Model routing: ${decision.reason}`
        : explainRoutingDecision(decision),
    );
  }

  const chat = models.find(
    (model) => modelSelectionKey(model) === decision.modelId,
  );
  if (!chat) {
    throw new Error(
      `Model routing: selected model "${decision.modelId}" is no longer configured.`,
    );
  }
  const traceEnabled = config.experimental?.enableModelRoutingTrace !== false;
  const defaultKey = config.selectedModelByRole.chat
    ? modelSelectionKey(config.selectedModelByRole.chat)
    : undefined;
  return {
    config: {
      ...config,
      selectedModelByRole: { ...config.selectedModelByRole, chat },
    },
    decision,
    trace: traceEnabled ? decision.trace : undefined,
    explanation: traceEnabled ? explainRoutingDecision(decision) : undefined,
    showExplanation:
      traceEnabled &&
      decision.source === "automatic" &&
      (decision.modelId !== defaultKey ||
        decision.trace.approvalState === "denied"),
  };
}

/**
 * Emit the bounded routing trace to the backend log (Logs surface)
 * and, only when automatic routing changed the model or fell back
 * after a denied approval, show the concise explanation as an info
 * toast at the run surface. No new dashboard, no prompt content, no
 * credentials in the trace. Flag off or trace off: silent no-op, so
 * neighboring chat behavior is unchanged.
 */
export function reportRoutingSelection(
  selection: RoutedChatSelection,
  ide: IDE,
): void {
  if (!selection.trace) {
    return;
  }
  console.info(`[model-routing] ${JSON.stringify(selection.trace)}`);
  if (selection.showExplanation && selection.explanation) {
    void ide.showToast("info", selection.explanation);
  }
}

export type CloudApprovalHandler = (
  request: CloudApprovalRequest,
) => Promise<boolean>;

/**
 * Approval-aware selection. When routing picks a paid or
 * unknown-origin model, the handler is asked with the model, origin,
 * reason, and cost class. Approval reroutes with approval recorded
 * and must select the same model, never a different paid model.
 * Denial, timeout, or handler failure reroutes as denied, which
 * falls back to an eligible local or SSH model or blocks with the
 * denial reason. No silent cloud or paid escalation.
 */
export async function selectRoutedChatConfigWithApproval(
  config: ContinueConfig,
  pinnedModelKey: string | undefined,
  requirements: RoutingRequirements,
  requestApproval: CloudApprovalHandler,
): Promise<RoutedChatSelection> {
  if (!config.experimental?.enableModelRouting) {
    return selectRoutedChatConfig(config, pinnedModelKey, requirements);
  }
  let first: RoutedChatSelection;
  try {
    first = selectRoutedChatConfig(config, pinnedModelKey, requirements);
    return first;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      !message.includes("approval required before use") &&
      !message.includes("requires approval before use")
    ) {
      throw error;
    }
  }
  // Recompute the decision to recover the typed approval request.
  const models = config.modelsByRole.chat;
  const decision = routeModel({
    enabled: true,
    models: models.map(toRoutableModel),
    pinnedModelId: pinnedModelKey,
    defaultModelId: config.selectedModelByRole.chat
      ? modelSelectionKey(config.selectedModelByRole.chat)
      : undefined,
    requirements: mergedRequirementsFor(config, requirements),
  });
  if (decision.status !== "approval-required" || !decision.approvalRequest) {
    throw new Error(`Model routing: ${decision.reason}`);
  }
  let approved = false;
  try {
    approved = await requestApproval(decision.approvalRequest);
  } catch {
    approved = false;
  }
  const settled = selectRoutedChatConfig(config, pinnedModelKey, {
    ...requirements,
    cloudApproval: approved ? "approved" : "denied",
  });
  if (approved && settled.decision?.modelId !== decision.modelId) {
    throw new Error(
      "Model routing: approved model changed after approval, no substitute was selected.",
    );
  }
  return settled;
}

/** Human-readable approval prompt naming model, origin, reason, cost. */
export function cloudApprovalPrompt(request: CloudApprovalRequest): string {
  const cost =
    request.estimatedCost !== undefined
      ? ` Estimated cost ${request.estimatedCost.toFixed(4)}` +
        (request.pricingSource
          ? ` from ${request.pricingSource}` +
            (request.pricingAsOf ? ` as of ${request.pricingAsOf}` : "")
          : "") +
        "."
      : " Cost is unknown, no pricing metadata was supplied.";
  return (
    `Model routing wants to use ${request.modelId} ` +
    `(origin ${request.origin}, cost class ${request.costClass}). ` +
    `${request.reason}.${cost} Allow this remote or paid model for this request?`
  );
}

export interface PlannerExecutorRoutingInput {
  plannerSessionId: string;
  executorSessionId: string;
  plannerPinnedModelKey?: string;
  executorPinnedModelKey?: string;
  plannerRequirements: RoutingRequirements;
  executorRequirements: RoutingRequirements;
  fallback?: "fail-closed" | "automatic";
  minContextTokens?: number;
  measuredCapacityTokens?: { planner?: number; executor?: number };
  plannerUsage?: Partial<RoleUsage>;
}

export interface PlannerExecutorRouting {
  planner: RoleModelIdentity;
  executor: RoleModelIdentity;
  plannerConfig: ContinueConfig;
  executorConfig: ContinueConfig;
  accounting: RoleAccounting;
}

function roleIdentity(
  role: PlannerExecutorRole,
  sessionId: string,
  selection: RoutedChatSelection,
  pinnedModelKey: string | undefined,
  fallbackFromModelId: string | undefined,
): RoleModelIdentity {
  const model = selection.config.selectedModelByRole.chat;
  if (!model) throw new Error(`Model routing: no ${role} model selected`);
  const routable = toRoutableModel(model);
  return {
    role,
    sessionId,
    modelId: routable.id,
    origin: routable.origin,
    contextLength: routable.contextLength,
    toolUse: routable.capabilities?.toolUse,
    imageInput: routable.capabilities?.imageInput,
    healthy: routable.healthy,
    pricing: routable.pricing,
    source:
      selection.decision?.source ?? (pinnedModelKey ? "pinned" : "default"),
    ...(fallbackFromModelId ? { fallbackFromModelId } : {}),
  };
}

export function selectPlannerExecutorRouting(
  config: ContinueConfig,
  input: PlannerExecutorRoutingInput,
): PlannerExecutorRouting {
  if (
    !input.plannerSessionId.trim() ||
    !input.executorSessionId.trim() ||
    input.plannerSessionId === input.executorSessionId
  )
    throw new Error("Planner and executor sessions must be distinct");
  const floor = input.minContextTokens ?? DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS;
  const executorRequired = Math.max(
    floor,
    input.executorRequirements.estimatedInputTokens +
      input.executorRequirements.outputReserveTokens,
  );
  if (
    input.measuredCapacityTokens?.executor !== undefined &&
    input.measuredCapacityTokens.executor < executorRequired
  )
    throw new Error(
      `Executor measured capacity ${input.measuredCapacityTokens.executor} is below required ${executorRequired}; queue visibly or choose another model, no dispatch`,
    );
  const requirementsFor = (role: PlannerExecutorRole): RoutingRequirements =>
    role === "executor"
      ? {
          ...input.executorRequirements,
          estimatedInputTokens: Math.max(
            input.executorRequirements.estimatedInputTokens,
            executorRequired - input.executorRequirements.outputReserveTokens,
          ),
        }
      : input.plannerRequirements;
  const selectRole = (
    role: PlannerExecutorRole,
    sessionId: string,
    pinnedModelKey: string | undefined,
  ): { identity: RoleModelIdentity; selection: RoutedChatSelection } => {
    const requirements = requirementsFor(role);
    const pinnedKnown =
      !pinnedModelKey ||
      config.modelsByRole.chat.some(
        (model) => modelSelectionKey(model) === pinnedModelKey,
      );
    try {
      if (!pinnedKnown)
        throw new Error(
          `Model routing: pinned model ${pinnedModelKey} is unavailable. Choose another model; no substitute was selected.`,
        );
      const selection = selectRoutedChatConfig(
        config,
        pinnedModelKey,
        requirements,
      );
      return {
        selection,
        identity: roleIdentity(
          role,
          sessionId,
          selection,
          pinnedModelKey,
          undefined,
        ),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const classifiedUnavailableOrIneligible =
        (message.includes("is unavailable") ||
          message.includes("is no longer configured") ||
          message.includes("cannot meet requirements:")) &&
        !/approval|malformed|invalid|cannot verify/i.test(message);
      if (
        input.fallback !== "automatic" ||
        !pinnedModelKey ||
        !classifiedUnavailableOrIneligible
      )
        throw error;
      const selection = selectRoutedChatConfig(config, undefined, requirements);
      const identity = roleIdentity(
        role,
        sessionId,
        selection,
        undefined,
        pinnedModelKey,
      );
      if (identity.modelId === pinnedModelKey) throw error;
      return { selection, identity };
    }
  };
  const planner = selectRole(
    "planner",
    input.plannerSessionId,
    input.plannerPinnedModelKey,
  );
  const executor = selectRole(
    "executor",
    input.executorSessionId,
    input.executorPinnedModelKey,
  );
  assertExecutorCapability(executor.identity, {
    requiresTools: input.executorRequirements.requiresTools,
    requiresVision: input.executorRequirements.requiresVision,
    estimatedInputTokens: input.executorRequirements.estimatedInputTokens,
    outputReserveTokens: input.executorRequirements.outputReserveTokens,
    minContextTokens: floor,
    measuredCapacityTokens: input.measuredCapacityTokens?.executor,
  });
  if (
    input.plannerRequirements.requiresTools &&
    planner.identity.toolUse !== true
  )
    throw new Error(
      `Planner model ${planner.identity.modelId} tool-use capability is missing or unknown, dispatch fails closed`,
    );
  if (planner.identity.healthy !== true)
    throw new Error(
      `Planner model ${planner.identity.modelId} health is not confirmed, dispatch fails closed`,
    );
  if (
    input.plannerRequirements.requiresVision &&
    planner.identity.imageInput !== true
  )
    throw new Error(
      `Planner model ${planner.identity.modelId} image-input capability is missing or unknown, dispatch fails closed`,
    );
  return {
    planner: planner.identity,
    executor: executor.identity,
    plannerConfig: planner.selection.config,
    executorConfig: executor.selection.config,
    accounting: createRoleAccounting(
      planner.identity,
      executor.identity,
      input.plannerUsage,
    ),
  };
}

export async function selectPlannerExecutorRoutingWithApproval(
  config: ContinueConfig,
  input: PlannerExecutorRoutingInput,
  requestApproval: CloudApprovalHandler,
): Promise<PlannerExecutorRouting> {
  if (
    !input.plannerSessionId.trim() ||
    !input.executorSessionId.trim() ||
    input.plannerSessionId === input.executorSessionId
  )
    throw new Error("Planner and executor sessions must be distinct");
  const floor = input.minContextTokens ?? DEFAULT_EXECUTOR_MIN_CONTEXT_TOKENS;
  const executorRequired = Math.max(
    floor,
    input.executorRequirements.estimatedInputTokens +
      input.executorRequirements.outputReserveTokens,
  );
  if (
    input.measuredCapacityTokens?.executor !== undefined &&
    input.measuredCapacityTokens.executor < executorRequired
  )
    throw new Error(
      `Executor measured capacity ${input.measuredCapacityTokens.executor} is below required ${executorRequired}; queue visibly or choose another model, no dispatch`,
    );
  const selectRole = async (
    role: PlannerExecutorRole,
    sessionId: string,
    pinnedModelKey: string | undefined,
    requirements: RoutingRequirements,
  ) => {
    const pinnedKnown =
      !pinnedModelKey ||
      config.modelsByRole.chat.some(
        (model) => modelSelectionKey(model) === pinnedModelKey,
      );
    try {
      if (!pinnedKnown)
        throw new Error(
          `Model routing: pinned model ${pinnedModelKey} is unavailable. Choose another model; no substitute was selected.`,
        );
      const selection = await selectRoutedChatConfigWithApproval(
        config,
        pinnedModelKey,
        requirements,
        requestApproval,
      );
      return {
        selection,
        identity: roleIdentity(
          role,
          sessionId,
          selection,
          pinnedModelKey,
          undefined,
        ),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const classified =
        (message.includes("is unavailable") ||
          message.includes("is no longer configured") ||
          message.includes("cannot meet requirements:")) &&
        !/approval|malformed|invalid|cannot verify/i.test(message);
      if (input.fallback !== "automatic" || !pinnedModelKey || !classified)
        throw error;
      const selection = await selectRoutedChatConfigWithApproval(
        config,
        undefined,
        requirements,
        requestApproval,
      );
      const identity = roleIdentity(
        role,
        sessionId,
        selection,
        undefined,
        pinnedModelKey,
      );
      if (identity.modelId === pinnedModelKey) throw error;
      return { selection, identity };
    }
  };
  const planner = await selectRole(
    "planner",
    input.plannerSessionId,
    input.plannerPinnedModelKey,
    input.plannerRequirements,
  );
  const executor = await selectRole(
    "executor",
    input.executorSessionId,
    input.executorPinnedModelKey,
    {
      ...input.executorRequirements,
      estimatedInputTokens: Math.max(
        input.executorRequirements.estimatedInputTokens,
        executorRequired - input.executorRequirements.outputReserveTokens,
      ),
    },
  );
  assertExecutorCapability(executor.identity, {
    requiresTools: input.executorRequirements.requiresTools,
    requiresVision: input.executorRequirements.requiresVision,
    estimatedInputTokens: input.executorRequirements.estimatedInputTokens,
    outputReserveTokens: input.executorRequirements.outputReserveTokens,
    minContextTokens: floor,
    measuredCapacityTokens: input.measuredCapacityTokens?.executor,
  });
  if (
    input.plannerRequirements.requiresTools &&
    planner.identity.toolUse !== true
  )
    throw new Error(
      `Planner model ${planner.identity.modelId} tool-use capability is missing or unknown, dispatch fails closed`,
    );
  if (planner.identity.healthy !== true)
    throw new Error(
      `Planner model ${planner.identity.modelId} health is not confirmed, dispatch fails closed`,
    );
  if (
    input.plannerRequirements.requiresVision &&
    planner.identity.imageInput !== true
  )
    throw new Error(
      `Planner model ${planner.identity.modelId} image-input capability is missing or unknown, dispatch fails closed`,
    );
  return {
    planner: planner.identity,
    executor: executor.identity,
    plannerConfig: planner.selection.config,
    executorConfig: executor.selection.config,
    accounting: createRoleAccounting(
      planner.identity,
      executor.identity,
      input.plannerUsage,
    ),
  };
}

export interface PlannerInvocationResult {
  text: string;
  architectureDecisions: string[];
  constraints: string[];
  usage: Partial<RoleUsage>;
}

function boundedStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is string =>
        typeof item === "string" && item.trim().length > 0,
    )
    .slice(0, 16)
    .map((item) => item.trim().slice(0, 512));
}

export async function invokePlannerConfig(
  routing: PlannerExecutorRouting,
  input: { prompt: string; signal?: AbortSignal; maxTokens?: number },
): Promise<PlannerInvocationResult> {
  const llm = routing.plannerConfig.selectedModelByRole.chat;
  if (!llm)
    throw new Error(
      "Planner config has no selected chat model, dispatch fails closed",
    );
  const signal = input.signal ?? new AbortController().signal;
  let text = "";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const stream = llm.streamChat(
    [{ role: "user", content: input.prompt }],
    signal,
    {
      tools: [],
      affinitySessionId: routing.planner.sessionId,
      maxTokens: Math.max(64, Math.min(4096, input.maxTokens ?? 1024)),
    },
  );
  for await (const chunk of stream) {
    if (signal.aborted) throw new Error("Planner invocation cancelled");
    if (chunk.role === "assistant") text += messageText(chunk);
    const usage = (
      chunk as { usage?: { promptTokens?: number; completionTokens?: number } }
    ).usage;
    if (usage?.promptTokens !== undefined)
      inputTokens = Math.max(inputTokens ?? 0, usage.promptTokens);
    if (usage?.completionTokens !== undefined)
      outputTokens = Math.max(outputTokens ?? 0, usage.completionTokens);
    if (text.length > 65536)
      throw new Error(
        "Planner invocation output exceeds bound, dispatch fails closed",
      );
  }
  if (!text.trim())
    throw new Error(
      "Planner invocation returned no output, dispatch fails closed",
    );
  let decisions: string[] = [];
  let constraints: string[] = [];
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as Record<
        string,
        unknown
      >;
      decisions = boundedStringList(parsed.architectureDecisions);
      constraints = boundedStringList(parsed.constraints);
    } catch {
      decisions = [];
      constraints = [];
    }
  }
  return {
    text: text.slice(0, 65536),
    architectureDecisions: decisions,
    constraints,
    usage: {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
  };
}
