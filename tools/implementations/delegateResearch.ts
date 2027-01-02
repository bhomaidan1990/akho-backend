import { ContextItem, ILLM } from "../..";
import type {
  CloudApprovalRequest,
  RoutingRequirements,
} from "../../internal/llm/modelRouter";
import { modelSelectionKey } from "../../internal/llm/modelSelection";
import {
  prepareDecompositionPlan,
  validateDecompositionPlan,
} from "../../internal/subagents/decompositionPlan";
import {
  condenseWorkerEvents,
  renderCondensedContext,
} from "../../modules/context/backlogEvaluation";
import { appendSessionLog } from "../../util/sessionLog";
import { deriveOrchestrationAvailability } from "../../internal/subagents/orchestrationAvailability";
import {
  ApprovalState,
  assessVerificationFailure,
  decideApproval,
  RepairHistoryEntry,
  RepairReplanState,
  replanApprovalPrompt,
  validateReplanProposal,
} from "../../internal/subagents/repairReplan";
import type { SubtaskExecutionRecord } from "../../internal/subagents/sequentialExecution";
import {
  parseCheckRecords,
  VerificationReport,
  verifyDeterministically,
} from "../../internal/subagents/verification";
import {
  capTotalResults,
  clampMaxWorkers,
  deriveAttemptId,
  deriveRepairAttemptId,
  emptyWorkerResult,
  workerFleetProvenance,
  WorkerRunSnapshot,
  WorkerRoutingTrace,
  WorkerSchedulingState,
  WorkerSnapshot,
  WorkerStatus,
} from "../../internal/subagents/workerResult";
import {
  endpointKindRank,
  globalInferenceRegistry,
  providerEndpointId,
} from "../../internal/subagents/multiMachineInference";
import {
  isLegacyProvider,
  isPreferredProvider,
  providerPriorityRank,
} from "../../internal/llm/modelKind";
import { readFleetBlockers } from "../../subagents/fleetBlockers";
import { LLMConfigurationStatuses } from "../../internal/llm/constants";

import {
  fleetContextForModel,
  fleetMachineForModel,
  modelLocation,
  registerOrchestrator,
  SubagentOrchestrator,
  WORKER_MAX_OUTPUT_TOKENS,
  WorkerTask,
} from "../../subagents/orchestrator";
import {
  buildSubtaskPrompt,
  createPhaseASubtaskRunner,
  planActCaller,
  PhaseASubtaskModelAssignment,
} from "../../subagents/sequentialExecutor";
import { prefetchTaskEvidence } from "../../context/retrieval/taskEvidence.js";
import {
  journalDir,
  reconcileJournal,
  WorkerJournal,
} from "../../subagents/journal";
import {
  createLocalDelegationSubtaskRunner,
  findLocalSwarmEndpoint,
  findLocalSwarmToolCaller,
  isLocalDelegationEligible,
} from "../../subagents/localDelegationRunner";
import {
  allocateWorkerBudgets,
  normalizeObjectiveText,
} from "../../subagents/autoDelegation";
import {
  globalAdmissionManager,
  requirementFromSnapshot,
} from "../../internal/subagents/admission";

import { capacitySnapshotForModel } from "../../config/capacityTelemetry";
import {
  cloudApprovalPrompt,
  invokePlannerConfig,
  modelOrigin,
  selectPlannerExecutorRoutingWithApproval,
  selectRoutedChatConfigWithApproval,
  type PlannerExecutorRouting,
} from "../../config/chatModelRouting";
import {
  PlanExecutionService as ModulePlanExecutionService,
  type PlanActCallerInput,
} from "../../modules/orchestration/planAct";
import { runProductionPhaseWorkflow } from "../../modules/orchestration/phaseWorkflowEntrypoint";
import {
  createMemoryArtifactStore,
  issueDelegationGrant,
} from "../../modules/orchestration/workerIsolation";
import {
  asyncRunRegistry,
  AsyncRunRef,
  claimDispatch,
  durableClaimKey,
  resolveDispatchClaim,
} from "../../subagents/registry";
import {
  activeWorkerToolNames,
  createWorkerToolExecutor,
  isOutsideWorkspacePath,
  resolvesInsideWorkspace,
  workerPathEscapesWorkspace,
  workerToolDefinitions,
} from "../../subagents/toolExecutor";

import { ToolImpl } from ".";

/**
 * Phase A delegate_research tool (issue #418). The parent tool call
 * waits for the workers, like any other tool call, while workers run
 * in the background of the engine with inline status rows and
 * per-worker cancel. Results return as one typed JSON snapshot the
 * parent synthesizes from. Flag gating happens at tool advertisement
 * time in getConfigDependentToolDefinitions, and is rechecked here so
 * a stale tool list cannot start workers with the flag off.
 */
/**
 * Process-wide admission manager (issue #22): model pool and
 * global limits hold across concurrent plan runs, not just inside
 * one run. Reservations release on every terminal path in the
 * executor, so this never leaks capacity.
 */

export { fleetMachineForModel };

export function workerMinContextTokens(config: {
  experimental?: { workerCapacity?: { minContextTokens?: number } };
}): number {
  const value = config.experimental?.workerCapacity?.minContextTokens;
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : 32768;
}

export function measuredCapacityForModel(
  llm: ILLM,
  minContextTokens?: number,
): {
  slots?: number;
  score: number;
  allocatedTokens: number;
  resident: boolean;
  queueReason?: string;
} {
  const context = fleetContextForModel({
    llm,
    workerId: "placement",
    minContextTokens,
  });
  return {
    slots: context.evidence?.measuredSlots,
    score: context.evidence?.capacityScore ?? 0,
    allocatedTokens: context.allocatedTokens,
    resident: (context.evidence?.loadedContextTokens ?? 0) > 0,
    queueReason: context.queueReason,
  };
}

function fleetModelEligible(llm: ILLM, selected: ILLM): boolean {
  const origin = modelOrigin(llm);
  if (origin !== "local" && origin !== "ssh" && origin !== "remote")
    return false;
  if (
    origin === "ssh" &&
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(llm.originName?.trim() ?? "")
  ) {
    return false;
  }
  if (!llm.model?.trim() || llm.model === "AUTODETECT") return false;
  if (llm.unavailable) return false;
  const endpoint = globalInferenceRegistry
    .snapshot()
    .endpoints.find((entry) =>
      entry.models.some(
        (model) => model.selectionId === modelSelectionKey(llm),
      ),
    );
  if (
    endpoint &&
    (!endpoint.connected || !endpoint.healthy || endpoint.identityConflict)
  ) {
    return false;
  }
  // SSH models are live discovery only: disconnect purges them from
  // config and the registry, so no endpoint means never dispatchable.
  // Snapshot age alone is not disconnect: an idle connected machine
  // ages out of the freshness window while the coordinator streams,
  // and excluding it collapses placement onto the coordinator.
  if (origin === "ssh" && !endpoint) {
    return false;
  }
  if (llm === selected) return true;
  if (llm.capabilities?.tools === false) return false;
  try {
    return llm.getConfigurationStatus() === LLMConfigurationStatuses.VALID;
  } catch {
    return false;
  }
}

export function fleetPlacementModels(
  models: ILLM[],
  selected: ILLM,
  allowLegacyFallback = false,
): ILLM[] {
  const byKey = new Map<string, ILLM[]>();
  for (const llm of models) {
    const key = modelSelectionKey(llm);
    byKey.set(key, [...(byKey.get(key) ?? []), llm]);
  }
  const unique = [...byKey.values()].flatMap((group) => {
    if (group.length === 1) return group;
    const selectedInGroup = group.filter((llm) => llm === selected);
    return selectedInGroup.length === 1 ? selectedInGroup : [];
  });
  let eligible = unique.filter((llm) => fleetModelEligible(llm, selected));
  const preferredPresent =
    models.some((llm) => isPreferredProvider(llm.providerName)) ||
    globalInferenceRegistry
      .snapshot()
      .endpoints.some((e) => endpointKindRank(e.kind) === 0);
  if (
    preferredPresent &&
    !allowLegacyFallback &&
    !isLegacyProvider(selected.providerName)
  ) {
    eligible = eligible.filter((llm) => !isLegacyProvider(llm.providerName));
  }
  if (!eligible.includes(selected) && fleetModelEligible(selected, selected)) {
    eligible.push(selected);
  }
  return eligible;
}

function fleetModelContext(llm: ILLM): number | undefined {
  const known =
    llm.trainedContextLength ??
    llm.effectiveContextLength ??
    llm.knownContextLength ??
    undefined;
  return typeof known === "number" && Number.isFinite(known) && known > 0
    ? known
    : undefined;
}

export function autoFleetEnabled(args: {
  internalAutoFleet?: boolean;
  modelRoutingEnabled?: boolean;
  models: ILLM[];
  selected: ILLM;
  allowLegacyFallback?: boolean;
}): boolean {
  if (args.internalAutoFleet !== undefined) return args.internalAutoFleet;
  if (args.modelRoutingEnabled) return false;
  const machines = new Set(
    fleetPlacementModels(
      args.models,
      args.selected,
      args.allowLegacyFallback,
    ).map(fleetMachineForModel),
  );
  machines.delete("");
  return machines.size >= 2;
}

export function withGuiPlanAutoFleet<T extends { autoFleet?: boolean }>(
  toolName: string,
  args: Record<string, unknown>,
  internalOptions: T | undefined,
): T | { autoFleet: true } | undefined {
  if (toolName !== "delegate_research" || args.plan === undefined)
    return internalOptions;
  return { ...(internalOptions ?? {}), autoFleet: true };
}

export function buildActHandoff(args: {
  objective: string;
  maxChars: number;
  records: Array<{
    id: string;
    status: string;
    decisionReason?: string;
    result?: {
      summary?: string;
      findings?: Array<{
        claim: string;
        evidence?: Array<{
          path: string;
          line?: number;
          verified?: boolean;
          observation?: string;
        }>;
      }>;
      filesRead?: string[];
      blockers?: string[];
    };
    toolsCalled?: string[];
  }>;
}): string {
  const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
  const lines = [
    "Act handoff packet (fresh Act session, accumulated Plan evidence, untrusted worker output):",
    `Objective: ${oneLine(args.objective).slice(0, 200)}`,
  ];
  for (const record of args.records.filter((r) => r.status !== "completed")) {
    lines.push(
      `open/blocked: ${oneLine(record.id)} [${oneLine(record.status)}] ${(record.result?.blockers ?? []).map(oneLine).join("; ")}`,
    );
  }
  for (const record of args.records) {
    lines.push(
      `- ${oneLine(record.id)} [${oneLine(record.status)}] ${oneLine(record.result?.summary ?? "")}`,
    );
    if (record.result?.filesRead?.length)
      lines.push(
        `  filesRead: ${record.result.filesRead.map(oneLine).join(", ")}`,
      );
    if (record.toolsCalled?.length)
      lines.push(
        `  toolsCalled: ${record.toolsCalled.map(oneLine).join(", ")}`,
      );
    for (const finding of record.result?.findings ?? []) {
      lines.push(`  finding: ${oneLine(finding.claim).slice(0, 200)}`);
      for (const evidence of finding.evidence ?? []) {
        lines.push(
          `  evidence ${evidence.verified === true ? "verified" : "unverified"}: ${oneLine(evidence.path)}${evidence.line ? `:${evidence.line}` : ""} ${oneLine((evidence.observation ?? "").slice(0, 300))}`,
        );
      }
    }
    for (const blocker of record.result?.blockers ?? [])
      lines.push(`  blocker: ${oneLine(blocker)}`);
    if (record.decisionReason)
      lines.push(`  decision: ${oneLine(record.decisionReason)}`);
    const condensed = renderCondensedContext(
      condenseWorkerEvents(
        record.id,
        (record.result?.findings ?? []).flatMap((f) =>
          (f.evidence ?? [])
            .filter((e) => e.path?.trim() && f.claim?.trim())
            .map((e) => ({
              workerId: record.id,
              kind: "evidence" as const,
              text: f.claim,
              source: e.path + (e.line ? ":" + e.line : ""),
              verified: e.verified === true,
              observation: e.observation,
            })),
        ),
      ),
    );
    if (condensed)
      lines.push("  condensed: " + condensed.split("\n").join("; "));
    if (record.status !== "completed")
      lines.push(
        `  open: ${oneLine(record.id)} is ${oneLine(record.status)}, do not present as completed`,
      );
  }
  const text = lines.join("\n");
  const maxChars = Math.max(500, Math.floor(args.maxChars));
  if (text.length <= maxChars) return text;
  const marker = `\n[ACT HANDOFF TRUNCATED: ${text.length - maxChars} characters omitted to fit the effective Act window. Blocked and open items above remain authoritative.]`;
  const mandatory = (line: string, index: number) =>
    index < 2 ||
    line.startsWith("open/blocked:") ||
    line.includes("evidence verified:") ||
    line.trimStart().startsWith("open:");
  const kept = new Map<number, string>();
  let used = marker.length;
  lines.forEach((line, index) => {
    if (!mandatory(line, index)) return;
    const room = maxChars - used - 1;
    if (room <= 0) return;
    const value =
      line.length <= room ? line : line.slice(0, Math.min(room, 80));
    kept.set(index, value);
    used += value.length + 1;
  });
  lines.forEach((line, index) => {
    if (!kept.has(index) && used + line.length + 1 <= maxChars) {
      kept.set(index, line);
      used += line.length + 1;
    }
  });
  if (kept.size === 0)
    return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
  return lines.flatMap((_, index) => kept.get(index) ?? []).join("\n") + marker;
}

