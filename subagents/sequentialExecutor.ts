import type { ILLM, Tool } from "../internal/index";
import {
  DecompositionBudgetLimits,
  DecompositionPlan,
  DecompositionSubtask,
  DEFAULT_DECOMPOSITION_LIMITS,
  DecompositionValidationOptions,
  validateDecompositionPlan,
} from "../internal/subagents/decompositionPlan";
import {
  buildTaskEnvelope,
  checkTypedWorkerResult,
  TaskEnvelope,
  isTerminalSubtaskStatus,
  SequentialSynthesis,
  SubtaskExecutionRecord,
  SubtaskUsage,
  synthesizeSequentialEvidence,
  waitingReasonFor,
  ZERO_USAGE,
} from "../internal/subagents/sequentialExecution";
import {
  FailureCategory,
  MAX_REPAIR_ATTEMPTS,
  RepairHistoryEntry,
  RepairOutcome,
} from "../internal/subagents/repairReplan";
import {
  deriveAttemptId,
  deriveRepairAttemptId,
  parseAttemptId,
  emptyWorkerResult,
  stampWorkerAttempt,
  WorkerResult,
  WorkerSnapshot,
  WorkerRoutingTrace,
  WorkerSchedulingState,
} from "../internal/subagents/workerResult";
import {
  buildReadOnlyWorkerPrompt,
  workerPromptBudget,
} from "../internal/subagents/workerPrompt";

import {
  PoolRequirement,
  ReservationManager,
  requirementFromSnapshot,
  DEFAULT_WORKER_LEASE_MS,
} from "../internal/subagents/admission";
import type { CapacitySnapshot } from "../internal/subagents/capacityTelemetry";
import type { ExecutorPacket, RoleAccounting, RoleModelIdentity } from "../internal/llm/modelRouter";
import { WorkerJournal } from "./journal";

import {
  registerOrchestrator,
  SubagentOrchestrator,
  WorkerToolExecutor,
} from "./orchestrator";
import { activeWorkerToolNames, guardWorkerPacketScope, workerToolDefinitions } from "./toolExecutor";

/**
 * Sequential read-only decomposition execution (issue #17, M2.S3).
 *
 * Subtasks run one at a time in validated dependency order through
 * the existing Phase A worker loop. No parallel scheduling in M2.
 * Each worker gets only its objective, acceptance criteria, required
 * read capabilities, and bounded typed findings from dependencies.
 * Invalid typed results get at most two bounded repair runs per
 * subtask across all retries (issue #20), then BLOCKED with the
 * evidence and next action. Repair history is provenance only and
 * never feeds adaptive routing. Blocked tools and unavailable
 * evidence stay blockers.
 */

export interface SubtaskRunOutcome {
  result: WorkerResult;
  usage: SubtaskUsage;
  worker?: WorkerSnapshot;
}

export interface WorkerFileAccessBoundary {
  kind: "read" | "write";
  filesInScope: readonly string[];
  scopeHash: string;
  authorize(intent: "read" | "write" | "list" | "delete", path: string): string;
}

export type SubtaskRunner = (args: {
  subtask: DecompositionSubtask;
  prompt: string;
  attempt: number;
  attemptId?: string;
  fence?: () => boolean;
  repair?: { errors: string[] };
  executorConfig?: unknown;
  executorSessionId?: string;
  fileAccess?: WorkerFileAccessBoundary;
  signal: AbortSignal;
  envelope?: TaskEnvelope;
  onWorkerSnapshot?: (worker: WorkerSnapshot) => void;
  onHeartbeat?: () => void;
}) => Promise<SubtaskRunOutcome>;

/**
 * Admission policy (issue #22, M4.S2). When present, independent
 * ready subtasks run concurrently, each holding atomic reservations
 * on every required pool before it starts. Pools come from issue
 * #21 capacity snapshots, so local and unknown capacity stay
 * serial and only trusted independent capacity parallelizes.
 * requirementsFor adds per-subtask pools, for example an MCP
 * tool-server pool, which constrains admission independently of
 * model capacity. The global manager is shared across runs, so
 * pool and global limits hold across concurrent plan runs too.
 */
export interface AdmissionOptions {
  pools: CapacitySnapshot[];
  perRunLimit?: number;
  globalLimit?: number;
  globalManager?: ReservationManager;
  leaseMs?: number;
  requirementsFor?: (subtask: DecompositionSubtask) => PoolRequirement[];
  prepareRequirementsFor?: (
    subtask: DecompositionSubtask,
    records: ReadonlyMap<string, SubtaskExecutionRecord>,
  ) => Promise<PoolRequirement[]>;
}

export interface SequentialExecutionResult {
  mode: "single-agent" | "decomposed";
  notice: string;
  workersStarted: number;
  records: SubtaskExecutionRecord[];
  repairHistory: RepairHistoryEntry[];
  synthesis?: SequentialSynthesis;
  planHash?: string;
  plannerExecutor?: { planner: RoleModelIdentity; executor: RoleModelIdentity; packets: ExecutorPacket[]; accounting: RoleAccounting };
}

/** Bounded relevant context for one worker. No parent transcript. */
export function buildSubtaskPrompt(
  plan: DecompositionPlan,
  subtask: DecompositionSubtask,
  records: ReadonlyMap<string, SubtaskExecutionRecord>,
): string {
  const dependencyResults = subtask.dependencies.flatMap((dependencyId) => {
    const result = records.get(dependencyId)?.result;
    if (!result) return [];
    return [
      [
        `Dependency ${dependencyId} typed result (${result.status}):`,
        result.summary,
        ...result.findings.map((finding) =>
          [
            `- ${finding.claim}`,
            ...finding.evidence.map(
              (evidence) =>
                `  - ${evidence.path}${evidence.line ? `:${evidence.line}` : ""} (${evidence.verified === true ? "verified" : "unverified"}): ${evidence.observation}`,
            ),
          ].join("\n"),
        ),
        ...(result.filesRead.length
          ? [`Files read: ${result.filesRead.join(", ")}`]
          : []),
        ...result.blockers.map((blocker) => `Blocker: ${blocker}`),
        ...(result.truncated
          ? [
              "Dependency result was visibly truncated by the worker result contract.",
            ]
          : []),
      ].join("\n"),
    ];
  });
  const built = buildReadOnlyWorkerPrompt({
    overallObjective: plan.objective,
    taskId: subtask.id,
    taskObjective: subtask.objective,
    relevantFiles: subtask.files ?? [],
    context: subtask.context,
    acceptanceCriteria: subtask.acceptanceCriteria,
    requiredReadCapabilities: subtask.requiredReadCapabilities.length ? subtask.requiredReadCapabilities : subtask.files?.length ? ["read_file", "grep_search"] : [],
    dependencyResults,
    maxChars: workerPromptBudget(subtask.budget.contextTokens).maxChars,
  });
  if (!built.ok) {
    throw new Error(built.error);
  }
  return built.prompt;
}

export class SequentialPlanExecutor {
  private readonly plan: DecompositionPlan;
  private readonly order: string[];
  private readonly runSubtask: SubtaskRunner;
  private readonly limits: DecompositionBudgetLimits;
  private readonly onState?: (records: SubtaskExecutionRecord[]) => void;
  private readonly modelId?: string;
  private readonly onRepairHistory?: (entry: RepairHistoryEntry) => void;
  private readonly records = new Map<string, SubtaskExecutionRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly admission?: AdmissionOptions;
  private readonly runId: string;
  private readonly planVersion: number;
  private readonly runReservations: ReservationManager;
  private readonly leaseRenewals = new Map<string, () => void>();
  private readonly capacityWaiting = new Map<string, string>();
  private readonly preparedAdmission = new Map<string, PoolRequirement[]>();
  private readonly inFlightBudget = {
    contextTokens: 0,
    toolCalls: 0,
    timeSeconds: 0,
  };
  private schedulerWake?: () => void;
  private aggregate: SubtaskUsage = { ...ZERO_USAGE, costUsd: 0 };
  workersStarted = 0;
  private currentFence?: () => boolean;