export function chooseFleetModel(args: {
  task: { budget: { contextTokens: number }; requiresVision?: boolean };
  models: ILLM[];
  selected: ILLM;
  assignedByMachine: ReadonlyMap<string, number>;
  capacityForMachine: (machine: string, llm: ILLM) => number;
  workerCount?: number;
  minContextTokens?: number;
  allowLegacyFallback?: boolean;
}): ILLM | undefined {
  const candidates = fleetPlacementModels(
    args.models,
    args.selected,
    args.allowLegacyFallback,
  );
  const byMachine = new Map<string, ILLM[]>();
  for (const llm of candidates) {
    const machine = fleetMachineForModel(llm);
    if (!machine) continue;
    const hardContext =
      llm.trainedContextLength ??
      llm.configuredContextLength ??
      llm.routing?.contextPerSlot;
    const floor = args.minContextTokens ?? 32768;
    // A hard trained/configured/per-slot window below the worker
    // floor cannot serve the full allocation, local or SSH. A loaded
    // or effective window below the floor can grow on request when
    // trained context supports it, so it stays eligible and measured
    // capacity queues it; allocation never shrinks.
    if (
      typeof hardContext === "number" &&
      Number.isFinite(hardContext) &&
      hardContext > 0 &&
      hardContext < floor
    ) {
      continue;
    }
    if (
      args.task.requiresVision &&
      llm !== args.selected &&
      llm.capabilities?.uploadImage !== true
    ) {
      continue;
    }
    byMachine.set(machine, [...(byMachine.get(machine) ?? []), llm]);
  }
  const ranked = [...byMachine.entries()]
    .map(([machine, models]) => {
      const sorted = [...models].sort((a, b) => {
        const measuredA = measuredCapacityForModel(a, args.minContextTokens);
        const measuredB = measuredCapacityForModel(b, args.minContextTokens);
        const residentRank = (llm: ILLM, measured: typeof measuredA) =>
          llm === args.selected || measured.resident ? 0 : 1;
        return (
          providerPriorityRank(
            a.providerName,
            a.apiBase,
            a.origin,
            a.originName,
          ) -
            providerPriorityRank(
              b.providerName,
              b.apiBase,
              b.origin,
              b.originName,
            ) ||
          residentRank(a, measuredA) - residentRank(b, measuredB) ||
          (measuredA.slots === 0 ? 1 : 0) - (measuredB.slots === 0 ? 1 : 0) ||
          measuredB.score - measuredA.score ||
          measuredB.allocatedTokens - measuredA.allocatedTokens ||
          (fleetModelContext(b) ?? 0) - (fleetModelContext(a) ?? 0) ||
          (a.title ?? a.model).localeCompare(b.title ?? b.model)
        );
      });
      const assigned = args.assignedByMachine.get(machine) ?? 0;
      const bestRank = providerPriorityRank(
        sorted[0].providerName,
        sorted[0].apiBase,
        sorted[0].origin,
        sorted[0].originName,
      );
      const bestRankModels = sorted.filter(
        (llm) =>
          providerPriorityRank(
            llm.providerName,
            llm.apiBase,
            llm.origin,
            llm.originName,
          ) === bestRank,
      );
      // Distinct unloaded models on one machine are not replicas:
      // while a resident instance can serve, round-robin stays on
      // resident instances instead of loading another model beside
      // them and failing on VRAM. Zero-slot models likewise never
      // add phantom capacity while a usable instance exists.
      const residentModels = bestRankModels.filter(
        (llm) => measuredCapacityForModel(llm, args.minContextTokens).resident,
      );
      const usableModels = (
        residentModels.length > 0 ? residentModels : bestRankModels
      ).filter(
        (llm) =>
          measuredCapacityForModel(llm, args.minContextTokens).slots !== 0,
      );
      const instances = usableModels.length > 0 ? usableModels : bestRankModels;
      const chosen = instances[assigned % instances.length];
      const measured = measuredCapacityForModel(chosen, args.minContextTokens);
      const capacity = Math.max(
        1,
        instances.reduce((sum, llm) => {
          const slots = measuredCapacityForModel(
            llm,
            args.minContextTokens,
          ).slots;
          return (
            sum +
            (slots === 0
              ? 0
              : Math.max(1, slots ?? args.capacityForMachine(machine, llm)))
          );
        }, 0),
      );
      return {
        machine,
        llm: chosen,
        load: assigned / capacity,
        assigned,
        capacity,
        providerRank: providerPriorityRank(
          sorted[0].providerName,
          sorted[0].apiBase,
          sorted[0].origin,
          sorted[0].originName,
        ),
        score: measured.score,
        slots: measured.slots,
      };
    })
    .sort((a, b) => {
      const selectedMachine = fleetMachineForModel(args.selected);
      const aZero = a.slots === 0 ? 1 : 0;
      const bZero = b.slots === 0 ? 1 : 0;
      const coordinatorRank = (entry: typeof a): number =>
        entry.machine === selectedMachine ? 1 : 0;
      // Load first uses idle slots; capacity and coordinator ties reserve synthesis headroom.
      return (
        aZero - bZero ||
        (args.workerCount === 1
          ? coordinatorRank(b) - coordinatorRank(a)
          : 0) ||
        a.load - b.load ||
        b.capacity - a.capacity ||
        a.providerRank - b.providerRank ||
        b.score - a.score ||
        coordinatorRank(a) - coordinatorRank(b) ||
        a.assigned - b.assigned ||
        a.machine.localeCompare(b.machine)
      );
    });
  return ranked[0]?.llm;
}

const PLACEMENT_BLOCKED_REASON =
  "No connected fleet endpoint can serve this worker: disconnected or stale SSH endpoints were excluded and no local model meets the worker context and capacity requirements. Worker blocked, no dispatch to a stale tunnel endpoint.";

function localFallbackModel(args: {
  task: { budget: { contextTokens: number } };
  models: ILLM[];
  selected: ILLM;
  assignedByMachine: ReadonlyMap<string, number>;
  capacityForMachine: (machine: string, llm: ILLM) => number;
  workerCount?: number;
  minContextTokens?: number;
  allowLegacyFallback?: boolean;
}): ILLM | undefined {
  return chooseFleetModel({
    ...args,
    models: args.models.filter((llm) => modelOrigin(llm) === "local"),
  });
}

export const delegateResearchImpl: ToolImpl = async (args, extras) => {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  if (!availability.researchWorkers.active) {
    throw new Error(
      `${availability.researchWorkers.explanation} No workers started.`,
    );
  }
  const waitForCompletion = extras.internalOptions?.waitForCompletion === true;
  const replanArg =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>).replan
      : undefined;
  if (replanArg !== undefined) {
    const replanInput =
      typeof replanArg === "string" ? safeParseJson(replanArg) : replanArg;
    return delegateReplanImpl(replanInput, extras);
  }
  const planArg =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>).plan
      : undefined;
  if (planArg !== undefined) {
    const planInput =
      typeof planArg === "string" ? safeParseJson(planArg) : planArg;
    const resume =
      (args as Record<string, unknown>).resume === true ||
      extras.internalOptions?.retryFailedWorkers === true;
    const rawRunId = (args as Record<string, unknown>).runId;
    const runId =
      typeof rawRunId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rawRunId)
        ? rawRunId
        : undefined;
    return delegatePlanImpl(planInput, extras, { resume, runId });
  }
  const tasks = parseDelegateTasks(args);
  if (tasks.length === 0) {
    throw new Error(
      "delegate_research requires at least one task with a title and a prompt.",
    );
  }
  const phaseC = extras.config.experimental?.enableSubagentsPhaseC === true;

  const launch = (
    attempt: number,
    parentRunRef?: string,
    onlyWorkerIds?: string[],
  ): { ref: AsyncRunRef; promise: Promise<unknown> } => {
    // Retry attempts relaunch only failed or interrupted workers,
    // preserving their original worker ids; completed workers and
    // their results stay in the previous attempt, never repeated.
    const allowedOrigins =
      extras.config.experimental?.modelRouting?.allowedOrigins;
    const fleetModels = allowedOrigins?.length
      ? extras.config.modelsByRole.chat.filter(
          (llm) =>
            llm === extras.llm ||
            allowedOrigins.includes(modelOrigin(llm) as never),
        )
      : extras.config.modelsByRole.chat;
    const autoFleet = autoFleetEnabled({
      internalAutoFleet: extras.internalOptions?.autoFleet,
      modelRoutingEnabled:
        extras.config.experimental?.enableModelRouting === true,
      models: fleetModels,
      selected: extras.llm,
      allowLegacyFallback:
        extras.config.experimental?.modelRouting?.allowLegacyProviderFallback,
    });
    const assignedByMachine = new Map<string, number>();
    const attemptTasks = tasks
      .map((task, index) => {
        const placement = {
          task: {
            budget: {
              contextTokens:
                Math.ceil(task.prompt.length / 4) + WORKER_MAX_OUTPUT_TOKENS,
            },
          },
          models: fleetModels,
          selected: extras.llm,
          allowLegacyFallback:
            extras.config.experimental?.modelRouting
              ?.allowLegacyProviderFallback,
          assignedByMachine,
          workerCount: tasks.length,
          minContextTokens: workerMinContextTokens(extras.config),
          capacityForMachine: (_machine: string, candidate: ILLM) =>
            capacitySnapshotForModel(candidate, extras.config, {
              explicitMaxWorkers:
                extras.config.experimental?.subagentsMaxWorkers,
            }).capacity,
        };
        const llm = autoFleet
          ? chooseFleetModel(placement)
          : modelOrigin(extras.llm) === "ssh" &&
              !fleetModelEligible(extras.llm, extras.llm)
            ? localFallbackModel(placement)
            : extras.llm;
        if (!llm) {
          throw new Error(PLACEMENT_BLOCKED_REASON);
        }
        const machine = fleetMachineForModel(llm);
        assignedByMachine.set(
          machine,
          (assignedByMachine.get(machine) ?? 0) + 1,
        );
        return {
          ...task,
          workerId: task.workerId ?? `w${index + 1}`,
          budgetTokens: Math.max(
            workerMinContextTokens(extras.config),
            Math.ceil(task.prompt.length / 4) + WORKER_MAX_OUTPUT_TOKENS,
          ),
          llm,
          capacitySnapshot: capacitySnapshotForModel(llm, extras.config, {
            explicitMaxWorkers: extras.config.experimental?.subagentsMaxWorkers,
          }),
        };
      })
      .filter(
        (task) => !onlyWorkerIds || onlyWorkerIds.includes(task.workerId),
      );
    const idempotencyKey =
      attempt === 1 && extras.sessionId && extras.toolCallId
        ? `${extras.sessionId}:${extras.toolCallId}`
        : undefined;
    let runId = "";
    let orchestrator: SubagentOrchestrator | undefined;
    let launchedRef: AsyncRunRef | undefined;
    // The registry reserves the idempotency key synchronously
    // before start() runs, so concurrent duplicate launches reuse
    // this execution and never create a second orchestrator.
    const ref = asyncRunRegistry.launch({
      idempotencyKey,
      requireDurableClaim: attempt === 1,
      workerIds: attemptTasks.map((task) => task.workerId),
      attempt,
      parentRunRef,
      parentSessionId: extras.sessionId,
      start: (reservedRef) => {
        launchedRef = reservedRef;
        const journal = phaseC ? new WorkerJournal() : undefined;
        orchestrator = new SubagentOrchestrator({
          llm: extras.llm,
          minContextTokens: workerMinContextTokens(extras.config),
          tools: workerToolDefinitions(
            activeWorkerToolNames(
              extras.sessionId,
              extras.config.tools?.map((tool) => tool.function.name),
            ),
          ),
          executeTool: createWorkerToolExecutor(extras),
          maxWorkers: clampMaxWorkers(
            extras.config.experimental?.subagentsMaxWorkers,
          ),
          capacitySnapshot: capacitySnapshotForModel(
            extras.llm,
            extras.config,
            {
              explicitMaxWorkers:
                extras.config.experimental?.subagentsMaxWorkers,
            },
          ),
          journal,
          attempt,
          verifyEvidenceFile: async (relativePath) => {
            if (isOutsideWorkspacePath(relativePath)) return undefined;
            try {
              const dirs = await extras.ide.getWorkspaceDirs();
              if (await workerPathEscapesWorkspace(relativePath, dirs)) {
                return undefined;
              }
              for (const dir of dirs) {
                try {
                  const uri = `${dir.replace(/\/$/, "")}/${relativePath}`;
                  const content = await extras.ide.readFile(uri);
                  return content.split("\n").length;
                } catch {
                  // Try the next workspace directory.
                }
              }
            } catch {
              return undefined;
            }
            return undefined;
          },
          onSnapshot: (snapshot) => {
            const firstSnapshot = !runId;
            runId = snapshot.runId;
            if (firstSnapshot && journal) {
              try {
                journal.append({
                  runId: snapshot.runId,
                  attempt,
                  type: "run_created",
                  payload: {
                    runRef: reservedRef.runRef,
                    titles: attemptTasks.map((task) => task.title),
                    workerIds: attemptTasks.map((task) => task.workerId),
                  },
                });
              } catch {
                // Degraded persistence is reported on the snapshot.
              }
            }
            asyncRunRegistry.update(reservedRef.runRef, snapshot);
            if (extras.toolCallId && extras.onPartialOutput) {
              extras.onPartialOutput({
                toolCallId: extras.toolCallId,
                contextItems: [snapshotItem(snapshot)],
              });
            }
          },
        });
        const unregister = registerOrchestrator(orchestrator);
        return orchestrator
          .startRun(attemptTasks, {
            sessionId: extras.sessionId,
            toolCallId: attempt === 1 ? extras.toolCallId : undefined,
            // Async workers are independent of the parent tool
            // call; blocking Phase A keeps parent cancellation.
            parentSignal:
              phaseC && !waitForCompletion ? undefined : extras.abortSignal,
          })
          .finally(() => unregister());
      },
      cancelWorker: (workerId) =>
        runId && orchestrator
          ? orchestrator.cancelWorker(runId, workerId)
          : false,
      relaunch: (retryWorkerIds) =>
        launch(attempt + 1, launchedRef?.runRef, retryWorkerIds).ref,
    });
    const promise = asyncRunRegistry.promiseFor(ref.runRef);
    if (!promise) {
      throw new Error("Async run registration failed.");
    }
    return { ref, promise };
  };

  const { ref, promise } = launch(1);
  if (phaseC && !waitForCompletion) {
    return [
      {
        name: "Delegate Research",
        description:
          "Workers launched asynchronously and continue independently. Call delegate_status with this runRef to inspect, cancel, or retry. Do not present running workers as completed.",
        content: JSON.stringify({ async: true, ref }),
      },
    ];
  }
  const snapshot = await promise;
  return [snapshotItem(snapshot)];
};

/**
 * Sequential decomposition plan path (issue #17, M2.S3). A plan
 * argument runs validated subtasks one at a time through the Phase
 * A loop. Planning flag off or an invalid plan starts zero workers
 * and returns a visible single-agent fallback notice, so ordinary
 * chat is never blocked. Inline rows show plan, worker, and
 * waiting or blocked dependency state through partial snapshots.
 */
interface DelegatePlanOptions {
  planVersion?: number;
  parentPlanVersion?: number;
  replanCount?: number;
  originatingCheckIds?: string[];
  approvalState?: ApprovalState;
  decisionReason?: string;
  approvalReasons?: ApprovalState["reasons"];
  runId?: string;
  journal?: WorkerJournal;
  journalError?: string;
  skipJournalSetup?: boolean;
  resume?: boolean;
}

const PLAN_RUN_TTL_MS = 30 * 60 * 1000;
const PLAN_RUN_MAX = 32;
interface PlanRunEntry {
  promise: Promise<ContextItem[]>;
  expiresAt: number;
  resumeCount: number;
  resumeInFlight?: Promise<ContextItem[]>;
  sessionId?: string;
  objective?: string;
  signatures?: string[];
}
const planRuns = new Map<string, PlanRunEntry>();
const seenPlanRunIds = new Map<string, number>();

function planTaskIdentity(planInput: unknown): string | undefined {
  if (!planInput || typeof planInput !== "object") return undefined;
  const planRecord = planInput as Record<string, unknown>;
  const subtasks = planRecord.subtasks;
  if (!Array.isArray(subtasks) || subtasks.length === 0) return undefined;
  const signatureById = new Map<string, string>();
  for (const task of subtasks) {
    if (!task || typeof task !== "object") return undefined;
    const record = task as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const objective =
      typeof record.objective === "string" ? record.objective : "";
    if (!title && !objective) return undefined;
    if (typeof record.id === "string") {
      signatureById.set(
        record.id,
        normalizeObjectiveText(`${title} ${objective}`),
      );
    }
  }
  const signatures = subtasks.map((task) => {
    const record = task as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title : "";
    const objective =
      typeof record.objective === "string" ? record.objective : "";
    const dependencies = (
      Array.isArray(record.dependencies) ? record.dependencies : []
    )
      .map((dep) =>
        typeof dep === "string"
          ? (signatureById.get(dep) ?? normalizeObjectiveText(dep))
          : "",
      )
      .sort();
    return JSON.stringify([
      normalizeObjectiveText(`${title} ${objective}`),
      dependencies,
      Array.isArray(record.requiredReadCapabilities)
        ? [...record.requiredReadCapabilities].sort()
        : [],
      typeof record.risk === "string" ? record.risk : "",
    ]);
  });
  const objective =
    typeof planRecord.objective === "string" ? planRecord.objective : "";
  // Regenerated task ids must not defeat idempotency: identity is
  // the session objective plus task titles and objectives, with
  // dependencies resolved to task signatures instead of raw ids.
  return JSON.stringify([normalizeObjectiveText(objective), signatures.sort()]);
}

function remapSnapshotIds(
  items: ContextItem[],
  planInput: unknown,
  toolCallId: string | undefined,
): ContextItem[] {
  const parsed = parseSnapshotItems(items);
  if (!parsed || !planInput || typeof planInput !== "object") {
    return withToolCallId(items, toolCallId);
  }
  const subtasks = (planInput as { subtasks?: unknown }).subtasks;
  const workers = Array.isArray(parsed.workers) ? parsed.workers : [];
  if (!Array.isArray(subtasks) || subtasks.length !== workers.length) {
    return withToolCallId(items, toolCallId);
  }
  const used = new Set<number>();
  const idMap = new Map<string, string>();
  const remappedWorkers = workers.map(
    (worker: Record<string, unknown>, index: number) => {
      const fleet = (worker.fleet ?? {}) as Record<string, unknown>;
      const workerSignature = normalizeObjectiveText(
        `${typeof fleet.task === "string" ? fleet.task : ""} ${typeof worker.title === "string" ? worker.title : ""}`,
      );
      let match = subtasks.findIndex((task, taskIndex) => {
        if (used.has(taskIndex) || !task || typeof task !== "object") {
          return false;
        }
        const record = task as Record<string, unknown>;
        const signature = normalizeObjectiveText(
          `${typeof record.title === "string" ? record.title : ""} ${typeof record.objective === "string" ? record.objective : ""}`,
        );
        return (
          signature.length > 0 &&
          (workerSignature.includes(signature) ||
            signature.includes(workerSignature))
        );
      });
      if (match < 0) match = used.has(index) ? -1 : index;
      if (match < 0) return worker;
      used.add(match);
      const newId = (subtasks[match] as Record<string, unknown>).id;
      if (typeof newId !== "string") return worker;
      if (typeof worker.workerId === "string") {
        idMap.set(worker.workerId, newId);
      }
      return {
        ...worker,
        workerId: newId,
        subtaskId: newId,
        ...(worker.fleet ? { fleet: { ...fleet, agentId: newId } } : {}),
      };
    },
  );
  const synthesisState = parsed.synthesisState as
    Record<string, unknown> | undefined;
  const remapped = {
    ...parsed,
    ...(toolCallId ? { toolCallId } : {}),
    workers: remappedWorkers,
    ...(synthesisState
      ? {
          synthesisState: {
            ...synthesisState,
            subtasks: (Array.isArray(synthesisState.subtasks)
              ? synthesisState.subtasks
              : []
            ).map((task: Record<string, unknown>) => ({
              ...task,
              id:
                typeof task.id === "string"
                  ? (idMap.get(task.id) ?? task.id)
                  : task.id,
            })),
            ...synthesisDependencies(
              remappedWorkers as Array<Record<string, unknown>>,
            ),
          },
        }
      : {}),
  };
  return [
    { ...items[0], content: JSON.stringify(remapped) },
    ...items.slice(1),
  ];
}

function planIdentityParts(
  planInput: unknown,
): { objective: string; signatures: string[] } | undefined {
  if (!planInput || typeof planInput !== "object") return undefined;
  const record = planInput as Record<string, unknown>;
  const subtasks = record.subtasks;
  if (!Array.isArray(subtasks) || subtasks.length === 0) return undefined;
  const signatures = subtasks.map((task) => {
    if (!task || typeof task !== "object") return "";
    const taskRecord = task as Record<string, unknown>;
    return normalizeObjectiveText(
      `${typeof taskRecord.title === "string" ? taskRecord.title : ""} ${typeof taskRecord.objective === "string" ? taskRecord.objective : ""}`,
    );
  });
  if (signatures.some((signature) => !signature)) return undefined;
  return {
    objective: normalizeObjectiveText(
      typeof record.objective === "string" ? record.objective : "",
    ),
    signatures,
  };
}

function tokenOverlap(a: string, b: string): number {
  const left = new Set(a.split(/\s+/).filter(Boolean));
  const right = new Set(b.split(/\s+/).filter(Boolean));
  if (left.size === 0 || right.size === 0) return 0;
  const shared = [...left].filter((token) => right.has(token)).length;
  return shared / Math.min(left.size, right.size);
}

function fuzzyPlanEntry(
  sessionId: string,
  planInput: unknown,
): PlanRunEntry | undefined {
  const parts = planIdentityParts(planInput);
  if (!parts) return undefined;
  const now = Date.now();
  for (const entry of new Set(planRuns.values())) {
    if (
      entry.sessionId !== sessionId ||
      entry.expiresAt <= now ||
      !entry.signatures ||
      entry.signatures.length !== parts.signatures.length
    ) {
      continue;
    }
    if (
      parts.objective &&
      entry.objective &&
      tokenOverlap(parts.objective, entry.objective) < 0.5
    ) {
      continue;
    }
    const used = new Set<number>();
    const matches = parts.signatures.every((signature) => {
      const index = entry.signatures!.findIndex(
        (candidate, candidateIndex) =>
          !used.has(candidateIndex) &&
          tokenOverlap(signature, candidate) >= 0.5,
      );
      if (index < 0) return false;
      used.add(index);
      return true;
    });
    if (matches) return entry;
  }
  return undefined;
}

function parseSnapshotItems(
  items: ContextItem[],
): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(items[0]?.content ?? "") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function withToolCallId(
  items: ContextItem[],
  toolCallId: string | undefined,
): ContextItem[] {
  const parsed = parseSnapshotItems(items);
  if (!parsed || !toolCallId || parsed.toolCallId === toolCallId) {
    return items;
  }
  return [
    {
      ...items[0],
      content: JSON.stringify({ ...parsed, toolCallId }),
    },
    ...items.slice(1),
  ];
}

function uncertainPlanItems(
  planInput: unknown,
  extras: Parameters<ToolImpl>[1],
  error: unknown,
): ContextItem[] {
  const notice =
    `Plan dispatch outcome is uncertain (${error instanceof Error ? error.message : String(error)}). ` +
    "Workers may already have started, so the same plan was not redispatched. Use Resume to retry only non-completed subtasks.";
  const subtasks =
    planInput &&
    typeof planInput === "object" &&
    Array.isArray((planInput as { subtasks?: unknown }).subtasks)
      ? ((planInput as { subtasks: unknown[] }).subtasks.filter(
          (task): task is { id: string; objective: string } =>
            task !== null &&
            typeof task === "object" &&
            typeof (task as { id?: unknown }).id === "string" &&
            typeof (task as { objective?: unknown }).objective === "string",
        ) as { id: string; objective: string }[])
      : [];
  const runId = `plan-${extras.toolCallId ?? "uncertain"}`;
  return [
    {
      name: "Delegate Research",
      description:
        "Plan dispatch blocked. Report the uncertainty, never present the plan as completed.",
      content: JSON.stringify({
        runId,
        sessionId: extras.sessionId,
        toolCallId: extras.toolCallId,
        createdAt: Date.now(),
        status: "blocked",
        synthesis: notice,
        synthesisState: {
          status: "blocked",
          objective: "Decomposition plan",
          totals: {
            contextTokens: 0,
            toolCalls: 0,
            tokens: 0,
            wallMs: 0,
            repairTurns: 0,
          },
          subtasks: subtasks.map((task) => ({
            id: task.id,
            title: task.objective.slice(0, 300) || task.id,
            status: "blocked",
            attempt: 1,
            repairTurns: 0,
            decisionReason: notice.slice(0, 512),
            blockers: [notice.slice(0, 400)],
          })),
          completedDependencies: [],
          blockedDependencies: subtasks.map((task) => ({
            id: task.id,
            title: task.objective.slice(0, 300) || task.id,
            status: "blocked",
            blocker: notice.slice(0, 512),
          })),
        },
        workers: subtasks.map((task) => ({
          workerId: task.id,
          subtaskId: task.id,
          attempt: 1,
          attemptId: deriveAttemptId(runId, task.id, 1),
          runId,
          title: task.objective.slice(0, 80) || task.id,
          status: "blocked",
          modelTitle: "Not assigned",
          modelLocation: "Not assigned",
          elapsedMs: 0,
          tokensUsed: 0,
          contextTokens: 0,
          toolsAllowed: [],
          toolsCalled: [],
          validationFailures: 0,
          waitingReason: notice.slice(0, 512),
          repairAttempts: 0,
          decisionReason: notice.slice(0, 512),
          result: emptyWorkerResult("blocked", notice, [notice.slice(0, 400)]),
          mode: "read",
        })),
        notice: notice.slice(0, 2000),
        workersStarted: 0,
      }),
    },
  ];
}

function synthesisDependencies(workers: Array<Record<string, unknown>>): {
  completedDependencies: Array<{ id: string; title: string }>;
  blockedDependencies: Array<{
    id: string;
    title: string;
    status: string;
    blocker: string;
  }>;
} {
  const completedDependencies: Array<{ id: string; title: string }> = [];
  const blockedDependencies: Array<{
    id: string;
    title: string;
    status: string;
    blocker: string;
  }> = [];
  for (const worker of workers) {
    const id =
      typeof worker.workerId === "string"
        ? worker.workerId
        : typeof worker.id === "string"
          ? worker.id
          : "";
    if (!id) continue;
    const title = (
      typeof worker.title === "string" && worker.title.trim()
        ? worker.title
        : id
    ).slice(0, 300);
    const status =
      typeof worker.status === "string" ? worker.status : "blocked";
    if (status === "completed") {
      completedDependencies.push({ id, title });
    } else {
      const result = (worker.result ?? {}) as Record<string, unknown>;
      const fleet = (worker.fleet ?? {}) as Record<string, unknown>;
      const blockers = Array.isArray(result.blockers)
        ? result.blockers
        : Array.isArray(worker.blockers)
          ? worker.blockers
          : [];
      const blocker = (
        (typeof blockers[0] === "string" && blockers[0]) ||
        (typeof worker.decisionReason === "string" && worker.decisionReason) ||
        (typeof worker.waitingReason === "string" && worker.waitingReason) ||
        (typeof fleet.blocker === "string" && fleet.blocker) ||
        `Worker ended with status ${status}.`
      ).slice(0, 512);
      blockedDependencies.push({ id, title, status, blocker });
    }
  }
  return { completedDependencies, blockedDependencies };
}

function mergeResumeItems(
  original: ContextItem[],
  retry: ContextItem[],
  toolCallId: string | undefined,
): ContextItem[] {
  const orig = parseSnapshotItems(original);
  const next = parseSnapshotItems(retry);
  if (!orig || !next) return withToolCallId(retry, toolCallId);
  const retryWorkers = new Map(
    (Array.isArray(next.workers) ? next.workers : []).map(
      (worker: Record<string, unknown>) => [worker.workerId, worker],
    ),
  );
  const workers = (Array.isArray(orig.workers) ? orig.workers : []).map(
    (worker: Record<string, unknown>) => {
      const retried = retryWorkers.get(worker.workerId);
      if (!retried) return worker;
      return {
        ...retried,
        runId: orig.runId,
        attempt:
          (typeof worker.attempt === "number" ? worker.attempt : 1) +
          (typeof retried.attempt === "number" ? retried.attempt : 1),
      };
    },
  );
  const completed = workers.filter(
    (worker: Record<string, unknown>) => worker.status === "completed",
  ).length;
  const status =
    workers.length > 0 && completed === workers.length
      ? "completed"
      : completed > 0
        ? "partial"
        : workers.some(
              (worker: Record<string, unknown>) => worker.status === "blocked",
            )
          ? "blocked"
          : "failed";
  const origState = (orig.synthesisState ?? {}) as Record<string, unknown>;
  const nextState = (next.synthesisState ?? {}) as Record<string, unknown>;
  const retrySubtasks = new Map(
    (Array.isArray(nextState.subtasks) ? nextState.subtasks : []).map(
      (task: Record<string, unknown>) => [task.id, task],
    ),
  );
  const subtasks = (
    Array.isArray(origState.subtasks) ? origState.subtasks : []
  ).map((task: Record<string, unknown>) => {
    const retried = retrySubtasks.get(task.id);
    if (!retried) return task;
    return {
      ...retried,
      attempt:
        (typeof task.attempt === "number" ? task.attempt : 0) +
        (typeof retried.attempt === "number" ? retried.attempt : 0),
    };
  });
  const totalsOf = (state: Record<string, unknown>) =>
    (state.totals ?? {}) as Record<string, number>;
  const origTotals = totalsOf(origState);
  const nextTotals = totalsOf(nextState);
  const sum = (key: string) => (origTotals[key] ?? 0) + (nextTotals[key] ?? 0);
  const retriedIds = [...retryWorkers.keys()].join(", ");
  const notice =
    `Resume retried only non-completed subtasks (${retriedIds}); completed evidence preserved. ` +
    `Status ${status}. ${typeof next.notice === "string" ? next.notice : ""}`;
  const merged = {
    ...orig,
    toolCallId: toolCallId ?? orig.toolCallId,
    status,
    synthesis: (
      `Resume synthesis (${status}): retried ${retriedIds}; completed evidence preserved. ` +
      (typeof next.synthesis === "string" ? next.synthesis : "")
    ).slice(0, 20000),
    synthesisState: {
      ...origState,
      status,
      totals: {
        contextTokens: sum("contextTokens"),
        toolCalls: sum("toolCalls"),
        tokens: sum("tokens"),
        wallMs: sum("wallMs"),
        repairTurns: sum("repairTurns"),
      },
      subtasks,
      ...synthesisDependencies(workers as Array<Record<string, unknown>>),
    },
    workers,
    notice: notice.slice(0, 2000),
    workersStarted:
      (typeof orig.workersStarted === "number" ? orig.workersStarted : 0) +
      (typeof next.workersStarted === "number" ? next.workersStarted : 0),
  };
  return [{ ...retry[0], content: JSON.stringify(merged) }];
}

function reconciledPlanItems(
  journal: WorkerJournal,
  runId: string,
  extras: Parameters<ToolImpl>[1],
): ContextItem[] | undefined {
  const run = reconcileJournal(journal).find(
    (candidate) => candidate.runId === runId,
  );
  if (!run || run.workers.length === 0) return undefined;
  const terminal = new Set([
    "completed",
    "failed",
    "cancelled",
    "timed_out",
    "budget_exhausted",
    "blocked",
    "interrupted",
  ]);
  const workers = run.workers.map((worker) => {
    const status = terminal.has(worker.status) ? worker.status : "unknown";
    return {
      workerId: worker.workerId,
      subtaskId: worker.workerId,
      attempt: run.attempt,
      attemptId:
        worker.attemptId ??
        deriveAttemptId(runId, worker.workerId, run.attempt),
      runId,
      title: worker.title,
      status,
      modelTitle: worker.modelTitle ?? "unknown (restored)",
      modelLocation: worker.modelLocation ?? "unknown",
      elapsedMs: worker.elapsedMs ?? 0,
      tokensUsed: worker.tokensUsed ?? 0,
      contextTokens: worker.contextTokens ?? 0,
      toolsAllowed: [],
      toolsCalled: [],
      validationFailures: 0,
      waitingReason: worker.waitingReason,
      scheduling: worker.scheduling,
      routing: worker.routing,
      fleet: worker.fleet,
      result: terminal.has(worker.status)
        ? worker.result
        : emptyWorkerResult(
            "blocked",
            "Worker outcome unknown after restart; duplicate plan was not redispatched.",
            ["Outcome unknown after restart."],
          ),
      mode: "read",
    };
  });
  const completed = workers.filter(
    (worker) => worker.status === "completed",
  ).length;
  return [
    {
      name: "Delegate Research",
      description:
        "Restored plan snapshot from the durable journal. Duplicate dispatch was refused; no new workers started.",
      content: JSON.stringify({
        runId,
        sessionId: extras.sessionId,
        toolCallId: extras.toolCallId,
        createdAt: run.createdAt,
        workers,
        status: completed === workers.length ? "completed" : "blocked",
        synthesis:
          completed === workers.length
            ? "Restored completed plan from journal."
            : "Restored plan from journal; non-completed workers are unknown or blocked and were not redispatched. Use Resume to retry only non-completed subtasks.",
        mode: "decomposed",
        workersStarted: 0,
        duplicate: true,
        blockers: readFleetBlockers(),
      }),
    },
  ];
}