  constructor(args: {
    plan: DecompositionPlan;
    order: string[];
    runSubtask: SubtaskRunner;
    limits?: DecompositionBudgetLimits;
    onState?: (records: SubtaskExecutionRecord[]) => void;
    modelId?: string;
    /** Prior repair history for this run, so retries and restarts cannot reset the cap. */
    initialRepairHistory?: RepairHistoryEntry[];
    onRepairHistory?: (entry: RepairHistoryEntry) => void;
    admission?: AdmissionOptions;
    runId?: string;
    planVersion?: number;
  }) {
    this.plan = args.plan;
    this.order = args.order;
    this.runSubtask = args.runSubtask;
    this.limits = args.limits ?? DEFAULT_DECOMPOSITION_LIMITS;
    this.onState = args.onState;
    this.modelId = args.modelId;
    this.onRepairHistory = args.onRepairHistory;
    this.admission = args.admission;
    this.runId = args.runId ?? "plan-run";
    this.planVersion = args.planVersion ?? 1;
    this.runReservations = new ReservationManager({
      leaseMs: args.admission?.leaseMs ?? DEFAULT_WORKER_LEASE_MS,
    });
    for (const task of args.plan.subtasks) {
      const history = (args.initialRepairHistory ?? []).filter(
        (entry) => entry.subtaskId === task.id,
      );
      this.records.set(task.id, {
        id: task.id,
        objective: task.objective,
        status: task.dependencies.length > 0 ? "waiting" : "pending",
        attempt: 0,
        waitingReason: waitingReasonFor(task, this.records),
        usage: { ...ZERO_USAGE },
        repairTurns: history.length,
        repairHistory: history,
      });
    }
    this.refreshWaiting();
  }

  snapshotRecords(): SubtaskExecutionRecord[] {
    return this.order.map((id) =>
      structuredClone(this.records.get(id) as SubtaskExecutionRecord),
    );
  }

  synthesis(): SequentialSynthesis {
    return synthesizeSequentialEvidence(this.plan, this.snapshotRecords());
  }

  private emit(): void {
    this.refreshWaiting();
    this.onState?.(this.snapshotRecords());
  }

  private refreshWaiting(): void {
    for (const task of this.plan.subtasks) {
      const record = this.records.get(task.id);
      if (!record || isTerminalSubtaskStatus(record.status)) {
        continue;
      }
      if (record.status === "running" || record.status === "verifying" || record.status === "unknown") {
        record.waitingReason = undefined;
        continue;
      }
      const dependencyReason = waitingReasonFor(task, this.records);
      const capacityReason = this.capacityWaiting.get(task.id);
      record.waitingReason = dependencyReason ?? capacityReason;
      record.status = record.waitingReason ? "waiting" : "pending";
    }
  }

  /** Cancel one subtask without touching independent subtasks. */
  cancelSubtask(id: string): boolean {
    const record = this.records.get(id);
    if (!record || isTerminalSubtaskStatus(record.status)) {
      return false;
    }
    const controller = this.controllers.get(id);
    if (controller) {
      controller.abort();
      return true;
    }
    record.status = "cancelled";
    record.waitingReason = undefined;
    this.capacityWaiting.delete(id);
    record.result = emptyWorkerResult(
      "cancelled",
      "Cancelled before it started.",
    );
    this.emit();
    this.schedulerWake?.();
    return true;
  }

  cancelAll(): number {
    let count = 0;
    for (const id of this.order) {
      if (this.cancelSubtask(id)) count++;
    }
    return count;
  }