async function delegatePlanImpl(
  planInput: unknown,
  extras: Parameters<ToolImpl>[1],
  options: DelegatePlanOptions = {},
): Promise<ContextItem[]> {
  if (!extras.sessionId && !options.runId) {
    return uncertainPlanItems(
      planInput,
      extras,
      new Error(
        "Plan dispatch requires a session or stable run identity for its durable claim; duplicate execution cannot be ruled out without one. No workers started.",
      ),
    );
  }
  const sessionId = extras.sessionId ?? `run:${options.runId}`;
  // Durable idempotency is keyed by session plus the stable task
  // set, never by tool call id: reload, resume packets, and model
  // retries mint new tool call ids for the same plan and must not
  // redispatch running or completed workers. An explicit runId is
  // only the run reference, never a claim bypass: replans carry it
  // and must claim like ordinary plans, keyed also by plan version
  // and originating checks so a replan is not the original plan.
  const identity = planTaskIdentity(planInput);
  const versionSuffix =
    (options.planVersion ?? 1) > 1 || options.originatingCheckIds?.length
      ? `:v${options.planVersion ?? 1}:${[...(options.originatingCheckIds ?? [])].sort().join(",")}`
      : "";
  const key = identity
    ? `${sessionId}:plan:${identity}${versionSuffix}`
    : `${sessionId}:${options.runId ? "" : (extras.toolCallId ?? "")}:${options.planVersion ?? 1}:${JSON.stringify(planInput)}${versionSuffix}`;
  const now = Date.now();
  for (const [storedKey, stored] of planRuns) {
    if (stored.expiresAt <= now) planRuns.delete(storedKey);
  }
  const existing =
    planRuns.get(key) ??
    (versionSuffix ? undefined : fuzzyPlanEntry(sessionId, planInput));
  if (existing && !planRuns.has(key)) planRuns.set(key, existing);
  if (existing) {
    if (!options.resume) {
      return remapSnapshotIds(
        await existing.promise,
        planInput,
        extras.toolCallId,
      );
    }
    while (existing.resumeInFlight) {
      await existing.resumeInFlight.catch(() => undefined);
    }
    const resumePromise = (async () => {
      const original = remapSnapshotIds(
        await existing.promise,
        planInput,
        extras.toolCallId,
      );
      const parsed = parseSnapshotItems(original);
      const workers = Array.isArray(parsed?.workers) ? parsed.workers : [];
      const retryIds = workers
        .filter(
          (worker: Record<string, unknown>) => worker.status !== "completed",
        )
        .map(
          (worker: Record<string, unknown>) =>
            (worker.subtaskId ?? worker.workerId) as string,
        )
        .filter((id) => typeof id === "string");
      if (retryIds.length === 0) {
        return withToolCallId(original, extras.toolCallId);
      }
      const planRecord = planInput as {
        subtasks?: Record<string, unknown>[];
      };
      const retryPlan = {
        ...(planInput as Record<string, unknown>),
        subtasks: (planRecord.subtasks ?? [])
          .filter((task) => retryIds.includes(task.id as string))
          .map((task) => ({
            ...task,
            dependencies: (Array.isArray(task.dependencies)
              ? task.dependencies
              : []
            ).filter((dep) => retryIds.includes(dep as string)),
          })),
      };
      if (retryPlan.subtasks.length === 0) {
        return withToolCallId(original, extras.toolCallId);
      }
      existing.resumeCount += 1;
      const retry = await delegatePlanImplInner(retryPlan, extras, {
        ...options,
        resume: true,
        runId: `${typeof parsed?.runId === "string" ? parsed.runId : "plan"}-resume-${existing.resumeCount}`,
      });
      const merged = mergeResumeItems(original, retry, extras.toolCallId);
      existing.promise = Promise.resolve(merged);
      existing.expiresAt = Date.now() + PLAN_RUN_TTL_MS;
      return merged;
    })();
    existing.resumeInFlight = resumePromise;
    try {
      return await resumePromise;
    } finally {
      if (existing.resumeInFlight === resumePromise) {
        existing.resumeInFlight = undefined;
      }
    }
  }
  const journal = options.journal ?? new WorkerJournal();
  const subtaskIds =
    planInput &&
    typeof planInput === "object" &&
    Array.isArray((planInput as { subtasks?: unknown }).subtasks)
      ? (planInput as { subtasks: Record<string, unknown>[] }).subtasks
          .map((task) => task.id)
          .filter((id): id is string => typeof id === "string")
      : [];
  const runRef =
    options.runId ??
    `plan-${extras.toolCallId ?? durableClaimKey(key).slice(-16)}`;
  let claim: ReturnType<typeof claimDispatch>;
  try {
    claim = claimDispatch(journal, {
      idempotencyKey: key,
      runRef,
      workerIds: subtaskIds,
      parentSessionId: sessionId,
    });
  } catch (error) {
    return uncertainPlanItems(planInput, extras, error);
  }
  if (!claim.appended) {
    const winnerRunId =
      claim.winner?.actualRunId ??
      (typeof claim.winner?.claim.payload.runRef === "string"
        ? claim.winner.claim.payload.runRef
        : runRef);
    const restored = reconciledPlanItems(journal, winnerRunId, extras);
    if (options.resume && restored) {
      const parsed = parseSnapshotItems(restored);
      const workers = Array.isArray(parsed?.workers) ? parsed.workers : [];
      const retryIds = workers
        .filter(
          (worker: Record<string, unknown>) => worker.status !== "completed",
        )
        .map(
          (worker: Record<string, unknown>) =>
            (worker.subtaskId ?? worker.workerId) as string,
        )
        .filter((id) => typeof id === "string");
      if (retryIds.length === 0)
        return remapSnapshotIds(restored, planInput, extras.toolCallId);
      const planRecord = planInput as { subtasks?: Record<string, unknown>[] };
      const retryPlan = {
        ...(planInput as Record<string, unknown>),
        subtasks: (planRecord.subtasks ?? [])
          .filter((task) => retryIds.includes(task.id as string))
          .map((task) => ({
            ...task,
            dependencies: (Array.isArray(task.dependencies)
              ? task.dependencies
              : []
            ).filter((dep) => retryIds.includes(dep as string)),
          })),
      };
      if (retryPlan.subtasks.length === 0)
        return remapSnapshotIds(restored, planInput, extras.toolCallId);
      const resumeKey = `${key}:resume:${[...retryIds].sort().join(",")}:${winnerRunId}`;
      const resumeRunRef = `${winnerRunId}-resume-${durableClaimKey(resumeKey).slice(-8)}`;
      let resumeClaim: ReturnType<typeof claimDispatch>;
      try {
        resumeClaim = claimDispatch(journal, {
          idempotencyKey: resumeKey,
          runRef: resumeRunRef,
          workerIds: retryIds,
          parentSessionId: sessionId,
        });
      } catch (error) {
        return uncertainPlanItems(planInput, extras, error);
      }
      if (!resumeClaim.appended)
        return remapSnapshotIds(restored, planInput, extras.toolCallId);
      const retry = await delegatePlanImplInner(retryPlan, extras, {
        ...options,
        resume: true,
        runId: resumeRunRef,
        journal,
      });
      const retryParsed = parseSnapshotItems(retry);
      try {
        resolveDispatchClaim(journal, {
          idempotencyKey: resumeKey,
          runRef: resumeRunRef,
          state:
            retryParsed?.mode === "single-agent" &&
            retryParsed.workersStarted === 0
              ? "startup_failed"
              : "started",
          actualRunId:
            typeof retryParsed?.runId === "string"
              ? retryParsed.runId
              : resumeRunRef,
        });
      } catch {
        /* unresolved stays fail closed */
      }
      return mergeResumeItems(
        remapSnapshotIds(restored, planInput, extras.toolCallId),
        retry,
        extras.toolCallId,
      );
    }
    return restored
      ? remapSnapshotIds(restored, planInput, extras.toolCallId)
      : uncertainPlanItems(
          planInput,
          extras,
          new Error(
            "A durable dispatch claim for this plan already exists; duplicate execution cannot be ruled out and no workers were redispatched.",
          ),
        );
  }
  const inner = delegatePlanImplInner(planInput, extras, {
    ...options,
    runId: runRef,
    journal,
  });
  const entry: PlanRunEntry = {
    // Duplicates await a settled blocked snapshot on uncertain
    // failure instead of redispatching; the first caller still
    // sees the original error below.
    promise: inner.catch((error) =>
      uncertainPlanItems(planInput, extras, error),
    ),
    expiresAt: Number.POSITIVE_INFINITY,
    resumeCount: 0,
    sessionId,
    objective: planIdentityParts(planInput)?.objective,
    signatures: planIdentityParts(planInput)?.signatures,
  };
  planRuns.set(key, entry);
  while (planRuns.size > PLAN_RUN_MAX) {
    const oldest = [...planRuns.entries()].find(
      ([storedKey, stored]) =>
        storedKey !== key && Number.isFinite(stored.expiresAt),
    )?.[0];
    if (oldest === undefined) break;
    planRuns.delete(oldest);
  }
  try {
    const result = await inner;
    const parsed = parseSnapshotItems(result);
    try {
      resolveDispatchClaim(journal, {
        idempotencyKey: key,
        runRef,
        state:
          parsed?.mode === "single-agent" && parsed.workersStarted === 0
            ? "startup_failed"
            : "started",
        actualRunId: typeof parsed?.runId === "string" ? parsed.runId : runRef,
      });
    } catch {
      /* unresolved stays fail closed */
    }
    if (
      parsed?.mode === "single-agent" &&
      parsed.workersStarted === 0 &&
      planRuns.get(key) === entry
    ) {
      // No worker started, so a later call may safely retry after
      // configuration or tool availability changes.
      planRuns.delete(key);
    } else if (planRuns.get(key) === entry) {
      entry.expiresAt = Date.now() + PLAN_RUN_TTL_MS;
    }
    return result;
  } catch (error) {
    if (planRuns.get(key) === entry) {
      entry.expiresAt = Date.now() + PLAN_RUN_TTL_MS;
    }
    throw error;
  }
}

function mergeContinuationItems(
  batches: ContextItem[][],
  rejected: { id: string; reason: string }[],
  toolCallId: string | undefined,
): ContextItem[] {
  const snapshots = batches.map(parseSnapshotItems).filter(Boolean) as Record<
    string,
    unknown
  >[];
  if (snapshots.length === 0) {
    if (rejected.length === 0) return batches[0] ?? [];
    const notice = `Decomposition plan rejected, falling back to the single-agent path. No workers started. Rejected isolated subtasks: ${rejected.map((t) => `${t.id} (${t.reason})`).join("; ")}`;
    return [
      {
        name: "Delegate Research",
        description:
          "Decomposition fallback. Continue as a single agent and tell the user why no workers started.",
        content: JSON.stringify({
          toolCallId,
          workers: rejected.map((item) => ({
            workerId: item.id,
            subtaskId: item.id,
            attempt: 1,
            title: item.id,
            status: "blocked",
            modelTitle: "Not assigned",
            modelLocation: "Not assigned",
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
            waitingReason: item.reason,
            decisionReason: item.reason,
            result: emptyWorkerResult("blocked", item.reason, [item.reason]),
            mode: "read",
          })),
          status: "blocked",
          synthesis: notice,
          mode: "single-agent",
          notice,
          workersStarted: 0,
          rejectedSubtasks: rejected,
        }),
      },
    ];
  }
  const workers = snapshots.flatMap((snap) =>
    Array.isArray(snap.workers) ? snap.workers : [],
  ) as Record<string, unknown>[];
  for (const item of rejected) {
    workers.push({
      workerId: item.id,
      subtaskId: item.id,
      attempt: 1,
      runId: snapshots[0].runId,
      title: item.id,
      status: "blocked",
      modelTitle: "Not assigned",
      modelLocation: "Not assigned",
      elapsedMs: 0,
      tokensUsed: 0,
      contextTokens: 0,
      toolsAllowed: [],
      toolsCalled: [],
      validationFailures: 0,
      waitingReason: item.reason,
      decisionReason: item.reason,
      result: emptyWorkerResult("blocked", item.reason, [item.reason]),
      mode: "read",
    });
  }
  const completed = workers.filter((w) => w.status === "completed").length;
  const status =
    workers.length > 0 && completed === workers.length
      ? "completed"
      : completed > 0
        ? "partial"
        : workers.some((w) => w.status === "blocked")
          ? "blocked"
          : "failed";
  const notice = [
    ...snapshots.map((snap) =>
      typeof snap.notice === "string" ? snap.notice : "",
    ),
    rejected.length
      ? `Rejected isolated subtasks: ${rejected.map((t) => `${t.id} (${t.reason})`).join("; ")}`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return [
    {
      ...batches[0][0],
      content: JSON.stringify({
        ...snapshots[0],
        toolCallId: toolCallId ?? snapshots[0].toolCallId,
        workers,
        status,
        notice,
        workersStarted: snapshots.reduce(
          (sum, snap) =>
            sum +
            (typeof snap.workersStarted === "number" ? snap.workersStarted : 0),
          0,
        ),
        continuationBatches: snapshots.length,
        rejectedSubtasks: rejected,
      }),
    },
  ];
}

async function delegatePlanImplInner(
  planInput: unknown,
  extras: Parameters<ToolImpl>[1],
  options: DelegatePlanOptions = {},
): Promise<ContextItem[]> {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  const enabled = availability.researchPlanDecomposition.active;
  const activeToolNames = activeWorkerToolNames(
    extras.sessionId,
    extras.config.tools?.map((tool) => tool.function.name),
  );
  const preparedPlan = enabled
    ? prepareDecompositionPlan(planInput, {
        activeToolNames,
        minContextTokens: workerMinContextTokens(extras.config),
        allowSingleReadTask: options.resume === true,
      })
    : undefined;
  if (
    preparedPlan &&
    (preparedPlan.plans.length > 1 || preparedPlan.rejectedSubtasks.length > 0)
  ) {
    const batches: ContextItem[][] = [];
    for (const [index, batch] of preparedPlan.plans.entries()) {
      batches.push(
        await delegatePlanImplInner(batch, extras, {
          ...options,
          runId: options.runId
            ? `${options.runId}-batch-${index + 1}`
            : undefined,
        }),
      );
    }
    return mergeContinuationItems(
      batches,
      preparedPlan.rejectedSubtasks,
      extras.toolCallId,
    );
  }
  const repairedPlan = preparedPlan ? preparedPlan.plans[0] : planInput;
  const repairedCount =
    repairedPlan &&
    typeof repairedPlan === "object" &&
    Array.isArray((repairedPlan as { subtasks?: unknown }).subtasks)
      ? (repairedPlan as { subtasks: unknown[] }).subtasks.length
      : 0;
  const planLimits = {
    maxContextTokens: Math.max(
      200000,
      repairedCount * workerMinContextTokens(extras.config),
    ),
    maxToolCalls: Math.max(120, repairedCount * 10),
    maxTimeSeconds: Math.max(1800, repairedCount * 300),
  };
  const validationOptions = {
    allowSingleReadTask: options.resume === true,
  };
  const initialValidation = enabled
    ? validateDecompositionPlan(repairedPlan, planLimits, validationOptions)
    : undefined;
  appendSessionLog(
    initialValidation?.ok
      ? "decomposition.plan.valid"
      : "decomposition.plan.invalid",
    {
      enabled,
      subtasks: repairedCount,
      activeToolCount: activeToolNames?.length ?? 0,
      budgets:
        repairedPlan &&
        typeof repairedPlan === "object" &&
        Array.isArray((repairedPlan as { subtasks?: unknown }).subtasks)
          ? (
              repairedPlan as {
                subtasks: {
                  id?: string;
                  budget?: { contextTokens?: number };
                  requiredReadCapabilities?: string[];
                }[];
              }
            ).subtasks.map((task) => ({
              id: task.id,
              contextTokens: task.budget?.contextTokens,
              capabilities: task.requiredReadCapabilities,
            }))
          : [],
      errors:
        initialValidation && !initialValidation.ok
          ? initialValidation.errors
          : undefined,
    },
    extras.sessionId,
  );
  // A caller budget can be only a seed estimate (prompt size plus a
  // small margin). Without allocation the worker starts past the
  // submit-only context threshold, is offered no read tools, and can
  // only submit unverified evidence that deterministic checking then
  // rejects, including on repair. Allocate the same scope-scaled
  // budgets as automatic delegation, within aggregate limits and the
  // live model context when known, preserving stable task ids.
  const allocatedPlan =
    initialValidation?.ok === true
      ? allocateWorkerBudgets(initialValidation.plan, {
          preserveTaskIdentity: true,
          minContextTokens: workerMinContextTokens(extras.config),
        })
      : undefined;
  const validation = allocatedPlan
    ? validateDecompositionPlan(allocatedPlan, planLimits, validationOptions)
    : initialValidation;
  if (!enabled || !validation?.ok) {
    const notice = !enabled
      ? `${availability.researchPlanDecomposition.explanation} No workers started.`
      : `Decomposition plan invalid (${validation && !validation.ok ? validation.errors.join("; ") : "unknown"}), falling back to the single-agent path. No workers started.`;
    const fallbackSubtasks =
      repairedPlan &&
      typeof repairedPlan === "object" &&
      Array.isArray((repairedPlan as { subtasks?: unknown }).subtasks)
        ? ((repairedPlan as { subtasks: unknown[] }).subtasks.filter(
            (task): task is { id: string; objective: string } =>
              task !== null &&
              typeof task === "object" &&
              typeof (task as { id?: unknown }).id === "string" &&
              /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(
                (task as { id: string }).id,
              ) &&
              typeof (task as { objective?: unknown }).objective === "string",
          ) as { id: string; objective: string }[])
        : [];
    const fallbackIds = fallbackSubtasks.map((task) => task.id);
    const fallbackWorkers =
      new Set(fallbackIds).size === fallbackIds.length
        ? fallbackSubtasks.slice(0, 8)
        : [];
    const fallbackRunId =
      options.runId ?? `plan-${extras.toolCallId ?? Date.now()}`;
    const boundedNotice = notice.slice(0, 2000);
    return [
      {
        name: "Delegate Research",
        description:
          "Decomposition fallback. Continue as a single agent and tell the user why no workers started.",
        content: JSON.stringify({
          runId: fallbackRunId,
          sessionId: extras.sessionId,
          toolCallId: extras.toolCallId,
          createdAt: Date.now(),
          workers: fallbackWorkers.map((task) => ({
            workerId: task.id,
            subtaskId: task.id,
            attempt: 1,
            attemptId: deriveAttemptId(fallbackRunId, task.id, 1),
            runId: fallbackRunId,
            title: task.objective.slice(0, 80) || task.id,
            status: "blocked",
            modelTitle: "Not assigned",
            modelLocation: "Not assigned",
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
            waitingReason: boundedNotice.slice(0, 512),
            repairAttempts: 0,
            decisionReason: boundedNotice.slice(0, 512),
            result: emptyWorkerResult("blocked", boundedNotice, [
              boundedNotice.slice(0, 400),
            ]),
            mode: "read",
          })),
          status: "blocked",
          synthesis: boundedNotice,
          synthesisState: {
            status: "blocked",
            objective:
              repairedPlan &&
              typeof repairedPlan === "object" &&
              typeof (repairedPlan as { objective?: unknown }).objective ===
                "string"
                ? (repairedPlan as { objective: string }).objective.slice(
                    0,
                    600,
                  )
                : "Decomposition plan",
            totals: {
              contextTokens: 0,
              toolCalls: 0,
              tokens: 0,
              wallMs: 0,
              repairTurns: 0,
            },
            subtasks: fallbackWorkers.map((task) => ({
              id: task.id,
              title: task.objective.slice(0, 300) || task.id,
              status: "blocked",
              attempt: 0,
              waitingReason: boundedNotice.slice(0, 512),
              repairTurns: 0,
              decisionReason: boundedNotice.slice(0, 512),
              blockers: [boundedNotice.slice(0, 400)],
            })),
            completedDependencies: [],
            blockedDependencies: fallbackWorkers.map((task) => ({
              id: task.id,
              title: task.objective.slice(0, 300) || task.id,
              status: "blocked",
              blocker: boundedNotice.slice(0, 512),
            })),
          },
          mode: "single-agent",
          notice: boundedNotice,
          workersStarted: 0,
          blockers: readFleetBlockers(),
        }),
      },
    ];
  }

  const baseRunId = options.runId ?? `plan-${extras.toolCallId ?? Date.now()}`;
  const seenCount = options.runId ? 0 : (seenPlanRunIds.get(baseRunId) ?? 0);
  if (!options.runId) seenPlanRunIds.set(baseRunId, seenCount + 1);
  const runId = seenCount > 0 ? `${baseRunId}-${seenCount + 1}` : baseRunId;
  const planVersion = options.planVersion ?? 1;
  const createdAt = Date.now();
  // The feature flag controls concurrency; each worker is admitted
  // against the host pool of the model selected for that exact task.
  const fleetModels = (): ILLM[] => {
    const allowed = extras.config.experimental?.modelRouting?.allowedOrigins;
    if (!allowed?.length) return extras.config.modelsByRole.chat;
    return extras.config.modelsByRole.chat.filter(
      (llm) =>
        llm === extras.llm || allowed.includes(modelOrigin(llm) as never),
    );
  };
  const autoFleet = autoFleetEnabled({
    internalAutoFleet: extras.internalOptions?.autoFleet,
    modelRoutingEnabled:
      extras.config.experimental?.enableModelRouting === true,
    models: fleetModels(),
    selected: extras.llm,
    allowLegacyFallback:
      extras.config.experimental?.modelRouting?.allowLegacyProviderFallback,
  });
  const parallelEnabled =
    autoFleet ||
    extras.config.experimental?.enableParallelReadOnlyWorkers === true;
  const explicitWorkerLimit = extras.config.experimental?.subagentsMaxWorkers;
  const configuredWorkerLimit = clampMaxWorkers(explicitWorkerLimit);
  const perRunWorkerLimit = parallelEnabled ? configuredWorkerLimit : 1;
  const taskAssignments = new Map<string, PhaseASubtaskModelAssignment>();
  let plannerRouting: PlannerExecutorRouting | undefined;
  let plannerError: Error | undefined;
  let plannerDecisions: string[] = [];
  let plannerConstraints: string[] = [];
  let plannerUsage: { inputTokens?: number; outputTokens?: number } = {};

  const approvalResults = new Map<string, boolean>();
  let approvalQueue: Promise<void> = Promise.resolve();
  const requestCloudApproval = async (
    request: CloudApprovalRequest,
  ): Promise<boolean> => {
    const cached = approvalResults.get(request.modelId);
    if (cached !== undefined) {
      return cached;
    }
    const decision = approvalQueue.then(async () => {
      const queuedCache = approvalResults.get(request.modelId);
      if (queuedCache !== undefined) {
        return queuedCache;
      }
      let approved = false;
      try {
        approved =
          (await extras.ide.showToast(
            "warning",
            cloudApprovalPrompt(request),
            "Allow",
            "Deny",
          )) === "Allow";
      } catch {
        approved = false;
      }
      approvalResults.set(request.modelId, approved);
      return approved;
    });
    approvalQueue = decision.then(
      () => undefined,
      () => undefined,
    );
    return decision;
  };

  if (extras.config.experimental?.enableModelRouting === true && !autoFleet) {
    try {
      plannerRouting = await selectPlannerExecutorRoutingWithApproval(
        extras.config,
        {
          plannerSessionId: `${extras.sessionId ?? "session"}:planner:${runId}:v${planVersion}`,
          executorSessionId: `${extras.sessionId ?? "session"}:executor:${runId}:v${planVersion}`,
          plannerPinnedModelKey: extras.modelKey,
          executorPinnedModelKey: extras.modelKey,
          plannerRequirements: {
            requiresTools: false,
            requiresVision: false,
            estimatedInputTokens: Math.max(
              1,
              Math.ceil(JSON.stringify(validation.plan).length / 4),
            ),
            outputReserveTokens: 1024,
            taskType: "complex",
          },
          executorRequirements: {
            requiresTools: true,
            requiresVision: validation.plan.subtasks.some(
              (task) => task.requiresVision,
            ),
            estimatedInputTokens: Math.max(
              1,
              ...validation.plan.subtasks.map((task) =>
                Math.ceil(
                  (task.objective.length + (task.context?.length ?? 0)) / 4,
                ),
              ),
            ),
            outputReserveTokens: WORKER_MAX_OUTPUT_TOKENS,
            taskType: "standard",
          },
          minContextTokens: workerMinContextTokens(extras.config),
        },
        requestCloudApproval,
      );
      const invoked = await invokePlannerConfig(plannerRouting, {
        signal: extras.abortSignal,
        prompt: [
          "You are the planner for an approved decomposition plan. Do not expand scope, add tasks, or change the objective.",
          `Objective: ${validation.plan.objective}`,
          `Subtasks: ${JSON.stringify(validation.plan.subtasks.map((task) => ({ id: task.id, objective: task.objective, dependencies: task.dependencies, files: task.files ?? [], acceptanceCriteria: task.acceptanceCriteria })))}`,
          'Return JSON only: {"architectureDecisions":["..."],"constraints":["..."]}',
        ].join("\n"),
      });
      plannerDecisions = invoked.architectureDecisions;
      plannerConstraints = invoked.constraints;
      plannerUsage = invoked.usage;
    } catch (error) {
      plannerError = error instanceof Error ? error : new Error(String(error));
      plannerRouting = undefined;
    }
  }

  const resolveTaskAssignment = async (
    task: (typeof validation.plan.subtasks)[number],
    records: ReadonlyMap<string, SubtaskExecutionRecord>,
  ): Promise<PhaseASubtaskModelAssignment> => {
    const existing = taskAssignments.get(task.id);
    if (existing) {
      const staleSsh =
        (modelOrigin(existing.llm) === "ssh" || existing.llm.unavailable) &&
        !fleetModelEligible(existing.llm, extras.llm);
      if (
        !staleSsh &&
        (!autoFleet ||
          fleetPlacementModels(
            fleetModels(),
            extras.llm,
            extras.config.experimental?.modelRouting
              ?.allowLegacyProviderFallback,
          ).includes(existing.llm))
      ) {
        return existing;
      }
      taskAssignments.delete(task.id);
    }
    if (extras.abortSignal?.aborted) {
      const error = new Error(
        "Cancelled before model selection; no worker started.",
      );
      error.name = "AbortError";
      throw error;
    }

    if (task.requiresVision) {
      throw new Error(
        `Subtask ${task.id} requires image input, but Phase A workers currently support text-only task and tool payloads. No worker started. Dispatch this vision step through a vision-capable Agent task until multimodal worker transport is available.`,
      );
    }

    const taskPrompt = buildSubtaskPrompt(validation.plan, task, records);
    const estimatedInputTokens = Math.max(1, Math.ceil(taskPrompt.length / 4));
    const outputReserveTokens = WORKER_MAX_OUTPUT_TOKENS;
    const taskType =
      task.risk === "high"
        ? "complex"
        : task.risk === "low"
          ? "simple"
          : "standard";
    const requirements: RoutingRequirements = {
      requiresTools: true,
      requiresVision: task.requiresVision,
      estimatedInputTokens,
      outputReserveTokens,
      taskType,
      risk: task.risk,
      maxCost: task.budget.costUsd,
    };

    let llm: ILLM | null | undefined;
    let placementFallback = false;
    let decision: Awaited<
      ReturnType<typeof selectRoutedChatConfigWithApproval>
    >["decision"];
    if (autoFleet) {
      const assignedByMachine = new Map<string, number>();
      for (const assignment of taskAssignments.values()) {
        const machine = fleetMachineForModel(assignment.llm);
        assignedByMachine.set(
          machine,
          (assignedByMachine.get(machine) ?? 0) + 1,
        );
      }
      llm = chooseFleetModel({
        task,
        models: fleetModels(),
        selected: extras.llm,
        allowLegacyFallback:
          extras.config.experimental?.modelRouting?.allowLegacyProviderFallback,
        assignedByMachine,
        workerCount: validation.plan.subtasks.length,
        minContextTokens: workerMinContextTokens(extras.config),
        capacityForMachine: (_machine, candidate) =>
          capacitySnapshotForModel(candidate, extras.config, {
            explicitMaxWorkers: explicitWorkerLimit,
          }).capacity,
      });
      if (!llm) {
        throw new Error(PLACEMENT_BLOCKED_REASON);
      }
    } else if (plannerRouting) {
      llm = plannerRouting.executorConfig.selectedModelByRole.chat;
    } else {
      const selection = await selectRoutedChatConfigWithApproval(
        extras.config,
        extras.modelKey,
        requirements,
        requestCloudApproval,
      );
      decision = selection.decision;
      llm = selection.config.selectedModelByRole.chat;
    }
    if (extras.abortSignal?.aborted) {
      const error = new Error(
        "Cancelled before model selection completed; no worker started.",
      );
      error.name = "AbortError";
      throw error;
    }
    if (!llm) {
      throw new Error(
        "Task model routing returned no selected model. No worker started.",
      );
    }
    if (modelOrigin(llm) === "ssh" && !fleetModelEligible(llm, extras.llm)) {
      const assignedByMachine = new Map<string, number>();
      for (const assignment of taskAssignments.values()) {
        const machine = fleetMachineForModel(assignment.llm);
        assignedByMachine.set(
          machine,
          (assignedByMachine.get(machine) ?? 0) + 1,
        );
      }
      const fallback = localFallbackModel({
        task,
        models: fleetModels(),
        selected: extras.llm,
        allowLegacyFallback:
          extras.config.experimental?.modelRouting?.allowLegacyProviderFallback,
        assignedByMachine,
        workerCount: validation.plan.subtasks.length,
        minContextTokens: workerMinContextTokens(extras.config),
        capacityForMachine: (_machine, candidate) =>
          capacitySnapshotForModel(candidate, extras.config, {
            explicitMaxWorkers: explicitWorkerLimit,
          }).capacity,
      });
      if (!fallback) {
        throw new Error(PLACEMENT_BLOCKED_REASON);
      }
      llm = fallback;
      decision = undefined;
      placementFallback = true;
    }

    const measured = measuredCapacityForModel(
      llm,
      workerMinContextTokens(extras.config),
    );
    const baseCapacity = capacitySnapshotForModel(llm, extras.config, {
      explicitMaxWorkers: explicitWorkerLimit,
    });
    const capacitySnapshot =
      measured.slots !== undefined && measured.slots > 0
        ? {
            ...baseCapacity,
            capacity: Math.min(baseCapacity.capacity, measured.slots),
          }
        : baseCapacity;
    const resourceLimit =
      parallelEnabled && capacitySnapshot.status === "trusted"
        ? Math.min(configuredWorkerLimit, capacitySnapshot.capacity)
        : 1;
    const origin = modelOrigin(llm) ?? "unknown";
    const routing: WorkerRoutingTrace = {
      traceVersion: 1,
      policyVersion: 1,
      modelSetVersion:
        decision?.trace.modelSetVersion ??
        (autoFleet ? "auto-fleet" : "routing-disabled"),
      modelId: (decision?.modelId ?? modelSelectionKey(llm)).slice(0, 128),
      source:
        decision?.source ??
        (autoFleet ? "automatic" : extras.modelKey ? "pinned" : "default"),
      origin,
      ...(decision?.trace.chosenTier
        ? { tier: decision.trace.chosenTier }
        : {}),
      ...(decision?.estimatedCost !== undefined
        ? { estimatedCost: decision.estimatedCost }
        : {}),
      reason: (
        decision?.reason ??
        (placementFallback
          ? "Selected SSH endpoint is disconnected or stale and was excluded; placed on a local model meeting the worker context and capacity requirements."
          : autoFleet
            ? `Auto fleet placement on ${fleetMachineForModel(llm) || origin} (${origin}) by live availability, capacity, and assigned load.`
            : extras.modelKey
              ? "Kept the user's explicitly selected chat model; automatic task routing is disabled."
              : "Kept the parent chat model; automatic task routing is disabled.")
      ).slice(0, 240),
      excluded: (decision?.trace.excluded ?? []).slice(0, 2).map((entry) => ({
        modelId: entry.id.slice(0, 128),
        reasons: entry.reasons.slice(0, 2).map((reason) => reason.slice(0, 80)),
      })),
    };
    const scheduling: WorkerSchedulingState = {
      parallelEnabled,
      origin: capacitySnapshot.origin,
      resourceLimit,
      poolKey: capacitySnapshot.poolKey,
      capacityStatus: capacitySnapshot.status,
      usage: {
        contextTokens: 0,
        toolCalls: 0,
        tokens: 0,
      },
    };
    const assignment: PhaseASubtaskModelAssignment = {
      llm,
      capacitySnapshot,
      routing,
      scheduling,
    };
    taskAssignments.set(task.id, assignment);
    return assignment;
  };
  // Durable plan state (issue #18): with Phase C on, the plan
  // version and every worker state are journaled before the UI is
  // notified, so a disconnect or restart can reconstruct the plan
  // run from the journal alone. Journal failure is reported on the
  // snapshot persistence field, never silent.
  const journal = options.journal ?? new WorkerJournal();
  let journalError: string | undefined = options.journalError;
  if (journal && !options.skipJournalSetup) {
    try {
      journal.append({
        runId,
        type: "run_created",
        payload: {
          titles: validation.plan.subtasks.map((task) =>
            task.objective.slice(0, 80),
          ),
          workerIds: validation.plan.subtasks.map((task) => task.id),
        },
      });
      journal.recordPlanVersion({
        runId,
        planVersion,
        planHash: validation.planHash,
        subtaskIds: validation.plan.subtasks.map((task) => task.id),
        parentPlanVersion: options.parentPlanVersion,
        originatingCheckIds: options.originatingCheckIds,
        decisionReason: options.decisionReason,
        approvalReasons: options.approvalReasons,
        plan: validation.plan,
      });
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }
  const liveWorkers = new Map<string, WorkerSnapshot>();
  let verification: VerificationReport | undefined;
  const repairReplan: RepairReplanState = {
    schemaVersion: 1,
    repairAttempts: 0,
    replanCount: options.replanCount ?? 0,
    planVersion,
    decisionReason: options.decisionReason,
    approval: options.approvalState,
    history: [],
  };
  let records: SubtaskExecutionRecord[] = validation.plan.subtasks.map(
    (task) => ({
      id: task.id,
      objective: task.objective,
      status: task.dependencies.length > 0 ? "waiting" : "pending",
      attempt: 0,
      waitingReason:
        task.dependencies.length > 0
          ? `Waiting for dependency ${task.dependencies.join(", ")}.`
          : undefined,
      usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 },
      repairTurns: 0,
    }),
  );
  const buildSnapshot = (): WorkerRunSnapshot => {
    const workers = validation.plan.subtasks.map((task) => {
      const record = records.find((r) => r.id === task.id);
      const live = liveWorkers.get(task.id);
      const assignment = taskAssignments.get(task.id);
      const workerLlm = assignment?.llm;
      const status: WorkerStatus =
        record?.status === "pending" || record?.status === "waiting"
          ? "queued"
          : ((record?.status ?? "queued") as WorkerStatus);
      const result = record?.result ?? live?.result;
      const rawStatus =
        live && record?.status === "running" ? live.status : status;
      const recordTerminal =
        !!record &&
        [
          "completed",
          "failed",
          "blocked",
          "cancelled",
          "timed_out",
          "budget_exhausted",
          "interrupted",
          "unknown",
        ].includes(record.status);
      const uncappedStatus: WorkerStatus =
        result &&
        rawStatus !== "queued" &&
        rawStatus !== "running" &&
        rawStatus !== "cancelling" &&
        rawStatus !== "interrupted" &&
        result.status !== rawStatus
          ? result.status
          : rawStatus;
      const effectiveStatus: WorkerStatus =
        !recordTerminal && uncappedStatus === "completed"
          ? "verifying"
          : uncappedStatus;
      const publishedResult =
        !recordTerminal && result?.status === "completed" ? undefined : result;
      const provenance = result?.provenance;
      const registryEndpoint = workerLlm
        ? globalInferenceRegistry.endpointForSelection(
            modelSelectionKey(workerLlm),
          )
        : undefined;
      const fleet = workerFleetProvenance({
        agentId: task.id,
        attemptId:
          (result as { attemptId?: string } | undefined)?.attemptId ??
          live?.attemptId ??
          deriveRepairAttemptId(
            runId,
            task.id,
            Math.max(1, record?.attempt ?? 1),
            record?.repairTurns ?? 0,
          ),
        task: task.objective,
        status: effectiveStatus,
        machine:
          live?.fleet?.machine ??
          (workerLlm ? fleetMachineForModel(workerLlm) : undefined) ??
          provenance?.deviceId ??
          provenance?.endpointId,
        origin:
          live?.fleet?.origin ??
          (workerLlm
            ? (modelOrigin(workerLlm) ?? "unknown")
            : provenance
              ? "local"
              : "unknown"),
        endpointId:
          live?.fleet?.endpointId ??
          provenance?.endpointId ??
          (workerLlm ? providerEndpointId(workerLlm as never) : undefined),
        deviceId:
          live?.fleet?.deviceId ??
          provenance?.deviceId ??
          workerLlm?.routing?.deviceIds?.[0] ??
          workerLlm?.routing?.devices?.[0]?.id ??
          registryEndpoint?.devices?.[0]?.id,
        instanceId:
          live?.fleet?.instanceId ??
          provenance?.instanceId ??
          workerLlm?.routing?.instanceId,
        modelId:
          live?.fleet?.modelId ?? provenance?.modelId ?? workerLlm?.model,
        modelIdentityId:
          live?.fleet?.modelIdentityId ?? workerLlm?.modelIdentity?.id,
        modelTitle:
          live?.fleet?.modelTitle ??
          workerLlm?.title ??
          workerLlm?.model ??
          provenance?.modelId,
        result: publishedResult,
        waitingReason: (
          record?.waitingReason ?? live?.fleet?.context?.queueReason
        )?.slice(0, 512),
        error: live?.error,
        context:
          live?.fleet?.context ??
          (workerLlm
            ? fleetContextForModel({
                llm: workerLlm,
                workerId: task.id,
                runId,
                attempt: Math.max(1, record?.attempt ?? 1),
                budgetTokens: task.budget.contextTokens,
                minContextTokens: workerMinContextTokens(extras.config),
                endpointId:
                  provenance?.endpointId ??
                  providerEndpointId(workerLlm as never),
                deviceId: provenance?.deviceId,
                instanceId: provenance?.instanceId,
              })
            : undefined),
      });
      return {
        workerId: task.id,
        subtaskId: task.id,
        attempt: Math.max(1, record?.attempt ?? 1),
        attemptId:
          (result as { attemptId?: string } | undefined)?.attemptId ??
          live?.attemptId ??
          deriveRepairAttemptId(
            runId,
            task.id,
            Math.max(1, record?.attempt ?? 1),
            record?.repairTurns ?? 0,
          ),
        runId,
        title: task.objective.slice(0, 80) || task.id,
        status: effectiveStatus,
        modelTitle:
          (
            live?.modelTitle ??
            workerLlm?.title ??
            workerLlm?.model ??
            "Not assigned"
          ).slice(0, 300) || "Not assigned",
        modelLocation: (
          live?.modelLocation ??
          (workerLlm ? modelLocation(workerLlm) : "Not assigned")
        ).slice(0, 300),
        elapsedMs: Math.max(
          0,
          Math.min(86_400_000, live?.elapsedMs ?? record?.usage.wallMs ?? 0),
        ),
        tokensUsed: Math.max(
          0,
          Math.min(10_000_000, live?.tokensUsed ?? record?.usage.tokens ?? 0),
        ),
        contextTokens: Math.max(
          0,
          Math.min(
            10_000_000,
            live?.contextTokens ?? record?.usage.contextTokens ?? 0,
          ),
        ),
        toolsAllowed: isLocalDelegationEligible(task, task.context ?? "")
          ? []
          : [...task.requiredReadCapabilities, "submit_result"],
        toolsCalled: live?.toolsCalled ?? [],
        validationFailures: live?.validationFailures ?? 0,
        waitingReason: (
          record?.waitingReason ??
          live?.fleet?.context?.queueReason ??
          fleet?.context?.queueReason
        )?.slice(0, 512),
        ...((live?.scheduling ?? assignment?.scheduling)
          ? {
              scheduling: {
                ...(live?.scheduling ?? assignment?.scheduling!),
                poolKey: (
                  live?.scheduling ?? assignment?.scheduling!
                ).poolKey.slice(0, 256),
                capacityStatus: (
                  live?.scheduling ?? assignment?.scheduling!
                ).capacityStatus.slice(0, 64),
                usage: {
                  contextTokens:
                    live?.contextTokens ?? record?.usage.contextTokens ?? 0,
                  toolCalls:
                    record?.usage.toolCalls ?? live?.toolsCalled.length ?? 0,
                  tokens: live?.tokensUsed ?? record?.usage.tokens ?? 0,
                  costUsd: record?.usage.costUsd,
                },
              },
            }
          : {}),
        ...((live?.routing ?? assignment?.routing)
          ? {
              routing: {
                ...(live?.routing ?? assignment?.routing)!,
                modelSetVersion: (live?.routing ??
                  assignment?.routing)!.modelSetVersion.slice(0, 32),
              },
            }
          : {}),
        ...(fleet ? { fleet } : {}),
        repairAttempts: record?.repairTurns ?? 0,
        decisionReason: record?.decisionReason?.slice(0, 512),
        result: publishedResult,
        mode: "read" as const,
      } satisfies WorkerSnapshot;
    });
    const capped = capTotalResults(
      workers.map(
        (worker) =>
          worker.result ?? emptyWorkerResult("blocked", "Not finished yet."),
      ),
    );
    workers.forEach((worker, index) => {
      if (worker.result) {
        worker.result = capped[index];
      }
    });
    return {
      runId,
      sessionId: extras.sessionId,
      toolCallId: extras.toolCallId,
      createdAt,
      workers,
      persistence: journal
        ? journalError
          ? { durable: false, degraded: true, error: journalError }
          : { durable: true, degraded: false }
        : undefined,
      checks: verification?.checks,
      verificationOutcome: verification?.outcome,
      repairReplan: {
        ...repairReplan,
        history: [...repairReplan.history],
      },
      blockers: readFleetBlockers(),
    };
  };
  const emit = (
    terminal?: Record<string, unknown> & {
      workers: WorkerSnapshot[];
      notice: string;
      workersStarted: number;
      status?: string;
      synthesis?: string;
      synthesisState?: { status: string };
    },
  ): string => {
    const snapshot = terminal ?? buildSnapshot();
    for (const worker of snapshot.workers) {
      worker.attempt = Math.max(1, worker.attempt ?? 1);
      worker.attemptId =
        (worker.result as { attemptId?: string } | undefined)?.attemptId ??
        worker.attemptId ??
        deriveRepairAttemptId(
          runId,
          worker.workerId,
          worker.attempt,
          worker.repairAttempts ?? 0,
        );
      worker.runId = runId;
      if (worker.result)
        Object.assign(worker.result, {
          taskId:
            (worker.result as { taskId?: string }).taskId ?? worker.workerId,
          attemptId: worker.attemptId,
        });
    }
    if (journal && !journalError) {
      try {
        journal.append({
          runId,
          type: "worker_state",
          payload: {
            workers: snapshot.workers.map((worker) => ({
              workerId: worker.workerId,
              attemptId: worker.attemptId,
              attempt: worker.attempt,
              title: worker.title,
              status: worker.status,
              waitingReason: worker.waitingReason,
              modelTitle: worker.modelTitle,
              modelLocation: worker.modelLocation,
              elapsedMs: worker.elapsedMs,
              tokensUsed: worker.tokensUsed,
              contextTokens: worker.contextTokens,
              scheduling: worker.scheduling,
              routing: worker.routing,
              fleet: worker.fleet,
              result: worker.result,
            })),
          },
        });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
        snapshot.persistence = {
          durable: false,
          degraded: true,
          error: journalError,
        };
      }
    }
    const content = JSON.stringify(snapshot);
    if (extras.toolCallId && extras.onPartialOutput) {
      extras.onPartialOutput({
        toolCallId: extras.toolCallId,
        contextItems: [
          {
            name: "Delegate Research",
            description: "Typed worker snapshot.",
            content,
          },
        ],
      });
    }
    return content;
  };
  if (autoFleet) {
    const recordsById = new Map(records.map((record) => [record.id, record]));
    const depthOf = (taskId: string, seen = new Set<string>()): number => {
      if (seen.has(taskId)) return 0;
      seen.add(taskId);
      const task = validation.plan.subtasks.find(
        (entry) => entry.id === taskId,
      );
      if (!task || task.dependencies.length === 0) return 0;
      return (
        1 + Math.max(...task.dependencies.map((dep) => depthOf(dep, seen)))
      );
    };
    const assignmentOrder = [...validation.order].sort(
      (a, b) => depthOf(a) - depthOf(b),
    );
    for (const taskId of assignmentOrder) {
      const task = validation.plan.subtasks.find(
        (entry) => entry.id === taskId,
      );
      if (!task || isLocalDelegationEligible(task, task.context ?? ""))
        continue;
      try {
        await resolveTaskAssignment(task, recordsById);
      } catch {
        if (extras.abortSignal?.aborted) break;
      }
    }
  }
  emit();

  const localWorkspaceDirs = await extras.ide
    .getWorkspaceDirs()
    .catch(() => []);
  const resolveLocalSwarmCallTool = () =>
    findLocalSwarmToolCaller(localWorkspaceDirs);
  const nativeRunner = createPhaseASubtaskRunner({
    llm: plannerRouting?.executorConfig.selectedModelByRole.chat ?? extras.llm,
    modelForSubtask: (task) => taskAssignments.get(task.id),
    executeTool: createWorkerToolExecutor(extras),
    sessionId: extras.sessionId,
    runId,
    journal,
    minContextTokens: workerMinContextTokens(extras.config),
    verifyEvidenceFile: async (relativePath) => {
      if (isOutsideWorkspacePath(relativePath)) return undefined;
      try {
        const dirs = await extras.ide.getWorkspaceDirs();
        if (await workerPathEscapesWorkspace(relativePath, dirs)) {
          return undefined;
        }
        for (const dir of dirs) {
          try {
            const uri = `${dir.replace(/\/$/, "")}/${relativePath}`;
            const content = await extras.ide.readFile(uri);
            return content.split("\n").length;
          } catch {
            // Try the next workspace directory.
          }
        }
      } catch {
        return undefined;
      }
      return undefined;
    },
    onWorkerSnapshot: (worker) => {
      const workerId = worker.subtaskId ?? worker.workerId;
      const assignment = taskAssignments.get(workerId);
      if (assignment) {
        worker.routing = assignment.routing;
        worker.scheduling = assignment.scheduling;
      }
      liveWorkers.set(workerId, worker);
      emit();
    },
  });

  const delegatedRunner = createLocalDelegationSubtaskRunner({
    nativeRunner,
    resolveCallTool: resolveLocalSwarmCallTool,
    resolveEndpoint: (kind, endpointId) =>
      findLocalSwarmEndpoint(localWorkspaceDirs, kind, endpointId),
    journal,
    runId,
    sessionId: extras.sessionId,
    minContextTokens: workerMinContextTokens(extras.config),
  });
  const runner = async (args: Parameters<typeof delegatedRunner>[0]) => {
    const prompt = await prefetchTaskEvidence(
      {
        config: extras.config,
        embeddingsProvider: extras.config.selectedModelByRole.embed,
        reranker: extras.config.selectedModelByRole.rerank,
        llm: extras.llm,
        ide: extras.ide,
        fetch: extras.fetch,
      },
      args.prompt,
      args.subtask.budget.contextTokens,
      undefined,
      [
        args.subtask.objective,
        args.subtask.context ?? "",
        ...(args.subtask.files ?? []),
        ...args.subtask.acceptanceCriteria,
      ].join("\n"),
    );
    return delegatedRunner({ ...args, prompt });
  };
  appendSessionLog(
    "decomposition.plan.dispatch",
    {
      runId,
      autoFleet,
      plannerError: plannerError?.message,
      subtaskCount: validation.plan.subtasks.length,
      contextTokens: [
        ...new Set(
          validation.plan.subtasks.map((task) => task.budget.contextTokens),
        ),
      ].sort((a, b) => a - b),
      subtasks: validation.plan.subtasks.map((task) => ({
        id: task.id,
        capabilities: task.requiredReadCapabilities,
        assignedMachine: taskAssignments.get(task.id)
          ? fleetMachineForModel(taskAssignments.get(task.id)!.llm)
          : undefined,
        measured: taskAssignments.get(task.id)
          ? measuredCapacityForModel(
              taskAssignments.get(task.id)!.llm,
              workerMinContextTokens(extras.config),
            )
          : undefined,
      })),
    },
    extras.sessionId,
  );
  let result: Awaited<ReturnType<typeof planActCaller.submit>["promise"]>;
  let executionError: string | undefined;
  try {
    const submitInput = {
      planInput: validation.plan,
      validationOptions,
      runSubtask: runner,
      idempotencyKey: `${extras.sessionId ?? "session"}:plan:${runId}:v${planVersion}:${validation.planHash}`,
      runId,
      planVersion,
      limits: planLimits,
      admission: {
        pools: [],
        perRunLimit: perRunWorkerLimit,
        globalLimit:
          extras.config.experimental?.workerCapacity?.globalConcurrencyLimit,
        globalManager: globalAdmissionManager,
        leaseMs: extras.config.experimental?.workerCapacity?.leaseMs,
        prepareRequirementsFor: async (
          task: (typeof validation.plan.subtasks)[number],
          records: ReadonlyMap<string, SubtaskExecutionRecord>,
        ) => {
          if (
            findLocalSwarmEndpoint(localWorkspaceDirs)?.backend &&
            isLocalDelegationEligible(task, task.context ?? "")
          ) {
            return [];
          }
          const assignment = await resolveTaskAssignment(task, records);
          const measured = measuredCapacityForModel(
            assignment.llm,
            workerMinContextTokens(extras.config),
          );
          if (measured.slots === 0 && !measured.resident) {
            throw new Error(
              measured.queueReason ??
                `Worker blocked before submission: ${assignment.llm.title ?? assignment.llm.model} has no measured slot at ${workerMinContextTokens(extras.config)} tokens beside resident models. No dispatch was made to an endpoint that cannot fit weights plus KV in free VRAM.`,
            );
          }
          if (!assignment.capacitySnapshot) {
            throw new Error(
              `No capacity snapshot for selected worker model ${assignment.llm.title ?? assignment.llm.model}.`,
            );
          }
          return [requirementFromSnapshot(assignment.capacitySnapshot)];
        },
      },
      parentSignal: extras.abortSignal,
      onRepairHistory: (entry: RepairHistoryEntry) => {
        // Persist repair provenance before the UI is notified.
        if (journal && !journalError) {
          try {
            journal.recordRepairHistory({ runId, entry });
          } catch (error) {
            journalError =
              error instanceof Error ? error.message : String(error);
          }
        }
        if (
          !repairReplan.history.some((existing) => existing.id === entry.id)
        ) {
          repairReplan.history.push(entry);
        }
        repairReplan.repairAttempts = repairReplan.history.length;
      },
      onState: (next: SubtaskExecutionRecord[]) => {
        records = next;
        repairReplan.repairAttempts = next.reduce(
          (sum: number, record: SubtaskExecutionRecord) =>
            sum + record.repairTurns,
          0,
        );
        const blockedRecord = next.find(
          (record) => record.status === "blocked" && record.decisionReason,
        );
        if (blockedRecord?.decisionReason) {
          repairReplan.decisionReason = blockedRecord.decisionReason;
        }
        emit();
      },
    };
    const plannerExtra: Partial<PlanActCallerInput> = plannerRouting
      ? {
          plannerExecutor: {
            planner: plannerRouting.planner,
            executor: plannerRouting.executor,
            architectureDecisions: plannerDecisions,
            constraints: plannerConstraints,
            plannerUsage,
            plannerConfig: plannerRouting.plannerConfig,
            executorConfig: plannerRouting.executorConfig,
            minContextTokens: workerMinContextTokens(extras.config),
            outputReserveTokens: WORKER_MAX_OUTPUT_TOKENS,
          },
          isolation: {
            delegation: issueDelegationGrant({
              sessionId: extras.sessionId ?? "",
              capability: "delegate",
              capabilities: ["delegate"],
              maxDepth: 1,
            }),
            workspacePolicy: {
              authorize: (target: string) => {
                if (
                  isOutsideWorkspacePath(target) ||
                  !resolvesInsideWorkspace(target, localWorkspaceDirs)
                )
                  throw new Error(
                    `Worker file access denied: ${target} is outside the workspace`,
                  );
                return target;
              },
            },
            artifactStore: createMemoryArtifactStore(),
          },
          replan: {
            maxReplans: 2,
            propose: async ({
              stall,
              records: priorRecords,
              nextPlanVersion,
            }) => {
              const invoked = await invokePlannerConfig(plannerRouting!, {
                signal: extras.abortSignal,
                maxTokens: 4096,
                prompt: [
                  "You are the planner replanning a stalled approved decomposition. Return a revised task graph for the remaining work only. Do not change the objective, do not redispatch completed tasks, do not add write tasks.",
                  `Objective: ${validation.plan.objective}`,
                  `Stall signals: ${JSON.stringify(stall.signals)}`,
                  `Records: ${JSON.stringify(priorRecords.map((record) => ({ id: record.id, status: record.status, summary: record.result?.summary, blockers: record.result?.blockers })))}`,
                  `Next plan version: ${nextPlanVersion}`,
                  'Return JSON only, a decomposition plan: {"schemaVersion":1,"objective":"...","subtasks":[{"id":"...","objective":"...","acceptanceCriteria":["..."],"dependencies":[],"requiredReadCapabilities":["read_file"],"files":["..."],"risk":"low","budget":{"contextTokens":8000,"toolCalls":8,"timeSeconds":300}}]}',
                ].join("\n"),
              });
              const start = invoked.text.indexOf("{");
              const end = invoked.text.lastIndexOf("}");
              if (start < 0 || end <= start)
                throw new Error("Planner replan returned no JSON task graph");
              const parsed = JSON.parse(
                invoked.text.slice(start, end + 1),
              ) as Record<string, unknown>;
              return parsed.plan ?? parsed;
            },
          },
        }
      : {};
    const { workflow, execution } = await runProductionPhaseWorkflow({
      runId,
      planVersion,
      plan: validation.plan,
      planHash: validation.planHash,
      idempotencyKey: submitInput.idempotencyKey,
      claimsPath: journalDir() + "/phase-claims.sqlite",
      planAct: plannerRouting
        ? new ModulePlanExecutionService({ journal })
        : planActCaller,
      planActInput: () => {
        const {
          planInput: _planInput,
          idempotencyKey: _key,
          runId: _runId,
          planVersion: _version,
          ...rest
        } = submitInput;
        return { ...rest, ...plannerExtra };
      },
      onPhase: (phase) =>
        appendSessionLog(
          "decomposition.phase",
          { runId, phase },
          extras.sessionId,
        ),
    });
    if (!execution) {
      throw new Error(
        `Native phase workflow ${workflow.status}: ${workflow.errors.join("; ") || "no execution result"}`,
      );
    }
    result = execution;
  } catch (error) {
    const executionMessage = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 512);
    executionError = executionMessage;
    const aborted = extras.abortSignal?.aborted === true;
    const terminalStatus = aborted ? "cancelled" : "blocked";
    const terminalStatuses = new Set([
      "completed",
      "blocked",
      "failed",
      "cancelled",
      "timed_out",
      "budget_exhausted",
      "interrupted",
    ]);
    records = records.map((record) =>
      terminalStatuses.has(record.status)
        ? record
        : {
            ...record,
            status: terminalStatus,
            decisionReason: executionMessage,
            result: emptyWorkerResult(terminalStatus, executionMessage, [
              executionMessage,
            ]),
          },
    );
    const completed = records.filter(
      (record) => record.status === "completed",
    ).length;
    result = {
      mode: "decomposed",
      notice: aborted
        ? `Decomposition cancelled: ${executionError}`
        : `Decomposition blocked: ${executionError}`,
      workersStarted: Math.max(
        liveWorkers.size,
        records.filter((record) => record.attempt > 0).length,
      ),
      records,
      repairHistory: records.flatMap((record) => record.repairHistory ?? []),
      synthesis: {
        schemaVersion: 1,
        conflicts: [],
        status: completed > 0 ? "partial" : aborted ? "failed" : "blocked",
        objective: validation.plan.objective,
        text: executionError,
        totals: {
          contextTokens: records.reduce(
            (sum, record) => sum + record.usage.contextTokens,
            0,
          ),
          toolCalls: records.reduce(
            (sum, record) => sum + record.usage.toolCalls,
            0,
          ),
          tokens: records.reduce((sum, record) => sum + record.usage.tokens, 0),
          wallMs: records.reduce((sum, record) => sum + record.usage.wallMs, 0),
          repairTurns: records.reduce(
            (sum: number, record: SubtaskExecutionRecord) =>
              sum + record.repairTurns,
            0,
          ),
        },
        subtasks: records.map((record) => ({
          id: record.id,
          status: record.status,
          attempt: record.attempt,
          waitingReason: record.waitingReason,
          repairTurns: record.repairTurns,
          decisionReason: record.decisionReason,
          summary: record.result?.summary,
          findings: record.result?.findings ?? [],
          blockers: record.result?.blockers ?? [],
        })),
      },
      planHash: validation.planHash,
    };
  }
  records = result.records;
  // Deterministic verification (issue #19): evidence locations and
  // the completion claim are checked against the exact run,
  // attempt, and plan revision. No validation command is configured
  // for a read-only plan, so that check is NOT RUN, and repository
  // commands stay gated by the M5 isolation policy.
  try {
    const requiredLocations: string[] = [];
    const presentLocations: string[] = [];
    for (const record of records) {
      for (const finding of record.result?.findings ?? []) {
        for (const evidence of finding.evidence) {
          const location = evidence.line
            ? `${evidence.path}:${evidence.line}`
            : evidence.path;
          requiredLocations.push(location);
          if (evidence.verified === true) {
            presentLocations.push(location);
          }
        }
      }
    }
    let cwd = ".";
    try {
      const dirs = await extras.ide.getWorkspaceDirs();
      cwd = dirs[0] ?? ".";
    } catch {
      cwd = ".";
    }
    verification = await verifyDeterministically({
      runId,
      attempt: Math.max(1, ...records.map((record) => record.attempt)),
      revision: validation.planHash,
      cwd,
      claim: {
        completed: result.synthesis?.status === "completed",
        summary: result.synthesis?.text.slice(0, 512),
      },
      diff: { expected: false, changedFiles: [], allowedScope: [] },
      evidence: { requiredLocations, presentLocations },
      commands: [
        {
          id: "validation-commands",
          command: "configured test, typecheck, and lint commands",
          required: false,
          configured: false,
        },
      ],
    });
    if (journal && !journalError) {
      try {
        for (const check of verification.checks) {
          journal.recordCheckProvenance({
            runId,
            attempt: check.attempt,
            checkId: check.id,
            provenanceRef: `check:${check.id}:${check.revision}`,
            status: check.outcome,
            record: check,
          });
        }
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    const assessment = assessVerificationFailure({
      checks: verification.checks,
      expected: {
        runId,
        attempt: verification.attempt,
        revision: validation.planHash,
      },
      repairHistory: repairReplan.history,
      budgetExhausted: records.some(
        (record) => record.status === "budget_exhausted",
      ),
    });
    if (assessment.action !== "none") {
      repairReplan.decisionReason = assessment.decisionReason;
      // The executor already used its in-run bounded repair path.
      // A remaining verification failure is visibly BLOCKED here,
      // never an implied unbounded auto-repair loop.
      repairReplan.blocked = {
        evidenceCheckIds: assessment.originatingCheckIds,
        nextAction:
          assessment.nextAction ??
          "Retry the failed subtask explicitly within the two-repair cap, or review the verification evidence and decide manually.",
      };
    }
  } catch (error) {
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 512);
    repairReplan.decisionReason =
      repairReplan.decisionReason ?? `Verification blocked: ${message}`;
    repairReplan.blocked = repairReplan.blocked ?? {
      evidenceCheckIds: [],
      nextAction:
        "Review the worker evidence manually. No automatic retry was started.",
    };
  }
  const snapshot = buildSnapshot();
  const notice = (
    repairReplan.blocked
      ? `${result.notice} BLOCKED: ${repairReplan.decisionReason ?? ""} Next action: ${repairReplan.blocked.nextAction}`
      : result.notice
  ).slice(0, 2000);
  const terminalSnapshot = {
    ...snapshot,
    status: result.synthesis?.status ?? "blocked",
    synthesis: buildActHandoff({
      objective: validation.plan.objective,
      maxChars: Math.min(20000, (fleetModelContext(extras.llm) ?? 32768) * 2),
      records: records.map((record) => ({
        ...record,
        toolsCalled: liveWorkers.get(record.id)?.toolsCalled ?? [],
      })),
    }).slice(0, 20000),
    synthesisState: result.synthesis
      ? {
          status: result.synthesis.status,
          objective: result.synthesis.objective.slice(0, 600),
          totals: {
            contextTokens: Math.min(
              10_000_000,
              Math.max(0, result.synthesis.totals.contextTokens),
            ),
            toolCalls: Math.min(
              100_000,
              Math.max(0, result.synthesis.totals.toolCalls),
            ),
            tokens: Math.min(
              10_000_000,
              Math.max(0, result.synthesis.totals.tokens),
            ),
            wallMs: Math.min(
              86_400_000,
              Math.max(0, result.synthesis.totals.wallMs),
            ),
            ...(result.synthesis.totals.costUsd === undefined
              ? {}
              : {
                  costUsd: Math.min(
                    1_000_000,
                    Math.max(0, result.synthesis.totals.costUsd),
                  ),
                }),
            repairTurns: Math.min(
              32,
              Math.max(0, result.synthesis.totals.repairTurns),
            ),
          },
          subtasks: result.synthesis.subtasks.map((subtask) => ({
            id: subtask.id,
            title: (
              validation.plan.subtasks.find((task) => task.id === subtask.id)
                ?.objective ?? subtask.id
            ).slice(0, 300),
            status: subtask.status,
            attempt: subtask.attempt,
            waitingReason: subtask.waitingReason?.slice(0, 512),
            repairTurns: subtask.repairTurns,
            decisionReason: subtask.decisionReason?.slice(0, 512),
            blockers: subtask.blockers
              ?.slice(0, 8)
              .map((blocker) => blocker.slice(0, 400)),
          })),
          ...synthesisDependencies(
            snapshot.workers as unknown as Array<Record<string, unknown>>,
          ),
        }
      : undefined,
    verification: verification
      ? {
          outcome: verification.outcome,
          checks: verification.checks.slice(0, 64).map((check) => ({
            id: check.id.slice(0, 128),
            outcome: check.outcome,
            evidenceKind: check.evidenceKind.slice(0, 64),
            reason: (check.reason ?? "").slice(0, 512),
          })),
        }
      : undefined,
    repairReplan,
    notice,
    workersStarted: result.workersStarted,
  };
  if (journal && !journalError) {
    try {
      journal.append({
        runId,
        type: "run_completed",
        payload: {
          status: terminalSnapshot.synthesisState?.status ?? "blocked",
          synthesisState: terminalSnapshot.synthesisState,
          workersStarted: result.workersStarted,
          notice: notice.slice(0, 512),
          workers: terminalSnapshot.workers.map((worker) => ({
            workerId: worker.workerId,
            title: worker.title,
            status: worker.status,
            blocker:
              worker.result?.blockers[0] ??
              worker.decisionReason ??
              worker.waitingReason,
          })),
        },
      });
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
      terminalSnapshot.persistence = {
        durable: false,
        degraded: true,
        error: journalError.slice(0, 512),
      };
    }
  }
  appendSessionLog(
    "decomposition.plan.completed",
    {
      runId,
      status: terminalSnapshot.synthesisState?.status ?? "blocked",
      synthesisState: terminalSnapshot.synthesisState,
      workersStarted: result.workersStarted,
      workers: terminalSnapshot.workers.map((worker) => ({
        id: worker.workerId,
        status: worker.status,
        machine: worker.fleet?.machine,
        modelId: worker.fleet?.modelId,
        modelIdentityId: worker.fleet?.modelIdentityId,
      })),
    },
    extras.sessionId,
  );
  const content = emit(terminalSnapshot);
  return [
    {
      name: "Delegate Research",
      description:
        "Read-only decomposition synthesis. Synthesize your answer only from the typed findings and evidence in this snapshot, cite file and line evidence, and report blockers, waiting reasons, and non-completed subtasks as partial, never as completed work. Evidence with verified=false is unconfirmed.",
      content,
    },
  ];
}

/**
 * Evidence-linked replan path (issue #20, M3.S3). A replan argument
 * carries the previous plan, the proposed plan, and the originating
 * verifier checks. Stale or inferred evidence is rejected before
 * any prompt. Scope, cost, paid or cloud origin, capability, and
 * write changes prompt Allow or Deny through the existing toast
 * seam, with pending approval journaled before the prompt so a
 * restart reconciles as pending-approval, never auto-approved.
 * Denial blocks with zero replan workers. An approved read-to-write
 * transition still never executes here: writes route only through
 * the M5 isolation boundary.
 */
async function delegateReplanImpl(
  replanInput: unknown,
  extras: Parameters<ToolImpl>[1],
): Promise<ContextItem[]> {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  const enabled = availability.researchPlanDecomposition.active;
  const input =
    replanInput !== null && typeof replanInput === "object"
      ? (replanInput as Record<string, unknown>)
      : {};
  const previousPlan = input.previousPlan ?? input.currentPlan;
  const proposedPlan = input.plan ?? input.proposedPlan;
  const checks = parseCheckRecords(
    input.originatingChecks ?? input.checks ?? [],
  );
  const originatingCheckIds = Array.isArray(input.originatingCheckIds)
    ? input.originatingCheckIds.filter(
        (id): id is string => typeof id === "string",
      )
    : checks.map((check) => check.id);
  const currentPlanVersion =
    typeof input.previousPlanVersion === "number"
      ? input.previousPlanVersion
      : typeof input.currentPlanVersion === "number"
        ? input.currentPlanVersion
        : 1;
  const runId = `plan-${extras.toolCallId ?? Date.now()}`;
  const journal =
    extras.config.experimental?.enableSubagentsPhaseC === true
      ? new WorkerJournal()
      : undefined;
  let journalError: string | undefined;
  const state: RepairReplanState = {
    schemaVersion: 1,
    repairAttempts: 0,
    replanCount: 1,
    planVersion: currentPlanVersion + 1,
    history: [],
  };
  const blockedItem = (notice: string): ContextItem[] => [
    {
      name: "Delegate Research",
      description:
        "Replan blocked. No replan workers started. Report the blocker, decision reason, and next action to the user, never present the replan as executed.",
      content: JSON.stringify({
        mode: "blocked",
        notice,
        workersStarted: 0,
        repairReplan: state,
        checks: checks.map((check) => ({
          id: check.id,
          outcome: check.outcome,
          evidenceKind: check.evidenceKind,
          reason: check.reason,
        })),
      }),
    },
  ];
  if (!enabled) {
    state.decisionReason = availability.researchPlanDecomposition.explanation;
    state.blocked = {
      evidenceCheckIds: originatingCheckIds,
      nextAction:
        "Enable the required research-plan capabilities in Settings > Subagents, or continue as a single agent.",
    };
    return blockedItem(state.decisionReason);
  }
  const currentValidation = validateDecompositionPlan(previousPlan);
  const expectedRaw =
    input.expected !== null && typeof input.expected === "object"
      ? (input.expected as Record<string, unknown>)
      : {};
  const expected = {
    runId:
      typeof expectedRaw.runId === "string"
        ? expectedRaw.runId
        : (checks[0]?.runId ?? runId),
    attempt:
      typeof expectedRaw.attempt === "number"
        ? expectedRaw.attempt
        : (checks[0]?.attempt ?? 1),
    revision:
      typeof expectedRaw.revision === "string"
        ? expectedRaw.revision
        : currentValidation.ok
          ? currentValidation.planHash
          : (checks[0]?.revision ?? ""),
  };
  const proposal = validateReplanProposal({
    currentPlan: previousPlan,
    proposedPlan,
    checks,
    expected,
    originatingCheckIds,
    currentPlanVersion,
    currentOrigin:
      typeof input.currentOrigin === "string" ? input.currentOrigin : undefined,
    proposedOrigin:
      typeof input.proposedOrigin === "string"
        ? input.proposedOrigin
        : undefined,
    requestedMode:
      input.requestedMode === "write" || input.mode === "write"
        ? "write"
        : "read-only",
    remainingBudget:
      input.remainingBudget !== null &&
      typeof input.remainingBudget === "object"
        ? (input.remainingBudget as {
            contextTokens: number;
            toolCalls: number;
            timeSeconds: number;
            costUsd?: number;
          })
        : undefined,
  });
  if (!proposal.ok) {
    state.decisionReason = `Replan rejected: ${proposal.errors.join("; ")}`;
    state.approval = {
      schemaVersion: 1,
      id: `approval-${runId}`,
      kind: "replan",
      status: "blocked",
      reasons: [],
      decisionReason: state.decisionReason,
      originatingCheckIds,
      planVersion: state.planVersion,
      requestedAt: Date.now(),
      nextAction:
        "Supply executed verifier evidence for the exact run, attempt, and revision proving an assumption or dependency was wrong.",
    };
    state.blocked = {
      evidenceCheckIds: originatingCheckIds,
      nextAction: state.approval.nextAction as string,
    };
    if (journal) {
      try {
        journal.recordApprovalState({ runId, approval: state.approval });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    return blockedItem(
      `${state.decisionReason}${journalError ? ` Journal degraded: ${journalError}` : ""}`,
    );
  }

  state.planVersion = proposal.planVersion;
  state.decisionReason = proposal.decisionReason;
  let approval: ApprovalState | undefined;
  if (proposal.requiresApproval) {
    approval = {
      schemaVersion: 1,
      id: `approval-${runId}`,
      kind: proposal.writeTransition ? "read-to-write" : "replan",
      status: "pending",
      reasons: proposal.approvalReasons,
      decisionReason: proposal.decisionReason,
      originatingCheckIds: proposal.originatingCheckIds,
      planVersion: proposal.planVersion,
      proposedPlanHash: proposal.planHash,
      requestedAt: Date.now(),
      nextAction: "Waiting for explicit approval.",
    };
    state.approval = approval;
  }
  if (journal) {
    try {
      journal.append({
        runId,
        type: "run_created",
        payload: {
          titles: proposal.plan.subtasks.map((task) =>
            task.objective.slice(0, 80),
          ),
          workerIds: proposal.plan.subtasks.map((task) => task.id),
        },
      });
      for (const check of checks) {
        journal.recordCheckProvenance({
          runId,
          attempt: check.attempt,
          checkId: check.id,
          provenanceRef: `check:${check.id}:${check.revision}`,
          status: check.outcome,
          record: check,
        });
      }
      journal.recordPlanVersion({
        runId,
        planVersion: proposal.planVersion,
        planHash: proposal.planHash,
        subtaskIds: proposal.plan.subtasks.map((task) => task.id),
        parentPlanVersion: currentPlanVersion,
        originatingCheckIds: proposal.originatingCheckIds,
        decisionReason: proposal.decisionReason,
        approvalReasons: proposal.approvalReasons,
        plan: proposal.plan,
      });
      if (approval) {
        // Pending approval is durable before the prompt is shown.
        journal.recordApprovalState({ runId, approval });
      }
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }
  const emitApprovalSnapshot = () => {
    if (!extras.toolCallId || !extras.onPartialOutput) {
      return;
    }
    const snapshot: WorkerRunSnapshot = {
      runId,
      sessionId: extras.sessionId,
      toolCallId: extras.toolCallId,
      createdAt: Date.now(),
      workers: proposal.plan.subtasks.map((task) => ({
        workerId: task.id,
        subtaskId: task.id,
        attempt: 1,
        runId,
        title: task.objective.slice(0, 80) || task.id,
        status: "queued" as const,
        modelTitle: extras.llm.title ?? extras.llm.model,
        modelLocation: modelLocation(extras.llm),
        elapsedMs: 0,
        tokensUsed: 0,
        contextTokens: 0,
        toolsAllowed: [...task.requiredReadCapabilities, "submit_result"],
        toolsCalled: [],
        validationFailures: 0,
        waitingReason:
          state.approval?.status === "pending"
            ? "Waiting for replan approval."
            : state.blocked?.nextAction,
        repairAttempts: 0,
        decisionReason: state.decisionReason,
        mode: "read" as const,
      })),
      persistence: journal
        ? journalError
          ? { durable: false, degraded: true, error: journalError }
          : { durable: true, degraded: false }
        : undefined,
      checks,
      repairReplan: { ...state, history: [...state.history] },
    };
    extras.onPartialOutput({
      toolCallId: extras.toolCallId,
      contextItems: [snapshotItem(snapshot)],
    });
  };
  emitApprovalSnapshot();

  if (approval) {
    let approved = false;
    try {
      approved =
        (await extras.ide.showToast(
          "warning",
          replanApprovalPrompt(approval),
          "Allow",
          "Deny",
        )) === "Allow";
    } catch {
      approved = false;
    }
    approval = decideApproval(approval, approved);
    state.approval = approval;
    if (journal && !journalError) {
      try {
        journal.recordApprovalState({ runId, approval });
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    if (!approved) {
      state.blocked = {
        evidenceCheckIds: proposal.originatingCheckIds,
        nextAction: approval.nextAction as string,
      };
      emitApprovalSnapshot();
      return blockedItem(
        `Replan denied by the user. No replan workers started. ${approval.nextAction}`,
      );
    }
  }
  if (proposal.writeTransition) {
    state.blocked = {
      evidenceCheckIds: proposal.originatingCheckIds,
      nextAction:
        "Route the approved write only through the M5 isolation boundary (delegate_write after M5.S1 isolation). The read-only plan path started no write workers.",
    };
    emitApprovalSnapshot();
    return blockedItem(
      `Read-to-write transition approved, but write execution is gated by the M5 isolation boundary. No workers started in the read-only plan path. Next action: ${state.blocked.nextAction}`,
    );
  }
  return delegatePlanImpl(proposedPlan, extras, {
    planVersion: proposal.planVersion,
    parentPlanVersion: currentPlanVersion,
    replanCount: 1,
    originatingCheckIds: proposal.originatingCheckIds,
    approvalState: approval,
    decisionReason: proposal.decisionReason,
    approvalReasons: proposal.approvalReasons,
    runId,
    journal,
    journalError,
    skipJournalSetup: journal !== undefined,
  });
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function snapshotItem(snapshot: unknown): ContextItem {
  return {
    name: "Delegate Research",
    description:
      "Typed read-only worker results. Synthesize from findings and cite file and line evidence. Evidence with verified=false is model-reported and unconfirmed, do not present it as confirmed. Blockers and non-completed statuses are partial, not completed work.",
    content: JSON.stringify(snapshot),
  };
}

/**
 * Accept the task list in the shapes small local models actually emit:
 * a native array, a JSON string, a system-message arg_1 string, or a
 * single title and prompt pair. Anything else yields no tasks and the
 * caller fails with a clear message.
 */
export function parseDelegateTasks(args: unknown): WorkerTask[] {
  const record =
    args !== null && typeof args === "object"
      ? (args as Record<string, unknown>)
      : {};
  const candidates: unknown[] = [
    record.tasks,
    record.arg_1,
    record.task,
    record,
  ];
  for (const candidate of candidates) {
    const list = coerceTaskList(candidate);
    if (list.length > 0) {
      const workerIds = list
        .map((task) => task.workerId)
        .filter((workerId): workerId is string => workerId !== undefined);
      if (
        new Set(workerIds).size !== workerIds.length ||
        workerIds.some(
          (workerId) =>
            workerId.length > 64 ||
            !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workerId),
        )
      ) {
        return [];
      }
      return list;
    }
  }
  return [];
}

function coerceTaskList(candidate: unknown): WorkerTask[] {
  let value = candidate;
  if (typeof value === "string") {
    const trimmed = value.trim();
    try {
      value = JSON.parse(trimmed);
    } catch {
      try {
        // Small models emit escaped quotes inside the arg string.
        value = JSON.parse(
          trimmed
            .split(String.fromCharCode(92, 34))
            .join(String.fromCharCode(34)),
        );
      } catch {
        // fall through to substring extraction
      }
    }
    if (typeof value === "string") {
      const start = Math.min(
        ...["[", "{"].map((c) => {
          const i = trimmed.indexOf(c);
          return i === -1 ? trimmed.length : i;
        }),
      );
      const end = Math.max(trimmed.lastIndexOf("]"), trimmed.lastIndexOf("}"));
      if (end <= start) {
        return [];
      }
      try {
        value = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return [];
      }
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = (value as Record<string, unknown>).tasks;
      if (nested !== undefined) {
        return coerceTaskList(nested);
      }
    }
  }
  if (!Array.isArray(value)) {
    value = [value];
  }
  return (value as unknown[])
    .filter(
      (task): task is { title: string; prompt: string } =>
        task !== null &&
        typeof task === "object" &&
        typeof (task as { title?: unknown }).title === "string" &&
        typeof (task as { prompt?: unknown }).prompt === "string" &&
        (task as { prompt: string }).prompt.trim().length > 0 &&
        ((task as Record<string, unknown>).workerId === undefined ||
          (typeof (task as Record<string, unknown>).workerId === "string" &&
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(
              (task as Record<string, unknown>).workerId as string,
            ))),
    )
    .map((task) => {
      const workerId = (task as Record<string, unknown>).workerId;
      const paths = (task as Record<string, unknown>).paths;
      return {
        title: task.title.slice(0, 80),
        prompt: task.prompt,
        ...(typeof workerId === "string" ? { workerId } : {}),
        ...(Array.isArray(paths) &&
        paths.every((value) => typeof value === "string")
          ? { paths: paths as string[] }
          : {}),
      };
    });
}