  async run(parentSignal?: AbortSignal): Promise<SequentialSynthesis> {
    const onAbort = () => this.cancelAll();
    if (parentSignal?.aborted) {
      onAbort();
    } else {
      parentSignal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      this.emit();
      if (this.admission) {
        await this.scheduleAdmitted();
      } else {
        for (const id of this.order) {
          await this.executeOne(id);
        }
      }
      return this.synthesis();
    } finally {
      parentSignal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Explicit retry of one terminal non-completed subtask as a new
   * attempt, then blocked dependents whose dependencies now pass.
   */
  async retrySubtask(id: string): Promise<SequentialSynthesis> {
    const record = this.records.get(id);
    if (
      !record ||
      !isTerminalSubtaskStatus(record.status) ||
      record.status === "completed" ||
      record.status === "unknown"
    ) {
      return this.synthesis();
    }
    if (record.repairTurns >= MAX_REPAIR_ATTEMPTS || record.attempt >= 3) {
      // Bounded repair: explicit worker retries cannot loop past
      // the two-repair cap or three total attempts per subtask.
      record.status = "blocked";
      record.decisionReason =
        record.decisionReason ??
        `Repair limit reached (${MAX_REPAIR_ATTEMPTS} attempts). The subtask is BLOCKED and retries cannot reset the count.`;
      record.result = emptyWorkerResult("blocked", record.decisionReason, [
        record.decisionReason,
        "Next action: review the repair evidence manually or propose an evidence-linked replan.",
      ]);
      this.emit();
      return this.synthesis();
    }
    record.status = "pending";
    record.result = undefined;
    record.waitingReason = undefined;
    await this.executeWithAdmission(id, true);
    for (const nextId of this.order) {
      const next = this.records.get(nextId);
      if (next?.status === "blocked" && next.attempt === 0) {
        next.status = "waiting";
        next.result = undefined;
        await this.executeWithAdmission(nextId);
      }
    }
    return this.synthesis();
  }

  private effectiveSubtask(
    subtask: DecompositionSubtask,
  ): DecompositionSubtask | string {
    const remaining = {
      contextTokens:
        this.limits.maxContextTokens -
        this.aggregate.contextTokens -
        this.inFlightBudget.contextTokens,
      toolCalls:
        this.limits.maxToolCalls -
        this.aggregate.toolCalls -
        this.inFlightBudget.toolCalls,
      timeSeconds:
        this.limits.maxTimeSeconds -
        this.aggregate.wallMs / 1000 -
        this.inFlightBudget.timeSeconds,
    };
    const budget = {
      ...subtask.budget,
      contextTokens: Math.min(
        subtask.budget.contextTokens,
        remaining.contextTokens,
      ),
      toolCalls: Math.min(subtask.budget.toolCalls, remaining.toolCalls),
      timeSeconds: Math.min(subtask.budget.timeSeconds, remaining.timeSeconds),
    };
    if (
      budget.toolCalls < Math.min(6, subtask.budget.toolCalls) ||
      budget.contextTokens < Math.min(8000, subtask.budget.contextTokens) ||
      budget.timeSeconds < Math.min(60, subtask.budget.timeSeconds)
    ) {
      return `Aggregate budget headroom is too small for subtask ${subtask.id} (remaining context ${Math.max(0, Math.floor(remaining.contextTokens))}, tools ${Math.max(0, remaining.toolCalls)}, time ${Math.max(0, Math.floor(remaining.timeSeconds))}s).`;
    }
    return { ...subtask, budget };
  }

  private repairSubtask(subtask: DecompositionSubtask): DecompositionSubtask {
    const toolCalls = Math.min(
      subtask.budget.toolCalls,
      Math.max(4, Math.ceil(subtask.budget.toolCalls / 3)),
    );
    return {
      ...subtask,
      budget: {
        ...subtask.budget,
        toolCalls,
        contextTokens: subtask.budget.contextTokens,
        timeSeconds: Math.min(
          subtask.budget.timeSeconds,
          Math.max(60, Math.ceil(subtask.budget.timeSeconds / 3)),
        ),
      },
    };
  }

  private budgetBlocker(
    subtask: DecompositionSubtask,
    usage?: SubtaskUsage,
    options: { ignoreContextEstimate?: boolean } = {},
  ): string | undefined {
    const budget = subtask.budget;
    if (!usage) {
      if (budget.contextTokens <= 0) {
        return `Subtask ${subtask.id} has no context budget.`;
      }
      if (
        this.limits.maxCostUsd !== undefined &&
        budget.costUsd === undefined
      ) {
        return "Subtask cost is unknown and cannot bypass the aggregate cost cap.";
      }
      return undefined;
    }
    // Context usage is a history-size estimate, not spend. It is
    // recorded in usage and aggregate, but never erases typed
    // findings or blocks a validation repair on its own.
    if (
      !options.ignoreContextEstimate &&
      usage.contextTokens > budget.contextTokens
    ) {
      return `Context usage ${usage.contextTokens} exceeds subtask budget ${budget.contextTokens}.`;
    }
    if (usage.toolCalls > budget.toolCalls) {
      return `Tool calls ${usage.toolCalls} exceed subtask budget ${budget.toolCalls}.`;
    }
    if (usage.wallMs > budget.timeSeconds * 1000) {
      return `Wall time ${usage.wallMs}ms exceeds subtask budget ${budget.timeSeconds}s.`;
    }
    if (budget.costUsd !== undefined) {
      if (usage.costUsd === undefined) {
        return "Worker cost is unknown and cannot bypass the subtask cost budget.";
      }
      if (usage.costUsd > budget.costUsd) {
        return `Cost ${usage.costUsd} exceeds subtask budget ${budget.costUsd}.`;
      }
    }
    if (this.limits.maxCostUsd !== undefined) {
      if (this.aggregate.costUsd === undefined) {
        return "Aggregate cost is unknown and cannot bypass the cost cap.";
      }
      if (this.aggregate.costUsd > this.limits.maxCostUsd) {
        return `Aggregate cost exceeds limit ${this.limits.maxCostUsd}.`;
      }
    }
    return undefined;
  }

  private addUsage(usage: SubtaskUsage): void {
    this.aggregate = {
      contextTokens: this.aggregate.contextTokens + usage.contextTokens,
      toolCalls: this.aggregate.toolCalls + usage.toolCalls,
      tokens: this.aggregate.tokens + usage.tokens,
      wallMs: this.aggregate.wallMs + usage.wallMs,
      costUsd:
        this.aggregate.costUsd === undefined || usage.costUsd === undefined
          ? undefined
          : this.aggregate.costUsd + usage.costUsd,
    };
  }

  private async prepareAdmissionRequirements(
    id: string,
  ): Promise<PoolRequirement[]> {
    const cached = this.preparedAdmission.get(id);
    if (cached) {
      return cached;
    }
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    if (!subtask) {
      throw new Error(`Cannot resolve admission for unknown subtask ${id}.`);
    }
    const prepared = this.admission?.prepareRequirementsFor
      ? await this.admission.prepareRequirementsFor(subtask, this.records)
      : [];
    const requirements = [...this.requirementsFor(id), ...prepared];
    this.preparedAdmission.set(id, requirements);
    return requirements;
  }

  private blockPreparationFailure(id: string, error: unknown): void {
    const record = this.records.get(id);
    if (!record || isTerminalSubtaskStatus(record.status)) {
      return;
    }
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 512);
    const cancelled =
      (error instanceof Error && error.name === "AbortError") ||
      message.toLowerCase().includes("cancelled before model selection");
    record.status = cancelled ? "cancelled" : "blocked";
    record.waitingReason = undefined;
    record.decisionReason =
      message || "Model selection or resource admission failed.";
    record.result = emptyWorkerResult(
      cancelled ? "cancelled" : "blocked",
      record.decisionReason,
      [record.decisionReason],
    );
    this.capacityWaiting.delete(id);
    this.emit();
  }

  private leaseExpired(holderId: string): void {
    const id = holderId.split(":attempt-")[0];
    const record = this.records.get(id);
    if (record && !isTerminalSubtaskStatus(record.status)) {
      this.controllers.get(id)?.abort();
      record.status = "unknown";
      record.decisionReason = "Worker lease expired without heartbeat; outcome unknown, never completed.";
      record.result = emptyWorkerResult("blocked", record.decisionReason, [record.decisionReason]);
    }
  }

  private requirementsFor(id: string): PoolRequirement[] {
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    const pools = (this.admission?.pools ?? [])
      .filter((pool) => pool.kind === "model-host")
      .map(requirementFromSnapshot);
    const extra =
      subtask && this.admission?.requirementsFor
        ? this.admission.requirementsFor(subtask)
        : [];
    return [...pools, ...extra];
  }

  /**
   * Atomic admission across the per-run manager (pools, per-run
   * limit, MCP pools) and the shared global manager (same pools,
   * global limit). Both acquisitions are synchronous with no await
   * between them, and a global refusal releases the per-run
   * reservation, so admission is all-or-nothing.
   */
  private tryAdmit(
    id: string,
    requirements: PoolRequirement[] = this.requirementsFor(id),
  ): { ok: true; release: () => void; renew: () => void; isCurrent: () => boolean } | { ok: false; waitReason: string } {
    const holder = `${id}:attempt-${(this.records.get(id)?.attempt ?? 0) + 1}`;
    const perRunRequirements = [
      ...requirements,
      ...(this.admission?.perRunLimit !== undefined
        ? [
            {
              poolKey: "per-run:workers",
              capacity: this.admission.perRunLimit,
            },
          ]
        : []),
    ];
    const leaseMs = this.admission?.leaseMs ?? DEFAULT_WORKER_LEASE_MS;
    const onExpire = () => this.leaseExpired(holder);
    const perRun = this.runReservations.tryAcquire(holder, perRunRequirements, { leaseMs, priority: "background", onExpire });
    if (!perRun.ok) {
      return { ok: false, waitReason: perRun.waitReason };
    }
    const globalManager = this.admission?.globalManager;
    if (!globalManager) {
      return {
        ok: true,
        release: () => perRun.reservation.release(),
        renew: () => {
          if (!perRun.reservation.renew()) perRun.reservation.release();
        },
        isCurrent: () => perRun.reservation.checkGeneration(perRun.reservation.generation),
      };
    }
    const globalRequirements = [
      ...requirements,
      ...(this.admission?.globalLimit !== undefined
        ? [
            {
              poolKey: "global:workers",
              capacity: this.admission.globalLimit,
            },
          ]
        : []),
    ];
    const global = globalManager.tryAcquire(holder, globalRequirements, { leaseMs, priority: "background", onExpire });
    if (!global.ok) {
      perRun.reservation.release();
      return { ok: false, waitReason: global.waitReason };
    }
    return {
      ok: true,
      release: () => {
        global.reservation.release();
        perRun.reservation.release();
      },
      renew: () => {
        const globalCurrent = global.reservation.renew();
        const perRunCurrent = perRun.reservation.renew();
        if (!globalCurrent || !perRunCurrent) {
          global.reservation.release();
          perRun.reservation.release();
        }
      },
      isCurrent: () =>
        global.reservation.checkGeneration(global.reservation.generation) &&
        perRun.reservation.checkGeneration(perRun.reservation.generation),
    };
  }

  private startLeaseHeartbeat(id: string, renew: () => void): () => void {
    this.leaseRenewals.set(id, renew);
    return () => {
      this.leaseRenewals.delete(id);
    };
  }

  /** Run one subtask holding its reservations, released on every path. */
  private async executeWithAdmission(
    id: string,
    isRetry = false,
  ): Promise<void> {
    if (!this.admission) {
      await this.executeOne(id, isRetry);
      return;
    }
    for (;;) {
      const record = this.records.get(id);
      if (!record || isTerminalSubtaskStatus(record.status)) {
        this.capacityWaiting.delete(id);
        return;
      }
      let requirements: PoolRequirement[];
      try {
        requirements = await this.prepareAdmissionRequirements(id);
      } catch (error) {
        this.blockPreparationFailure(id, error);
        return;
      }
      const admitted = this.tryAdmit(id, requirements);
      if (admitted.ok) {
        this.capacityWaiting.delete(id);
        const stopHeartbeat = this.startLeaseHeartbeat(id, admitted.renew);
        try {
          await this.executeOne(id, isRetry, admitted.isCurrent);
        } finally {
          stopHeartbeat();
          admitted.release();
        }
        return;
      }
      if (this.capacityWaiting.get(id) !== admitted.waitReason) {
        this.capacityWaiting.set(id, admitted.waitReason);
        this.emit();
      }
      await this.waitForCapacityChange();
    }
  }

  private waitForCapacityChange(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        offRun();
        offGlobal();
        if (this.schedulerWake === done) {
          this.schedulerWake = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, 250);
      const offRun = this.runReservations.onRelease(done);
      const offGlobal =
        this.admission?.globalManager?.onRelease(done) ?? (() => {});
      this.schedulerWake = done;
    });
  }

  /**
   * Dependency-aware parallel scheduler (issue #22). Only subtasks
   * whose dependencies completed successfully are admitted, each
   * with reservations held for its whole execution including
   * repairs. Capacity-refused subtasks stay queued with an
   * explicit wait reason. Failed, blocked, or cancelled
   * dependencies mark dependents blocked and they never start.
   * Per-subtask cancellation touches only that subtask; global
   * cancellation reaches queued and running subtasks alike.
   */
  private async scheduleAdmitted(): Promise<void> {
    const running = new Map<string, Promise<void>>();
    const allTerminal = () =>
      this.order.every((id) => {
        const record = this.records.get(id);
        return record && isTerminalSubtaskStatus(record.status);
      });
    while (!allTerminal()) {
      let started = false;
      for (const id of this.order) {
        const record = this.records.get(id);
        const subtask = this.plan.subtasks.find((task) => task.id === id);
        if (
          !record ||
          !subtask ||
          running.has(id) ||
          isTerminalSubtaskStatus(record.status) ||
          waitingReasonFor(subtask, this.records) !== undefined
        ) {
          continue;
        }
        let requirements: PoolRequirement[];
        try {
          requirements = await this.prepareAdmissionRequirements(id);
        } catch (error) {
          this.blockPreparationFailure(id, error);
          started = true;
          continue;
        }
        const admitted = this.tryAdmit(id, requirements);
        if (!admitted.ok) {
          if (this.capacityWaiting.get(id) !== admitted.waitReason) {
            this.capacityWaiting.set(id, admitted.waitReason);
            this.emit();
          }
          continue;
        }
        this.capacityWaiting.delete(id);
        started = true;
        const stopHeartbeat = this.startLeaseHeartbeat(id, admitted.renew);
        const promise = (async () => {
          try {
            await this.executeOne(id, false, admitted.isCurrent);
          } finally {
            stopHeartbeat();
            admitted.release();
            running.delete(id);
            this.schedulerWake?.();
          }
        })();
        running.set(id, promise);
      }
      if (allTerminal()) {
        break;
      }
      if (running.size === 0 && !started) {
        const queuedForCapacity = this.order.some((id) => {
          const record = this.records.get(id);
          return (
            record &&
            !isTerminalSubtaskStatus(record.status) &&
            this.capacityWaiting.has(id)
          );
        });
        if (queuedForCapacity) {
          // Capacity is held outside this run (global pool). Stay
          // queued with the wait reason until a release or cancel.
          await this.waitForCapacityChange();
          continue;
        }
        // Nothing can start: remaining subtasks are blocked by
        // terminal dependencies. Mark them blocked, never start.
        for (const id of this.order) {
          const record = this.records.get(id);
          if (record && !isTerminalSubtaskStatus(record.status)) {
            await this.executeOne(id);
          }
        }
        break;
      }
      if (running.size > 0) {
        await this.waitForCapacityChange();
      }
    }
    await Promise.all([...running.values()]);
  }

  private async executeOne(id: string, isRetry = false, leaseFence?: () => boolean): Promise<void> {
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    const record = this.records.get(id);
    if (!subtask || !record || isTerminalSubtaskStatus(record.status)) {
      return;
    }
    const waiting = waitingReasonFor(subtask, this.records);
    if (waiting) {
      const depFailed = subtask.dependencies.some((dep) => {
        const depRecord = this.records.get(dep);
        return (
          depRecord &&
          isTerminalSubtaskStatus(depRecord.status) &&
          depRecord.status !== "completed"
        );
      });
      record.status = depFailed ? "blocked" : "waiting";
      record.waitingReason = waiting;
      if (depFailed) {
        record.result = emptyWorkerResult("blocked", waiting, [waiting]);
      }
      this.emit();
      return;
    }
    const effective = this.effectiveSubtask(subtask);
    const preBlocker =
      typeof effective === "string" ? effective : this.budgetBlocker(effective);
    if (typeof effective === "string" || preBlocker) {
      record.status = "budget_exhausted";
      record.result = emptyWorkerResult(
        "budget_exhausted",
        preBlocker ?? "Aggregate budget exhausted.",
        [preBlocker ?? "Aggregate budget exhausted."],
      );
      this.emit();
      return;
    }
    if (record.repairTurns >= MAX_REPAIR_ATTEMPTS) {
      record.status = "blocked";
      record.decisionReason = `Repair limit reached (${MAX_REPAIR_ATTEMPTS} attempts) for subtask ${id}. The subtask is BLOCKED and retries cannot reset the count.`;
      record.result = emptyWorkerResult("blocked", record.decisionReason, [
        record.decisionReason,
        "Next action: review the repair evidence manually or propose an evidence-linked replan.",
      ]);
      this.emit();
      return;
    }
    const prompt = buildSubtaskPrompt(this.plan, effective, this.records);
    if (Math.ceil(prompt.length / 4) > effective.budget.contextTokens) {
      const blocker = `Bounded worker context exceeds subtask context budget ${effective.budget.contextTokens}.`;
      record.status = "budget_exhausted";
      record.result = emptyWorkerResult("budget_exhausted", blocker, [blocker]);
      this.emit();
      return;
    }

    this.inFlightBudget.contextTokens += effective.budget.contextTokens;
    this.inFlightBudget.toolCalls += effective.budget.toolCalls;
    this.inFlightBudget.timeSeconds += effective.budget.timeSeconds;
    record.attempt += 1;
    record.status = "running";
    record.waitingReason = undefined;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.emit();
    try {
      let repairErrors: string[] | undefined;
      let pendingRepair:
        | {
            repairAttempt: number;
            failureCategory: FailureCategory;
            startedAt: number;
            errors: string[];
          }
        | undefined;
      const categoryFor = (errors: string[]): FailureCategory => {
        const text = errors.join(" ").toLowerCase();
        if (text.includes("out of scope")) return "scope-mismatch";
        if (text.includes("no evidence") || text.includes("unverified")) {
          return "missing-evidence";
        }
        return "unsupported-claim";
      };
      const finishRepair = (
        outcomeKind: RepairOutcome,
        outcome: SubtaskRunOutcome,
      ) => {
        if (!pendingRepair) {
          return;
        }
        const entry: RepairHistoryEntry = {
          schemaVersion: 1,
          id: `repair:${id}:${record.attempt}:${pendingRepair.repairAttempt}`,
          subtaskId: id,
          attempt: record.attempt,
          repairAttempt: pendingRepair.repairAttempt,
          failureCategory: pendingRepair.failureCategory,
          modelId: this.modelId ?? outcome.worker?.modelTitle,
          outcome: outcomeKind,
          tokens: outcome.usage.tokens,
          latencyMs: outcome.usage.wallMs,
          ...(outcome.usage.costUsd !== undefined
            ? { costUsd: outcome.usage.costUsd }
            : {}),
          checkIds: ["typed-result-check"],
          provenanceRef: `repair:${id}:attempt-${record.attempt}:repair-${pendingRepair.repairAttempt}`,
          startedAt: pendingRepair.startedAt,
          endedAt: Date.now(),
          reason: pendingRepair.errors.slice(0, 4).join("; ").slice(0, 512),
        };
        record.repairHistory = [...(record.repairHistory ?? []), entry];
        this.onRepairHistory?.(entry);
        pendingRepair = undefined;
      };
      for (;;) {
        if (leaseFence && !leaseFence()) {
          record.status = "unknown";
          record.decisionReason = "Worker lease expired without heartbeat; outcome unknown, never completed.";
          record.result = emptyWorkerResult("blocked", record.decisionReason, [record.decisionReason]);
          break;
        }
        this.workersStarted++;
        record.attemptId = deriveRepairAttemptId(this.runId, id, record.attempt, record.repairTurns);
        const attemptSubtask = repairErrors
          ? this.repairSubtask(effective)
          : effective;
        const envelope = buildTaskEnvelope({
          runId: this.runId,
          planVersion: this.planVersion,
          taskId: id,
          attemptId: deriveRepairAttemptId(this.runId, id, record.attempt, record.repairTurns),
          objective: attemptSubtask.objective,
          acceptanceCriteria: attemptSubtask.acceptanceCriteria,
          inputArtifacts: attemptSubtask.files ?? [],
          contextBudget: attemptSubtask.budget.contextTokens,
          requiredCapabilities: attemptSubtask.requiredReadCapabilities,
          allowedTools: [...new Set([...attemptSubtask.requiredReadCapabilities, ...attemptSubtask.writeCapabilities])],
          outputSchema: { type: "worker-result", schemaVersion: 1 },
          timeout: attemptSubtask.budget.timeSeconds,
        });
        let outcome: SubtaskRunOutcome;
        const fenceToken = { live: true };
        const attemptFence = () => fenceToken.live && !controller.signal.aborted && (leaseFence?.() ?? true);
        this.currentFence = attemptFence;
        try {
          outcome = await this.runSubtask({
            envelope,
            subtask: attemptSubtask,
            prompt: repairErrors
              ? `${prompt}\n\nYour previous typed result was rejected: ${repairErrors.join("; ")}. Repair budget is small: do not redo the full research. Verify only the cited evidence you need, then submit one corrected typed result with verified file and line evidence and an empty blockers array, or a blocked result naming the blocker.`
              : prompt,
            attempt: record.attempt,
            attemptId: deriveRepairAttemptId(this.runId, id, record.attempt, record.repairTurns),
            fence: attemptFence,
            repair: repairErrors ? { errors: repairErrors } : undefined,
            signal: controller.signal,
            onHeartbeat: () => this.leaseRenewals.get(id)?.(),
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const failedResult = emptyWorkerResult(
              controller.signal.aborted ? "cancelled" : "failed",
              controller.signal.aborted
                ? "Cancelled by the user."
                : "Worker failed.",
              [message.slice(0, 400)],
            );
          Object.assign(failedResult, { taskId: id, attemptId: envelope.attemptId });
          outcome = { result: failedResult, usage: { ...ZERO_USAGE } };
        } finally {
          fenceToken.live = false;
          if (this.currentFence === attemptFence) this.currentFence = undefined;
        }
        const outcomeAttempt = parseAttemptId(outcome.worker?.attemptId ?? (outcome.result as { attemptId?: string }).attemptId);
        if (outcomeAttempt && (outcomeAttempt.runId !== this.runId || outcomeAttempt.workerId !== id || outcomeAttempt.attempt !== record.attempt || outcomeAttempt.repairTurn !== record.repairTurns)) {
          const staleResult = emptyWorkerResult("blocked", "Stale worker result rejected: attempt identity does not match the current fenced attempt; outcome unknown, never completed.", ["Stale worker result rejected; outcome unknown."]);
          Object.assign(staleResult, { taskId: id, attemptId: envelope.attemptId });
          outcome = { ...outcome, worker: undefined, result: staleResult };
        }
        record.usage = {
          contextTokens:
            record.usage.contextTokens + outcome.usage.contextTokens,
          toolCalls: record.usage.toolCalls + outcome.usage.toolCalls,
          tokens: record.usage.tokens + outcome.usage.tokens,
          wallMs: record.usage.wallMs + outcome.usage.wallMs,
          costUsd:
            record.usage.costUsd === undefined &&
            outcome.usage.costUsd === undefined
              ? undefined
              : (record.usage.costUsd ?? 0) + (outcome.usage.costUsd ?? 0),
        };
        this.addUsage(outcome.usage);
        if (leaseFence && !leaseFence()) {
          record.status = "unknown";
          record.decisionReason = "Worker lease expired without heartbeat; outcome unknown, never completed.";
          record.result = emptyWorkerResult("blocked", record.decisionReason, [record.decisionReason]);
          Object.assign(record.result, { taskId: id, attemptId: deriveRepairAttemptId(this.runId, id, record.attempt, record.repairTurns) });
          break;
        }
        record.result = outcome.result;

        if (controller.signal.aborted) {
          finishRepair("blocked", outcome);
          if ((record.status as string) === "unknown") {
            record.result = emptyWorkerResult(
              "blocked",
              record.decisionReason ?? "Worker lease expired; outcome unknown, never completed.",
              [record.decisionReason ?? "Worker lease expired; outcome unknown."],
            );
            break;
          }
          record.status = "cancelled";
          record.result = emptyWorkerResult(
            "cancelled",
            "Cancelled by the user.",
          );
          break;
        }
        const budgetBlocker = this.budgetBlocker(attemptSubtask, outcome.usage, {
          ignoreContextEstimate: true,
        });
        if (budgetBlocker) {
          finishRepair("blocked", outcome);
          record.status = "budget_exhausted";
          record.decisionReason = budgetBlocker;
          record.result = emptyWorkerResult("budget_exhausted", budgetBlocker, [
            budgetBlocker,
            "Next action: approve a larger budget explicitly or continue as a single agent.",
          ]);
          break;
        }
        record.status = "verifying";
        this.emit();
        const check = checkTypedWorkerResult(outcome.result, subtask, envelope);
        if (check.ok && leaseFence && !leaseFence()) {
          record.status = "unknown";
          record.decisionReason = "Worker lease expired without heartbeat; outcome unknown, never completed.";
          record.result = emptyWorkerResult("blocked", record.decisionReason, [record.decisionReason]);
          break;
        }
        if (check.ok) {
          if (outcome.worker) stampWorkerAttempt(outcome.worker, this.runId, record.attempt, envelope.attemptId);
          outcome.result = { ...outcome.result, artifacts: outcome.result.artifacts ?? [], tests: outcome.result.tests ?? [] };
          record.result = outcome.result;
          finishRepair(
            outcome.result.status === "completed" ? "repaired" : "blocked",
            outcome,
          );
          record.status =
            outcome.result.status === "completed"
              ? "completed"
              : outcome.result.status;
          if (record.repairTurns > 0 && record.status === "completed") {
            record.decisionReason = `Repaired after ${record.repairTurns} repair attempt(s).`;
          }
          break;
        }
        finishRepair("still-failing", outcome);
        if (record.repairTurns < MAX_REPAIR_ATTEMPTS) {
          record.repairTurns += 1;
          repairErrors = check.errors;
          pendingRepair = {
            repairAttempt: record.repairTurns,
            failureCategory: categoryFor(check.errors),
            startedAt: Date.now(),
            errors: check.errors,
          };
          record.decisionReason = `Typed result failed deterministic checking. Repair attempt ${record.repairTurns} of ${MAX_REPAIR_ATTEMPTS}.`;
          this.emit();
          continue;
        }
        record.status = "blocked";
        record.decisionReason = `Typed worker result still fails deterministic checking after ${MAX_REPAIR_ATTEMPTS} repair attempts. The subtask is BLOCKED.`;
        record.result = emptyWorkerResult("blocked", record.decisionReason, [
          ...check.errors.slice(0, 8),
          "Next action: review the check evidence manually or propose an evidence-linked replan if an assumption or dependency is wrong.",
        ]);
        break;
      }
    } finally {
      this.inFlightBudget.contextTokens -= effective.budget.contextTokens;
      this.inFlightBudget.toolCalls -= effective.budget.toolCalls;
      this.inFlightBudget.timeSeconds -= effective.budget.timeSeconds;
      this.controllers.delete(id);
      if (!isRetry) {
        // Sequential order is the caller's loop; nothing parallel here.
      }
      this.emit();
    }
  }
}

/**
 * Flag and validation gate. Disabled or invalid starts zero workers
 * and restores ordinary single-agent behavior with a visible notice.
 */
export async function executeSequentialPlan(args: {
  enabled: boolean;
  planInput: unknown;
  runSubtask: SubtaskRunner;
  limits?: DecompositionBudgetLimits;
  validationOptions?: DecompositionValidationOptions;
  onState?: (records: SubtaskExecutionRecord[]) => void;
  parentSignal?: AbortSignal;
  onExecutor?: (executor: SequentialPlanExecutor) => void;
  modelId?: string;
  initialRepairHistory?: RepairHistoryEntry[];
  onRepairHistory?: (entry: RepairHistoryEntry) => void;
  admission?: AdmissionOptions;
  runId?: string;
  planVersion?: number;
}): Promise<SequentialExecutionResult> {
  if (!args.enabled) {
    return {
      mode: "single-agent",
      notice:
        "Decomposition is disabled, using the ordinary single-agent path. No workers started.",
      workersStarted: 0,
      records: [],
      repairHistory: [],
    };
  }
  const validation = validateDecompositionPlan(
    args.planInput,
    args.limits,
    args.validationOptions,
  );
  if (!validation.ok) {
    return {
      mode: "single-agent",
      notice: `Decomposition plan invalid (${validation.errors.join("; ")}), falling back to the single-agent path. No workers started.`,
      workersStarted: 0,
      records: [],
      repairHistory: [],
    };
  }
  const executor = new SequentialPlanExecutor({
    plan: validation.plan,
    order: validation.order,
    runSubtask: args.runSubtask,
    limits: args.limits,
    onState: args.onState,
    modelId: args.modelId,
    initialRepairHistory: args.initialRepairHistory,
    onRepairHistory: args.onRepairHistory,
    admission: args.admission,
    runId: args.runId,
    planVersion: args.planVersion,
  });
  args.onExecutor?.(executor);
  const synthesis = await executor.run(args.parentSignal);
  return {
    mode: "decomposed",
    notice: args.admission
      ? `Dependency-aware read-only decomposition ${synthesis.status}: ${validation.order.join(", ")}.`
      : `Sequential read-only decomposition ${synthesis.status}: ${validation.order.join(", ")}.`,
    workersStarted: executor.workersStarted,
    records: executor.snapshotRecords(),
    repairHistory: executor
      .snapshotRecords()
      .flatMap((record) => record.repairHistory ?? []),
    synthesis,
    planHash: validation.planHash,
  };
}

export interface PhaseASubtaskModelAssignment {
  llm: ILLM;
  capacitySnapshot?: CapacitySnapshot;
  routing?: WorkerRoutingTrace;
  scheduling?: WorkerSchedulingState;
}

/**
 * Phase A adapter: one subtask per orchestrator run, so the plan
 * cap of 8 subtasks is not cut by the Phase A parallel worker cap,
 * and execution stays strictly sequential. Tools are filtered to
 * the subtask required read capabilities, which are a subset of the
 * Phase A allowlist enforced again inside the orchestrator.
 */
export function createPhaseASubtaskRunner(deps: {
  llm: ILLM;
  modelForSubtask?: (
    subtask: DecompositionSubtask,
  ) => PhaseASubtaskModelAssignment | undefined;
  executeTool: WorkerToolExecutor;
  verifyEvidenceFile?: (path: string) => Promise<number | undefined>;
  recordDir?: string;
  journal?: WorkerJournal;
  sessionId?: string;
  runId?: string;
  minContextTokens?: number;
  onWorkerSnapshot?: (worker: WorkerSnapshot) => void;
}): SubtaskRunner {
  return async ({ subtask, prompt, attempt, attemptId, fence, signal, fileAccess, onWorkerSnapshot, onHeartbeat }) => {
    let lastProgress = "";
    const assignment = deps.modelForSubtask?.(subtask);
    const workerLlm = assignment?.llm ?? deps.llm;
    const activeTools = workerToolDefinitions(
      activeWorkerToolNames(deps.sessionId),
    );
    const tools: Tool[] = activeTools.filter((tool) =>
      subtask.requiredReadCapabilities.includes(
        tool.function.name as (typeof subtask.requiredReadCapabilities)[number],
      ),
    );
    const orchestrator = new SubagentOrchestrator({
      llm: workerLlm,
      capacitySnapshot: assignment?.capacitySnapshot,
      tools,
      executeTool: fileAccess
        ? async (toolName, toolArgs, toolSignal) => {
            const blocked = guardWorkerPacketScope(fileAccess, toolName, toolArgs);
            if (blocked) return blocked;
            return deps.executeTool(toolName, toolArgs, toolSignal);
          }
        : deps.executeTool,
      toolAllowlist: subtask.requiredReadCapabilities.filter((name) =>
        tools.some((tool) => tool.function.name === name),
      ),
      // Packet-only discovery: a plan listing only read_file still
      // needs active read-only search to find evidence, without
      // widening the tools offered to the model.
      evidencePacketTools: subtask.requiredReadCapabilities.length
        ? activeTools.map((tool) => tool.function.name)
        : [],
      maxWorkers: 1,
      maxStepsPerWorker: Math.max(12, Math.min(16, subtask.budget.toolCalls) + 8),
      submitAfterToolSteps: Math.max(6, Math.min(16, subtask.budget.toolCalls)),
      minContextTokens: deps.minContextTokens,
      runTimeoutMs: Math.max(1000, subtask.budget.timeSeconds * 1000),
      recordDir: deps.recordDir,
      journal: deps.journal,
      attempt,
      attemptId,
      fence,
      runId: deps.runId,
      verifyEvidenceFile: deps.verifyEvidenceFile,
      onSnapshot: (snapshot) => {
        const worker = snapshot.workers[0];
        if (worker) {
          const progress = `${worker.status}:${worker.toolsCalled.length}:${worker.tokensUsed}:${worker.contextTokens}`;
          if (progress !== lastProgress && (worker.status === "running" || worker.status === "verifying")) {
            lastProgress = progress;
            onHeartbeat?.();
          }
          if (assignment?.routing) {
            worker.routing = assignment.routing;
          }
          if (assignment?.scheduling) {
            worker.scheduling = assignment.scheduling;
          }
          onWorkerSnapshot?.(worker);
          deps.onWorkerSnapshot?.(worker);
        }
      },
    });
    const unregister = registerOrchestrator(orchestrator);
    try {
      const snapshot = await orchestrator.startRun(
        [
          {
            workerId: subtask.id,
            title: subtask.objective.slice(0, 80),
            prompt,
            budgetTokens: subtask.budget.contextTokens,
          },
        ],
        { sessionId: deps.sessionId, parentSignal: signal },
      );
      const worker = snapshot.workers[0];
      const rawResult = worker.result ?? emptyWorkerResult("failed", "Worker returned no result.");
      return {
        result: !rawResult.taskId && !rawResult.attemptId
          ? { ...rawResult, taskId: subtask.id, attemptId }
          : rawResult,
        usage: {
          contextTokens: worker.contextTokens,
          toolCalls: worker.toolsCalled.filter(
            (name) => name !== "submit_result",
          ).length,
          tokens: worker.tokensUsed,
          wallMs: worker.elapsedMs,
        },
        worker,
      };
    } finally {
      unregister();
    }
  };
}

// Tool callers depend on this boundary, not a stack-specific plan state machine.
export interface PlanActCallerInput {
  planInput: unknown;
  runSubtask: SubtaskRunner;
  idempotencyKey: string;
  runId: string;
  planVersion?: number;
  admission?: AdmissionOptions;
  limits?: DecompositionBudgetLimits;
  validationOptions?: DecompositionValidationOptions;
  parentSignal?: AbortSignal;
  onRepairHistory?: (entry: RepairHistoryEntry) => void;
  onState?: (records: SubtaskExecutionRecord[]) => void;
}

export interface PlanActCallerSubmission {
  runId: string;
  duplicate: boolean;
  promise: Promise<SequentialExecutionResult>;
}

export interface PlanActCaller {
  submit(input: PlanActCallerInput): PlanActCallerSubmission;
}

export interface PlanExecutionSnapshot {
  runId: string;
  planVersion: number;
  duplicate: boolean;
  settled: boolean;
  records: SubtaskExecutionRecord[];
  repairTurns: number;
  timeline: Array<{ seq: number; type: string; workerId?: string; attemptId?: string; ts: number }>;
}

export class PlanExecutionService implements PlanActCaller {
  private readonly runs = new Map<string, { snapshot: PlanExecutionSnapshot; promise: Promise<SequentialExecutionResult>; planHash?: string }>();
  private readonly byKey = new Map<string, string>();

  constructor(private readonly deps: { journal?: WorkerJournal } = {}) {}

  submit(args: PlanActCallerInput): PlanActCallerSubmission {
    const planVersion = args.planVersion ?? 1;
    const validation = validateDecompositionPlan(args.planInput, args.limits, args.validationOptions);
    const existingRunId = this.byKey.get(args.idempotencyKey);
    if (existingRunId && this.runs.has(existingRunId)) {
      const existing = this.runs.get(existingRunId)!;
      if (validation.ok && existing.planHash && existing.planHash !== validation.planHash) {
        throw new Error("Idempotency key already bound to a different plan version; refusing silent duplicate.");
      }
      return { runId: existingRunId, duplicate: true, promise: existing.promise };
    }
    if (!validation.ok) {
      const promise = executeSequentialPlan({ enabled: true, planInput: args.planInput, runSubtask: args.runSubtask, admission: args.admission, limits: args.limits, validationOptions: args.validationOptions, parentSignal: args.parentSignal, runId: args.runId, planVersion, onRepairHistory: args.onRepairHistory, onState: args.onState });
      return { runId: args.runId, duplicate: false, promise };
    }
    if (!this.deps.journal) throw new Error("Plan execution requires a durable journal; refusing dispatch without crash-safe claim.");
    const blockingClaim = (events: ReturnType<WorkerJournal["readAll"]>) => events.find((event) => {
      if (event.type !== "dispatch_claim" || event.payload.idempotencyKey !== args.idempotencyKey || event.payload.planExecution !== true) return false;
      const runEvents = events.filter((e) => e.runId === event.runId);
      if (runEvents.some((e) => e.type === "dispatch_claim_resolved" && e.payload.idempotencyKey === args.idempotencyKey && e.payload.resolution === "journal-failed-before-dispatch")) return false;
      const claimedAt = typeof event.payload.claimedAt === "number" ? event.payload.claimedAt : event.ts;
      const dispatched = runEvents.some((e) => e.type === "plan_version" || e.type === "worker_state" || e.type === "worker_result");
      return dispatched || Date.now() - claimedAt < 60_000;
    });
    const claimResult = this.deps.journal?.appendIfAbsent(
      { runId: args.runId, attempt: 1, type: "dispatch_claim", payload: { idempotencyKey: args.idempotencyKey, planExecution: true, planVersion, planHash: validation.planHash, runRef: args.runId, claimedAt: Date.now() } },
      (events) => !!blockingClaim(events));
    const claim = claimResult && !claimResult.appended ? blockingClaim(claimResult.events) : undefined;
    if (claim) {
      if ((typeof claim.payload.planHash === "string" && claim.payload.planHash !== validation.planHash) || (typeof claim.payload.planVersion === "number" && claim.payload.planVersion !== planVersion)) {
        throw new Error("Idempotency key already bound to a different plan version; refusing silent duplicate.");
      }
      const snapshot = this.restoredSnapshot(claim.runId, planVersion);
      const promise = Promise.resolve<SequentialExecutionResult>({
        mode: "decomposed",
        notice: "Duplicate plan submission returned existing backend run, no redispatch.",
        workersStarted: 0,
        records: snapshot.records,
        repairHistory: snapshot.records.flatMap((r) => r.repairHistory ?? []),
      });
      this.runs.set(claim.runId, { snapshot, promise, planHash: validation.planHash });
      this.byKey.set(args.idempotencyKey, claim.runId);
      return { runId: claim.runId, duplicate: true, promise };
    }
    const resolveClaim = (resolution: string) => {
      try { this.deps.journal?.append({ runId: args.runId, attempt: 1, type: "dispatch_claim_resolved", payload: { idempotencyKey: args.idempotencyKey, planExecution: true, resolution } }); } catch { /* stale claim-only recovery covers journal outage */ }
    };
    try {
      this.deps.journal?.recordPlanVersion({
        runId: args.runId, attempt: 1, planVersion, planHash: validation.planHash,
        subtaskIds: validation.plan.subtasks.map((t) => t.id), plan: validation.plan,
      });
    } catch (error) {
      resolveClaim("journal-failed-before-dispatch");
      throw error;
    }
    const initialRepairHistory = (this.deps.journal?.readAll() ?? [])
      .filter((event) => event.runId === args.runId && event.type === "repair_history")
      .map((event) => event.payload.entry)
      .filter((entry): entry is RepairHistoryEntry => !!entry && typeof entry === "object");
    const snapshot: PlanExecutionSnapshot = {
      runId: args.runId, planVersion, duplicate: false, settled: false,
      records: [], repairTurns: initialRepairHistory.length, timeline: [],
    };
    const workerPayload = (records: SubtaskExecutionRecord[]) => records.map((r) => ({
      workerId: r.id, attemptId: r.attemptId ?? deriveRepairAttemptId(args.runId, r.id, r.attempt, r.repairTurns),
      attempt: r.attempt, title: r.objective, objective: r.objective, status: r.status, result: r.result,
      usage: r.usage, repairTurns: r.repairTurns, waitingReason: r.waitingReason, decisionReason: r.decisionReason,
    }));
    let journalError: string | undefined;
    const promise = executeSequentialPlan({
      enabled: true, planInput: validation.plan, runSubtask: args.runSubtask,
      admission: args.admission, limits: args.limits, validationOptions: args.validationOptions,
      parentSignal: args.parentSignal, runId: args.runId, planVersion, initialRepairHistory,
      onRepairHistory: (entry) => {
        try { this.deps.journal?.recordRepairHistory({ runId: args.runId, entry }); } catch (error) { journalError = error instanceof Error ? error.message : String(error); }
        args.onRepairHistory?.(entry);
      },
      onState: (records) => {
        snapshot.records = structuredClone(records);
        try { this.deps.journal?.append({ runId: args.runId, attempt: 1, type: "worker_state", payload: { planExecutionRecords: true, workers: workerPayload(records) } }); } catch (error) { journalError = error instanceof Error ? error.message : String(error); }
        snapshot.repairTurns = records.reduce((sum, r) => sum + r.repairTurns, 0);
        args.onState?.(records);
      },
    }).then((result) => {
      snapshot.records = structuredClone(result.records);
      snapshot.settled = true;
      try { this.deps.journal?.append({ runId: args.runId, attempt: 1, type: "worker_state", payload: { planExecutionSettled: true, status: "settled", attemptIds: Object.fromEntries(result.records.map((r) => [r.id, r.attemptId ?? deriveRepairAttemptId(args.runId, r.id, r.attempt, r.repairTurns)])), workers: workerPayload(result.records) } }); } catch (error) { journalError = error instanceof Error ? error.message : String(error); }
      if (!journalError) resolveClaim("settled");
      snapshot.repairTurns = result.records.reduce((sum, r) => sum + r.repairTurns, 0);
      return journalError ? { ...result, notice: `${result.notice} Plan execution journal degraded: ${journalError}` } : result;
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      const records = snapshot.records.length ? snapshot.records : validation.plan.subtasks.map((t) => ({
        id: t.id, objective: t.objective, status: "blocked" as const, attempt: 0,
        waitingReason: `Plan execution failed before worker completion: ${message}`,
        usage: { ...ZERO_USAGE }, repairTurns: 0,
      }));
      snapshot.records = structuredClone(records);
      snapshot.settled = true;
      try { this.deps.journal?.append({ runId: args.runId, attempt: 1, type: "worker_state", payload: { planExecutionSettled: true, status: "settled", executionError: message, workers: workerPayload(records) } }); } catch { /* resolved below best effort */ }
      resolveClaim("execution-failed");
      return { mode: "decomposed" as const, notice: `Plan execution failed, claim resolved without redispatch: ${message}`, workersStarted: 0, records, repairHistory: initialRepairHistory, planHash: validation.planHash };
    });
    this.runs.set(args.runId, { snapshot, promise, planHash: validation.planHash });
    this.byKey.set(args.idempotencyKey, args.runId);
    return { runId: args.runId, duplicate: false, promise };
  }

  snapshot(runId: string): PlanExecutionSnapshot | undefined {
    const entry = this.runs.get(runId);
    const base = entry?.snapshot ?? this.restoredSnapshot(runId, 1);
    if (!entry && base.timeline.length === 0) return undefined;
    return {
      ...structuredClone(base),
      timeline: (this.deps.journal?.readAll() ?? [])
        .filter((event) => event.runId === runId)
        .map((event) => ({ seq: event.seq, type: event.type, workerId: event.workerId, attemptId: event.attemptId, ts: event.ts })),
    };
  }

  private restoredSnapshot(runId: string, planVersion: number): PlanExecutionSnapshot {
    const events = (this.deps.journal?.readAll() ?? []).filter((event) => event.runId === runId);
    const planEvent = [...events].reverse().find((event) => event.type === "plan_version");
    const subtaskIds = Array.isArray(planEvent?.payload.subtaskIds)
      ? planEvent.payload.subtaskIds.filter((id): id is string => typeof id === "string")
      : [];
    const repairHistory = events
      .filter((event) => event.type === "repair_history")
      .map((event) => event.payload.entry)
      .filter((entry): entry is RepairHistoryEntry => !!entry && typeof entry === "object");
    const planSubtasks = Array.isArray((planEvent?.payload.plan as { subtasks?: unknown[] } | undefined)?.subtasks)
      ? ((planEvent!.payload.plan as { subtasks: Array<Record<string, unknown>> }).subtasks)
      : [];
    const objectiveById = new Map(planSubtasks.filter((t) => typeof t.id === "string").map((t) => [t.id as string, typeof t.objective === "string" ? t.objective : t.id as string]));
    const latestStatus = new Map<string, string>();
    const latestWorker = new Map<string, Record<string, unknown>>();
    const latestResult = new Map<string, unknown>();
    const latestAttempt = new Map<string, number>();
    const expectedExternal = new Map<string, string>();
    for (const event of events) {
      if (event.type === "worker_state" && event.workerId && typeof event.payload.status === "string" && event.payload.status !== "settled") {
        if (typeof event.payload.externalTaskId === "string") expectedExternal.set(event.workerId, event.payload.externalTaskId);
        if (event.payload.status !== "completed" || latestStatus.get(event.workerId) !== "unknown")
          latestStatus.set(event.workerId, event.payload.status);
      }
      if (event.type === "worker_result" && event.workerId) {
        const result = event.payload.result as { status?: string; taskId?: string; attemptId?: string; provenance?: { source?: string; attemptId?: string; externalTaskId?: string } } | undefined;
        const external = expectedExternal.get(event.workerId);
        const base = deriveAttemptId(runId, event.workerId, event.attempt);
        const attemptOk = !!event.attemptId && (event.attemptId === base || event.attemptId.startsWith(`${base}:repair:`));
        if (attemptOk && result?.status === "completed" && result.taskId === event.workerId && result.attemptId === event.attemptId &&
          result.provenance?.source === "local-swarm-mcp" && result.provenance.attemptId === event.attemptId &&
          !!result.provenance.externalTaskId && event.payload.externalTaskId === result.provenance.externalTaskId &&
          (!external || result.provenance.externalTaskId === external)) {
          latestStatus.set(event.workerId, "completed");
          latestResult.set(event.workerId, result);
        }
      }
      const workers = Array.isArray(event.payload.workers) ? event.payload.workers as Array<Record<string, unknown>> : [];
      for (const w of workers) {
        if (typeof w.workerId !== "string" || typeof w.status !== "string") continue;
        const result = w.result as { status?: string; taskId?: string; attemptId?: string; provenance?: { attemptId?: string; externalTaskId?: string } } | undefined;
        const expectedAttemptId = typeof w.attemptId === "string" ? w.attemptId : deriveAttemptId(runId, w.workerId, typeof w.attempt === "number" ? w.attempt : 1);
        const verified = result?.status === "completed" && result.taskId === w.workerId && result.attemptId === expectedAttemptId &&
          (!result.provenance || (result.provenance.attemptId === expectedAttemptId && !!result.provenance.externalTaskId && (!expectedExternal.get(w.workerId) || result.provenance.externalTaskId === expectedExternal.get(w.workerId))));
        latestWorker.set(w.workerId, w);
        latestStatus.set(w.workerId, w.status === "completed" && !verified ? "unknown" : w.status);
        if (w.result) latestResult.set(w.workerId, w.result);
        if (typeof w.attempt === "number") latestAttempt.set(w.workerId, w.attempt);
      }
    }
    const terminal = new Set(["completed", "blocked", "failed", "cancelled", "interrupted", "unknown"]);
    const settled = events.some((e) => e.payload.planExecutionSettled === true) ||
      (subtaskIds.length > 0 && subtaskIds.every((id) => terminal.has(latestStatus.get(id) ?? "")));
    return {
      runId,
      planVersion: typeof planEvent?.payload.planVersion === "number" ? planEvent.payload.planVersion : planVersion,
      duplicate: true,
      settled,
      records: subtaskIds.map((id) => ({
        id,
        objective: (typeof latestWorker.get(id)?.objective === "string" ? latestWorker.get(id)!.objective as string : typeof latestWorker.get(id)?.title === "string" ? latestWorker.get(id)!.title as string : objectiveById.get(id) ?? id),
        status: (latestStatus.get(id) ?? "unknown") as never,
        attempt: latestAttempt.get(id) ?? 1,
        attemptId: (latestResult.get(id) as { attemptId?: string } | undefined)?.attemptId ?? (typeof latestWorker.get(id)?.attemptId === "string" ? latestWorker.get(id)!.attemptId as string : deriveRepairAttemptId(runId, id, latestAttempt.get(id) ?? 1, repairHistory.filter((e) => e.subtaskId === id).length)),
        result: latestResult.get(id) as never,
        usage: (latestWorker.get(id)?.usage as SubtaskExecutionRecord["usage"] | undefined) ?? { ...ZERO_USAGE },
        waitingReason: typeof latestWorker.get(id)?.waitingReason === "string" ? latestWorker.get(id)!.waitingReason as string : undefined,
        decisionReason: typeof latestWorker.get(id)?.decisionReason === "string" ? latestWorker.get(id)!.decisionReason as string : undefined,
        repairTurns: typeof latestWorker.get(id)?.repairTurns === "number" ? latestWorker.get(id)!.repairTurns as number : repairHistory.filter((e) => e.subtaskId === id).length,
        repairHistory: repairHistory.filter((e) => e.subtaskId === id),
      })),
      repairTurns: repairHistory.length,
      timeline: events.map((event) => ({ seq: event.seq, type: event.type, workerId: event.workerId, attemptId: event.attemptId, ts: event.ts })),
    };
  }
}

export const planExecutionService = new PlanExecutionService({ journal: new WorkerJournal() });

export function createPlanActCaller(
  service: PlanExecutionService = planExecutionService,
): PlanActCaller {
  return service;
}

export const planActCaller = createPlanActCaller();
