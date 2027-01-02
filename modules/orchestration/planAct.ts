import { assertValidTaskGraph } from "./graph";
import {
  createTaskLedger,
  reviseTaskLedger,
  type EvidenceItem,
  type TaskLedger,
} from "./ledger";
import {
  evidenceIds,
  projectProgressLedgerFromJournal,
  type ProgressLedger,
} from "./ledgerProjection";
import {
  detectStall,
  type ExecutionStep,
  type StallAssessment,
} from "./stallDetection";
import type { AgentTask } from "./types";
import {
  buildWorkerIsolationEnvelope,
  createArtifactOffloader,
  createPacketFileAccess,
  isolateWorkerResponse,
  type ArtifactStorePort,
  type DelegationGrant,
  type WorkspacePolicyPort,
} from "./workerIsolation";
import {
  assertExecutorCapability,
  buildExecutorPacket,
  createRoleAccounting,
  type ExecutorPacket,
  type RoleAccounting,
  type RoleModelIdentity,
  type RoleUsage,
} from "../../internal/llm/modelRouter";
import {
  DEFAULT_DECOMPOSITION_LIMITS,
  validateDecompositionPlan,
  type DecompositionBudgetLimits,
  type DecompositionPlan,
  type DecompositionValidationOptions,
} from "../../internal/subagents/decompositionPlan";
import type { RepairHistoryEntry } from "../../internal/subagents/repairReplan";
import {
  isTerminalSubtaskStatus,
  synthesizeSequentialEvidence,
  ZERO_USAGE,
  type SubtaskExecutionRecord,
} from "../../internal/subagents/sequentialExecution";
import { WorkerJournal, type WorkerEvent } from "../../subagents/journal";
import {
  executeSequentialPlan,
  type AdmissionOptions,
  type SequentialExecutionResult,
  type SubtaskRunner,
} from "../../subagents/sequentialExecutor";

export interface ParsedPlan {
  title: string;
  tasks: AgentTask[];
}

export function parsePlanMarkdown(markdown: string): ParsedPlan {
  const lines = markdown.split(/\r?\n/);
  const title =
    lines
      .find((line) => line.startsWith("# "))
      ?.slice(2)
      .trim() ?? "Plan";
  const tasks: AgentTask[] = [];
  let current: AgentTask | undefined;
  for (const line of lines) {
    const match = line.match(/^- \[([ xX])\]\s+(.+)$/);
    if (!match) {
      const detail = line.match(
        /^\s+-\s+(acceptance|capabilities|kind|context|vision):\s*(.+)$/i,
      );
      if (detail && current) {
        const value = detail[2].trim();
        switch (detail[1].toLowerCase()) {
          case "acceptance":
            current.acceptanceCriteria.push(
              ...value
                .split(";")
                .map((item) => item.trim())
                .filter(Boolean),
            );
            break;
          case "capabilities":
            current.requiredCapabilities.push(
              ...value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            );
            break;
          case "kind":
            if (value !== "read" && value !== "write") {
              throw new Error(`invalid task kind for ${current.id}: ${value}`);
            }
            current.kind = value;
            break;
          case "context":
            current.prompt = `${current.prompt}\n${value}`;
            break;
          case "vision":
            current.requiresVision = value.toLowerCase() === "true";
            break;
        }
      }
      continue;
    }
    const text = match[2].trim();
    const depMatch = text.match(/\(depends:\s*([^)]+)\)\s*$/i);
    const dependencies = depMatch
      ? depMatch[1]
          .split(",")
          .map((dep) => dep.trim())
          .filter(Boolean)
      : [];
    const clean = depMatch ? text.slice(0, depMatch.index).trim() : text;
    const idMatch = clean.match(/^([A-Za-z0-9_-]+):\s+(.+)$/);
    const id = idMatch ? idMatch[1] : `task-${tasks.length + 1}`;
    const taskTitle = idMatch ? idMatch[2].trim() : clean;
    current = {
      id,
      title: taskTitle,
      prompt: taskTitle,
      dependencies,
      acceptanceCriteria: [],
      requiredCapabilities: [],
      status: match[1].toLowerCase() === "x" ? "completed" : "pending",
    };
    tasks.push(current);
  }
  if (tasks.length === 0) throw new Error("Plan markdown contains no tasks");
  assertValidTaskGraph(tasks);
  return { title, tasks };
}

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
  ledger?: {
    facts?: EvidenceItem[];
    unknowns?: string[];
    assumptions?: EvidenceItem[];
    constraints?: string[];
  };
  plannerExecutor?: {
    planner: RoleModelIdentity;
    executor: RoleModelIdentity;
    architectureDecisions?: string[];
    constraints?: string[];
    minContextTokens?: number;
    measuredCapacityTokens?: number;
    outputReserveTokens?: number;
    plannerUsage?: Partial<RoleUsage>;
    plannerConfig?: unknown;
    executorConfig?: unknown;
  };
  isolation?: {
    parentState?: Record<string, unknown>;
    declaredStateKeys?: string[];
    delegation?: DelegationGrant;
    capability?: string;
    workspacePolicy?: WorkspacePolicyPort;
    artifactStore?: ArtifactStorePort;
    maxInlineChars?: number;
    maxArtifactBytes?: number;
  };
  replan?: {
    maxReplans?: number;
    propose: (input: StallReplanInput) => Promise<unknown> | unknown;
  };
}

export interface StallReplanInput {
  stall: StallAssessment;
  ledger: TaskLedger;
  plan: DecompositionPlan;
  records: SubtaskExecutionRecord[];
  planVersion: number;
  nextPlanVersion: number;
}

export interface PlanActCallerSubmission {
  runId: string;
  duplicate: boolean;
  promise: Promise<SequentialExecutionResult>;
  ledger?: TaskLedger;
  packets?: ExecutorPacket[];
  roleAccounting?: RoleAccounting;
}

export interface PlanActCaller {
  submit(input: PlanActCallerInput): PlanActCallerSubmission;
}

function isClaimFor(event: WorkerEvent, idempotencyKey: string): boolean {
  return (
    event.type === "dispatch_claim" &&
    event.payload.idempotencyKey === idempotencyKey &&
    event.payload.planExecution === true
  );
}

function blockingClaim(
  events: WorkerEvent[],
  idempotencyKey: string,
): WorkerEvent | undefined {
  return events.find((event) => {
    if (!isClaimFor(event, idempotencyKey)) return false;
    const runEvents = events.filter((entry) => entry.runId === event.runId);
    if (
      runEvents.some(
        (entry) =>
          entry.type === "dispatch_claim_resolved" &&
          entry.payload.idempotencyKey === idempotencyKey &&
          entry.payload.resolution === "journal-failed-before-dispatch",
      )
    )
      return false;
    const claimedAt =
      typeof event.payload.claimedAt === "number"
        ? event.payload.claimedAt
        : event.ts;
    const dispatched = runEvents.some(
      (entry) =>
        entry.type === "plan_version" ||
        entry.type === "worker_state" ||
        entry.type === "worker_result",
    );
    return dispatched || Date.now() - claimedAt < 60_000;
  });
}

function restoredRecord(
  event: WorkerEvent,
): SubtaskExecutionRecord | undefined {
  const record = event.payload.record as
    Partial<SubtaskExecutionRecord> | undefined;
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.objective !== "string" ||
    typeof record.status !== "string"
  ) {
    return undefined;
  }
  return {
    id: record.id,
    objective: record.objective,
    status: record.status,
    attempt: typeof record.attempt === "number" ? record.attempt : 1,
    attemptId:
      typeof record.attemptId === "string" ? record.attemptId : undefined,
    waitingReason: record.waitingReason,
    result: record.result,
    usage: record.usage ?? { ...ZERO_USAGE },
    repairTurns:
      typeof record.repairTurns === "number" ? record.repairTurns : 0,
    decisionReason: record.decisionReason,
    plannerModelId: record.plannerModelId,
    executorModelId: record.executorModelId,
    plannerSessionId: record.plannerSessionId,
    executorSessionId: record.executorSessionId,
    packetScopeHash: record.packetScopeHash,
  };
}



function createIsolatedDispatch(deps: {
  roleRouting: PlanActCallerInput["plannerExecutor"];
  packetFor: (subtask: never, repair?: { errors: string[] }) => ExecutorPacket;
  dispatchedPackets: Map<string, ExecutorPacket>;
  packets: () => ExecutorPacket[] | undefined;
  isolation: PlanActCallerInput["isolation"];
  runSubtask: SubtaskRunner;
}): SubtaskRunner {
  const { roleRouting, packetFor, dispatchedPackets, isolation, runSubtask } = deps;
  if (isolation && !roleRouting)
    return async () => {
      throw new Error(
        "Worker dispatch denied: isolation requires plannerExecutor routing and packet scope, dispatch fails closed",
      );
    };
  return roleRouting
    ? async (args) => {
          const packet = packetFor(args.subtask as never, args.repair);
          dispatchedPackets.set(args.subtask.id, packet);
          const packets = deps.packets();
          if (packets) {
            const index = packets.findIndex(
              (entry) => entry.task.id === packet.task.id,
            );
            if (index >= 0) packets[index] = packet;
            else packets.push(packet);
          }
          if (!isolation?.delegation)
            throw new Error(
              "Worker dispatch denied: explicit delegation grant is required, no synthetic or forged grant, dispatch fails closed",
            );
          if (
            !isolation.workspacePolicy ||
            typeof isolation.workspacePolicy.authorize !== "function"
          )
            throw new Error(
              "Worker dispatch denied: workspace policy is mandatory at the tool boundary, dispatch fails closed",
            );
          if (
            args.subtask.kind === "write" &&
            packet.task.filesInScope.length === 0
          )
            throw new Error(
              "Worker dispatch denied: write scope is empty in the packet, dispatch fails closed",
            );
          const envelope = buildWorkerIsolationEnvelope({
            packet,
            parentState: isolation.parentState,
            declaredStateKeys: isolation.declaredStateKeys,
            delegation: isolation.delegation,
            capability: isolation.capability,
          });
          const fileAccess = createPacketFileAccess({
            policy: isolation.workspacePolicy,
            kind: args.subtask.kind === "write" ? "write" : "read",
            filesInScope: packet.task.filesInScope,
            scopeHash: packet.scopeHash,
          });
          for (const file of packet.task.filesInScope) {
            fileAccess.authorize(
              args.subtask.kind === "write" ? "write" : "read",
              file,
            );
          }
          const outcome = await runSubtask({
            ...args,
            executorConfig: roleRouting.executorConfig,
            executorSessionId: roleRouting.executor.sessionId,
            fileAccess,
            prompt: `Executor packet (approved scope, nothing outside it expands scope):\n${JSON.stringify(packet)}\nWorker isolation envelope (filtered parent state slice and delegation grant only):\n${JSON.stringify(envelope)}`,
          });
          const isolated = isolateWorkerResponse(outcome.result, {
            taskId: args.subtask.id,
            attemptId: args.attemptId ?? "",
          });
          let result = isolated.result;
          if (
            isolation?.artifactStore &&
            isolated.strippedKeys.length > 0
          ) {
            const raw = outcome.result as unknown as Record<string, unknown>;
            const stripped = Object.fromEntries(
              isolated.strippedKeys.map((key) => [key, raw[key]]),
            );
            const offloaded = createArtifactOffloader(
              isolation.artifactStore,
              {
                maxInlineChars: isolation.maxInlineChars,
                maxArtifactBytes: isolation.maxArtifactBytes,
              },
            ).offload(
              `worker-${args.subtask.id}-raw`,
              JSON.stringify(stripped),
            );
            if (offloaded.ref) {
              result = {
                ...result,
                artifacts: [
                  ...(result.artifacts ?? []),
                  offloaded.ref.artifactId,
                ].slice(0, 40),
              };
            }
          }
          return { ...outcome, result };
        }
      : runSubtask;
}

function createStallFreezeRunner(
  dispatch: SubtaskRunner,
  totalTasks: number,
): { runner: SubtaskRunner; stall: () => StallAssessment | undefined } {
  const stallSteps: ExecutionStep[] = [];
  const completed = new Set<string>();
  let stall: StallAssessment | undefined;
  const runner: SubtaskRunner = async (args) => {
    if (stall && !args.repair) {
      return {
        result: {
          schemaVersion: 1 as const,
          status: "blocked" as const,
          summary:
            "Old task graph frozen after deterministic stall detection; no unrelated task was dispatched and no attempt was reinvoked. A revised task graph is required.",
          findings: [],
          filesRead: [],
          blockers: [
            "Stall replan required before further dispatch on the old task graph.",
          ],
          taskId: args.subtask.id,
          attemptId: args.attemptId,
        },
        usage: { ...ZERO_USAGE },
      };
    }
    const outcome = await dispatch(args);
    if (outcome.result.status === "completed") completed.add(args.subtask.id);
    for (const file of outcome.result.filesRead ?? [])
      stallSteps.push({
        workerId: args.subtask.id,
        tool: "read_file",
        target: file,
        completedTasks: completed.size,
        totalTasks,
      });
    stallSteps.push({
      workerId: args.subtask.id,
      evidenceIds: evidenceIds({
        result: outcome.result as unknown as Record<string, unknown>,
      }),
      error: outcome.result.blockers?.[0],
      completedTasks: completed.size,
      totalTasks,
      claimedNearComplete:
        typeof outcome.result.summary === "string" &&
        /near(ly)?[ -]complete|almost done/i.test(outcome.result.summary),
    });
    const detected = detectStall(stallSteps);
    if (detected.stalled && !stall) stall = detected;
    return outcome;
  };
  return { runner, stall: () => stall };
}

function replanRejection(input: {
  proposed: Extract<ReturnType<typeof validateDecompositionPlan>, { ok: true }>;
  current: Extract<ReturnType<typeof validateDecompositionPlan>, { ok: true }>;
  records: SubtaskExecutionRecord[];
  allowWrite: boolean;
  limits?: DecompositionBudgetLimits;
}): string | undefined {
  const { proposed, current, records } = input;
  const completedIds = new Set(
    records.filter((record) => record.status === "completed").map((r) => r.id),
  );
  if (proposed.planHash === current.planHash)
    return "proposed task graph is identical to the stalled graph";
  if (proposed.plan.objective !== current.plan.objective)
    return "proposed task graph changes the approved objective";
  if (proposed.plan.subtasks.some((task) => completedIds.has(task.id)))
    return "proposed task graph redispatches a completed task";
  if (
    proposed.plan.subtasks.some((task) => task.kind === "write") &&
    !input.allowWrite
  )
    return "proposed task graph contains write tasks without mandatory isolation";
  const limits = input.limits ?? DEFAULT_DECOMPOSITION_LIMITS;
  const used = records.reduce(
    (sum, record) => ({
      contextTokens: sum.contextTokens + record.usage.contextTokens,
      toolCalls: sum.toolCalls + record.usage.toolCalls,
      timeSeconds: sum.timeSeconds + record.usage.wallMs / 1000,
    }),
    { contextTokens: 0, toolCalls: 0, timeSeconds: 0 },
  );
  if (
    used.contextTokens + proposed.totals.contextTokens >
      limits.maxContextTokens ||
    used.toolCalls + proposed.totals.toolCalls > limits.maxToolCalls ||
    used.timeSeconds + proposed.totals.timeSeconds > limits.maxTimeSeconds ||
    (limits.maxCostUsd !== undefined && proposed.totals.costUsd === undefined)
  )
    return "proposed task graph exceeds the remaining bounded budget";
  return undefined;
}

function remainingReplanBudget(
  records: SubtaskExecutionRecord[],
  limits: DecompositionBudgetLimits,
) {
  const used = records.reduce(
    (sum, record) => ({
      contextTokens: sum.contextTokens + record.usage.contextTokens,
      toolCalls: sum.toolCalls + record.usage.toolCalls,
      timeSeconds: sum.timeSeconds + record.usage.wallMs / 1000,
    }),
    { contextTokens: 0, toolCalls: 0, timeSeconds: 0 },
  );
  return {
    contextTokens: limits.maxContextTokens - used.contextTokens,
    toolCalls: limits.maxToolCalls - used.toolCalls,
    timeSeconds: limits.maxTimeSeconds - used.timeSeconds,
  };
}

type RoleRouting = NonNullable<PlanActCallerInput["plannerExecutor"]>;
type ValidatedPlan = Extract<
  ReturnType<typeof validateDecompositionPlan>,
  { ok: true }
>;

function createRoleRoutingState(
  roleRouting: RoleRouting | undefined,
  getCurrent: () => { validation: ValidatedPlan; ledger: TaskLedger },
  getSubmission: () => PlanActCallerSubmission | undefined,
) {
  const state = {
    packets: undefined as ExecutorPacket[] | undefined,
    roleAccounting: undefined as RoleAccounting | undefined,
    dispatchedPackets: new Map<string, ExecutorPacket>(),
    latestRecords: [] as SubtaskExecutionRecord[],
    packetFor: (
      task: ValidatedPlan["plan"]["subtasks"][number],
      repair?: { errors: string[] },
      validateOnly = false,
    ): ExecutorPacket => {
      if (!roleRouting) throw new Error("plannerExecutor routing is required");
      const { validation: currentValidation, ledger: currentLedger } =
        getCurrent();
      assertExecutorCapability(roleRouting.executor, {
        requiresTools:
          task.requiredReadCapabilities.length > 0 ||
          task.writeCapabilities.length > 0,
        requiresVision: task.requiresVision,
        estimatedInputTokens: Math.ceil(
          (task.objective.length + (task.context?.length ?? 0)) / 4,
        ),
        outputReserveTokens: roleRouting.outputReserveTokens ?? 4096,
        minContextTokens: roleRouting.minContextTokens,
        measuredCapacityTokens: roleRouting.measuredCapacityTokens,
      });
      const dependencyArtifacts = validateOnly
        ? []
        : task.dependencies.map((dependencyId) => {
            const dependency = state.latestRecords.find(
              (record) => record.id === dependencyId,
            );
            const evidence = (dependency?.result?.findings ?? []).flatMap(
              (finding) =>
                finding.evidence
                  .filter((item) => item.verified === true)
                  .map((item) => ({
                    ...(item.path ? { path: item.path } : {}),
                    ...(item.line !== undefined ? { line: item.line } : {}),
                    observation: item.observation,
                    verified: true as const,
                  })),
            );
            if (
              dependency?.status !== "completed" ||
              !dependency.result ||
              evidence.length === 0
            )
              throw new Error(
                `Executor packet for ${task.id} requires a verified dependency artifact from ${dependencyId}, dispatch fails closed`,
              );
            return {
              taskId: dependencyId,
              summary: dependency.result.summary,
              evidence,
            };
          });
      return buildExecutorPacket({
        ledger: {
          runId: currentLedger.runId,
          planId: currentLedger.planId,
          planVersion: currentLedger.planVersion,
        },
        approvedObjective: currentValidation.plan.objective,
        task: {
          id: task.id,
          objective: task.objective,
          context: task.context,
          filesInScope: task.files ?? [],
          acceptanceCriteria: task.acceptanceCriteria,
          requiredCapabilities: [
            ...task.requiredReadCapabilities,
            ...task.writeCapabilities,
          ],
          dependencies: task.dependencies,
        },
        architectureDecisions: roleRouting.architectureDecisions,
        constraints: roleRouting.constraints ?? currentLedger.constraints,
        dependencyArtifacts,
        repair,
        executor: roleRouting.executor,
        minContextTokens: roleRouting.minContextTokens,
        measuredCapacityTokens: roleRouting.measuredCapacityTokens,
      });
    },
    withRoleIdentity: (
      records: SubtaskExecutionRecord[],
    ): SubtaskExecutionRecord[] =>
      roleRouting
        ? records.map((record) => ({
            ...record,
            plannerModelId: roleRouting.planner.modelId,
            executorModelId: roleRouting.executor.modelId,
            plannerSessionId: roleRouting.planner.sessionId,
            executorSessionId: roleRouting.executor.sessionId,
            packetScopeHash: (
              state.dispatchedPackets.get(record.id) ??
              state.packets?.find((packet) => packet.task.id === record.id)
            )?.scopeHash,
          }))
        : records,
    refreshAccounting: (records: SubtaskExecutionRecord[]) => {
      if (!roleRouting || !state.roleAccounting) return;
      const executorUsage = records.reduce(
        (sum, record) => ({
          inputTokens: sum.inputTokens + record.usage.contextTokens,
          outputTokens:
            sum.outputTokens +
            Math.max(0, record.usage.tokens - record.usage.contextTokens),
          toolCalls: sum.toolCalls + record.usage.toolCalls,
          wallMs: sum.wallMs + record.usage.wallMs,
        }),
        { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0 },
      );
      const costKnown = records.every(
        (record) => record.usage.costUsd !== undefined,
      );
      state.roleAccounting = createRoleAccounting(
        roleRouting.planner,
        roleRouting.executor,
        roleRouting.plannerUsage,
        {
          ...executorUsage,
          ...(costKnown
            ? {
                costUsd: records.reduce(
                  (sum, record) => sum + (record.usage.costUsd ?? 0),
                  0,
                ),
              }
            : {}),
        },
      );
      const submission = getSubmission();
      if (submission) submission.roleAccounting = state.roleAccounting;
    },
  };
  if (roleRouting) {
    if (
      roleRouting.planner.role !== "planner" ||
      !roleRouting.planner.sessionId.trim() ||
      !roleRouting.planner.modelId.trim() ||
      roleRouting.planner.healthy !== true ||
      roleRouting.executor.role !== "executor" ||
      roleRouting.planner.sessionId === roleRouting.executor.sessionId
    )
      throw new Error(
        "Planner caller identity is not verified: planner role, distinct session, model, and confirmed health are required, dispatch fails closed",
      );
    state.roleAccounting = createRoleAccounting(
      roleRouting.planner,
      roleRouting.executor,
      roleRouting.plannerUsage,
    );
    state.packets = getCurrent().validation.plan.subtasks.map((task) =>
      state.packetFor(task, undefined, true),
    );
  }
  return state;
}

function createTransitionPersister(
  journal: WorkerJournal | undefined,
  runId: string,
  getJournalError: () => string | undefined,
  setJournalError: (error: string) => void,
) {
  const persisted = new Map<string, string>();
  return (records: SubtaskExecutionRecord[]) => {
    if (!journal || getJournalError()) return;
    for (const record of records) {
      const transition = `${record.status}:${record.attempt}:${record.repairTurns}`;
      if (persisted.get(record.id) === transition) continue;
      persisted.set(record.id, transition);
      try {
        journal.append({
          runId,
          workerId: record.id,
          attempt: Math.max(1, record.attempt),
          type: "worker_state",
          payload: {
            planExecution: true,
            status: record.status,
            record: { ...record, repairHistory: undefined },
          },
        });
      } catch (error) {
        setJournalError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
  };
}

function settlePlanExecutionError(
  journal: WorkerJournal | undefined,
  input: PlanActCallerInput,
  validation: ValidatedPlan,
  error: unknown,
): SequentialExecutionResult {
  const message = error instanceof Error ? error.message : String(error);
  const records = validation.plan.subtasks.map((task) => ({
    id: task.id,
    objective: task.objective,
    status: "blocked" as const,
    attempt: 0,
    waitingReason: `Plan execution failed before worker completion: ${message}`,
    usage: { ...ZERO_USAGE },
    repairTurns: 0,
  }));
  try {
    journal?.append({
      runId: input.runId,
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        planExecutionSettled: true,
        status: "settled",
        executionError: message,
        workers: records.map((r) => ({
          workerId: r.id,
          status: r.status,
          attempt: r.attempt,
          objective: r.objective,
          repairTurns: 0,
        })),
      },
    });
    journal?.append({
      runId: input.runId,
      attempt: 1,
      type: "dispatch_claim_resolved",
      payload: {
        idempotencyKey: input.idempotencyKey,
        planExecution: true,
        resolution: "execution-failed",
      },
    });
  } catch {
    return {
      mode: "decomposed",
      notice: `Plan execution failed, claim resolved without redispatch: ${message}`,
      workersStarted: 0,
      records,
      repairHistory: [],
      planHash: validation.planHash,
    };
  }
  return {
    mode: "decomposed",
    notice: `Plan execution failed, claim resolved without redispatch: ${message}`,
    workersStarted: 0,
    records,
    repairHistory: [],
    planHash: validation.planHash,
  };
}

function stallNoticeText(
  assessment: StallAssessment | undefined,
  replansUsed: number,
  maxReplans: number,
  notes: string[],
): string {
  if (!assessment?.stalled) return "";
  const kinds = assessment.signals.map((signal) => signal.kind).join(", ");
  const progress = assessment.measurableProgress;
  return ` Stall detected deterministically (${kinds}); measurable progress ${progress.completedTasks}/${progress.totalTasks} tasks, ${progress.evidenceItems} evidence items. Bounded stall replans used: ${replansUsed}/${maxReplans}. ${notes.join(" ")}`;
}

function assertJournalReady(journal: WorkerJournal | undefined, input: PlanActCallerInput, journalError: string | undefined): void {
  if (!journalError) return;
  try {
    journal?.append({ runId: input.runId, attempt: 1, type: "dispatch_claim_resolved", payload: { idempotencyKey: input.idempotencyKey, planExecution: true, resolution: "journal-failed-before-dispatch" } });
  } catch { /* claim-only recovery */ }
  throw new Error(`Plan execution journal unavailable before dispatch: ${journalError}`);
}

function resolvePreDispatch(
  input: PlanActCallerInput,
  validation: ReturnType<typeof validateDecompositionPlan>,
  existing:
    | {
        runId: string;
        promise: Promise<SequentialExecutionResult>;
        planHash?: string;
      }
    | undefined,
): ValidatedPlan | PlanActCallerSubmission {
  if (existing) {
    if (
      validation.ok &&
      existing.planHash &&
      existing.planHash !== validation.planHash
    )
      throw new Error(
        "Idempotency key already bound to a different plan; refusing silent duplicate.",
      );
    return {
      runId: existing.runId,
      duplicate: true,
      promise: existing.promise,
    };
  }
  if (!validation.ok) {
    if (input.plannerExecutor || input.isolation) {
      const promise = Promise.resolve<SequentialExecutionResult>({
        mode: "single-agent",
        notice: `Plan invalid (${validation.errors.join("; ")}); intended isolated dispatch fails closed, no workers started.`,
        workersStarted: 0,
        records: [],
        repairHistory: [],
      });
      return { runId: input.runId, duplicate: false, promise };
    }
    const promise = executeSequentialPlan({
      enabled: true,
      planInput: input.planInput,
      runSubtask: input.runSubtask,
      limits: input.limits,
      parentSignal: input.parentSignal,
      onRepairHistory: input.onRepairHistory,
      onState: input.onState,
    });
    return { runId: input.runId, duplicate: false, promise };
  }
  if (
    validation.plan.subtasks.some((task) => task.kind === "write") &&
    !(input.plannerExecutor && input.isolation)
  ) {
    const promise = Promise.resolve<SequentialExecutionResult>({
      mode: "single-agent",
      notice:
        "Write subtasks require plannerExecutor routing and mandatory isolation with a registry-issued grant, workspace policy, and non-empty packet scope. No workers started.",
      workersStarted: 0,
      records: [],
      repairHistory: [],
      planHash: validation.planHash,
    });
    return { runId: input.runId, duplicate: false, promise };
  }
  return validation;
}

export class PlanExecutionService implements PlanActCaller {
  private readonly runs = new Map<
    string,
    {
      runId: string;
      promise: Promise<SequentialExecutionResult>;
      planHash?: string;
    }
  >();
  private readonly replanClaims = new Set<string>();

  constructor(private readonly deps: { journal?: WorkerJournal } = {}) {}

  submit(input: PlanActCallerInput): PlanActCallerSubmission {
    if (!input.idempotencyKey.trim() || !input.runId.trim()) {
      throw new Error(
        "PlanAct submission requires a non-empty idempotencyKey and runId.",
      );
    }
    const planVersion = input.planVersion ?? 1;
    const initialValidation = validateDecompositionPlan(
      input.planInput,
      input.limits,
      input.validationOptions,
    );
    const existing = this.runs.get(input.idempotencyKey);
    const preDispatch = resolvePreDispatch(input, initialValidation, existing);
    if ("promise" in preDispatch) return preDispatch;
    const validation = preDispatch;
    const ledger = createTaskLedger({
      runId: input.runId,
      planId: validation.planHash,
      planVersion,
      facts: input.ledger?.facts,
      unknowns: input.ledger?.unknowns,
      assumptions: input.ledger?.assumptions,
      constraints: input.ledger?.constraints,
      taskGraph: validation.plan.subtasks.map((task) => ({
        id: task.id,
        title: task.objective,
        prompt: task.objective,
        dependencies: [...task.dependencies],
        acceptanceCriteria: [...task.acceptanceCriteria],
        requiredCapabilities: [...task.requiredReadCapabilities],
        writeCapabilities: [...task.writeCapabilities],
        kind: task.kind,
        status: "pending" as const,
      })),
    });
    let currentValidation = validation;
    let currentLedger = ledger;
    let currentPlanVersion = planVersion;
    const roleRouting = input.plannerExecutor;
    let submissionRef: PlanActCallerSubmission | undefined;
    const roleState = createRoleRoutingState(roleRouting,
      () => ({ validation: currentValidation, ledger: currentLedger }),
      () => submissionRef);

    if (!this.deps.journal) throw new Error("Plan execution requires a durable journal; refusing dispatch without crash-safe claim.");
    let journalError: string | undefined;
    let journalEvents: WorkerEvent[] = [];
    if (this.deps.journal) {
      try {
        const claim = this.deps.journal.appendIfAbsent(
          {
            runId: input.runId,
            attempt: 1,
            type: "dispatch_claim",
            payload: {
              idempotencyKey: input.idempotencyKey,
              planExecution: true,
              planVersion,
              planHash: validation.planHash,
              runRef: input.runId,
              claimedAt: Date.now(),
            },
          },
          (events) => blockingClaim(events, input.idempotencyKey) !== undefined,
        );
        journalEvents = claim.events;
        if (!claim.appended) {
          const existing = blockingClaim(journalEvents, input.idempotencyKey);
          if (
            existing &&
            ((typeof existing.payload.planHash === "string" &&
              existing.payload.planHash !== validation.planHash) ||
              (typeof existing.payload.planVersion === "number" &&
                existing.payload.planVersion !== planVersion))
          )
            throw new Error(
              "Idempotency key already bound to a different plan; refusing silent duplicate.",
            );
          const runId = existing?.runId ?? input.runId;
          const records = this.restoredRecords(
            runId,
            validation.plan.subtasks.map((task) => ({
              id: task.id,
              objective: task.objective,
            })),
          );
          const promise = Promise.resolve<SequentialExecutionResult>({
            mode: "decomposed",
            notice:
              "Duplicate plan submission returned existing backend run, no redispatch.",
            workersStarted: 0,
            records,
            repairHistory: this.journalRepairHistory(runId),
            synthesis: synthesizeSequentialEvidence(validation.plan, records),
            planHash: validation.planHash,
          });
          this.runs.set(input.idempotencyKey, {
            runId,
            promise,
            planHash: validation.planHash,
          });
          return {
            runId,
            duplicate: true,
            promise,
            ledger,
            packets: roleState.packets,
            roleAccounting: roleState.roleAccounting,
          };
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("different plan")
        )
          throw error;
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    if (this.deps.journal && !journalError) {
      try {
        const runEvents = journalEvents.filter(
          (event) => event.runId === input.runId,
        );
        if (!runEvents.some((event) => event.type === "run_created")) {
          this.deps.journal.append({
            runId: input.runId,
            attempt: 1,
            type: "run_created",
            payload: {
              titles: validation.plan.subtasks.map((task) =>
                task.objective.slice(0, 80),
              ),
              workerIds: validation.plan.subtasks.map((task) => task.id),
            },
          });
        }
        const hasPlanVersion = runEvents.some(
          (event) =>
            event.type === "plan_version" &&
            event.payload.planVersion === planVersion &&
            event.payload.planHash === validation.planHash,
        );
        if (!hasPlanVersion) {
          this.deps.journal.recordPlanVersion({
            runId: input.runId,
            attempt: 1,
            planVersion,
            planHash: validation.planHash,
            subtaskIds: validation.plan.subtasks.map((task) => task.id),
            plan: validation.plan,
          });
        }
      } catch (error) {
        journalError = error instanceof Error ? error.message : String(error);
      }
    }
    assertJournalReady(this.deps.journal, input, journalError);
    const persistTransitions = createTransitionPersister(this.deps.journal, input.runId, () => journalError, (error) => { journalError = error; });
    const dispatchSubtask = createIsolatedDispatch({ roleRouting, packetFor: roleState.packetFor as never, dispatchedPackets: roleState.dispatchedPackets, packets: () => roleState.packets, isolation: input.isolation, runSubtask: input.runSubtask });
    const maxReplans = Math.max(0, Math.min(4, Math.floor(input.replan?.maxReplans ?? 2)));
    let replansUsed = 0;
    let lastStall: StallAssessment | undefined;
    const runVersion = async (
      versionValidation: typeof validation,
      version: number,
      repairHistory: RepairHistoryEntry[],
    ): Promise<{
      result: SequentialExecutionResult;
      stall?: StallAssessment;
    }> => {
      const freeze = createStallFreezeRunner(dispatchSubtask, versionValidation.plan.subtasks.length);
      const runner = freeze.runner;
      const result = await executeSequentialPlan({
        enabled: true,
        planInput: versionValidation.plan,
        runSubtask: runner,
        admission: input.admission,
        limits: input.limits,
        validationOptions: {
          ...input.validationOptions,
          allowSingleReadTask:
            version !== planVersion ||
            input.validationOptions?.allowSingleReadTask,
        },
        parentSignal: input.parentSignal,
        runId:
          version === planVersion
            ? input.runId
            : `${input.runId}:replan:${version}`,
        planVersion: version,
        initialRepairHistory: repairHistory,
        onRepairHistory: (entry) => {
          try {
            this.deps.journal?.recordRepairHistory({
              runId: input.runId,
              entry,
            });
          } catch (error) {
            journalError =
              error instanceof Error ? error.message : String(error);
          }
          input.onRepairHistory?.(entry);
        },
        onState: (records) => {
          roleState.latestRecords = records;
          roleState.refreshAccounting(records);
          const identified = roleState.withRoleIdentity(records);
          persistTransitions(identified);
          input.onState?.(identified);
        },
      });
      return { result, stall: freeze.stall() };
    };
    const promise = (async (): Promise<SequentialExecutionResult> => {
      let repairHistory = this.journalRepairHistory(input.runId);
      let { result, stall } = await runVersion(
        currentValidation,
        currentPlanVersion,
        repairHistory,
      );
      let records = result.records;
      let workersStarted = result.workersStarted;
      const replanNotes: string[] = [];
      while (
        stall?.stalled &&
        records.some((record) => record.status !== "completed")
      ) {
        lastStall = stall;
        if (!input.replan?.propose) {
          replanNotes.push(
            "Stall recovery requires a planner revised task graph; none was supplied, so the old graph stayed frozen and no task was fed or reinvoked.",
          );
          break;
        }
        if (replansUsed >= maxReplans) {
          replanNotes.push(
            `Stall replan budget exhausted (${replansUsed}/${maxReplans}); no further dispatch.`,
          );
          break;
        }
        const nextPlanVersion = currentPlanVersion + 1;
        let proposedInput: unknown;
        try {
          proposedInput = await input.replan.propose({
            stall,
            ledger: currentLedger,
            plan: currentValidation.plan,
            records,
            planVersion: currentPlanVersion,
            nextPlanVersion,
          });
        } catch (error) {
          replanNotes.push(
            `Stall replan proposer failed closed: ${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
        const proposed = validateDecompositionPlan(
          proposedInput,
          input.limits,
          {
            ...input.validationOptions,
            allowSingleReadTask: true,
          },
        );
        if (!proposed.ok) {
          replanNotes.push(
            `Stall replan proposal rejected, no dispatch: ${proposed.errors.join("; ")}`,
          );
          break;
        }
        const rejection = replanRejection({
          proposed,
          current: currentValidation,
          records,
          allowWrite: Boolean(input.plannerExecutor && input.isolation),
          limits: input.limits,
        });
        if (rejection) {
          replanNotes.push(`Stall replan rejected, no dispatch: ${rejection}.`);
          break;
        }
        const limits = input.limits ?? DEFAULT_DECOMPOSITION_LIMITS;
        const claimKey = `${input.idempotencyKey}:stall-replan:${nextPlanVersion}:${proposed.planHash}`;
        let claimed = false;
        if (this.deps.journal && !journalError) {
          try {
            const claim = this.deps.journal.appendIfAbsent(
              {
                runId: input.runId,
                attempt: nextPlanVersion,
                type: "dispatch_claim",
                payload: {
                  idempotencyKey: claimKey,
                  planExecution: true,
                  stallReplan: true,
                  previousPlanVersion: currentPlanVersion,
                  planVersion: nextPlanVersion,
                  planHash: proposed.planHash,
                  runRef: input.runId,
                  signals: stall.signals.map((signal) => signal.kind),
                  replansUsed: replansUsed + 1,
                  maxReplans,
                  remainingBudget: remainingReplanBudget(records, limits),
                },
              },
              (events) => events.some((event) => isClaimFor(event, claimKey)),
            );
            claimed = claim.appended;
            if (claimed)
              this.deps.journal.recordPlanVersion({
                runId: input.runId,
                attempt: nextPlanVersion,
                planVersion: nextPlanVersion,
                planHash: proposed.planHash,
                subtaskIds: proposed.plan.subtasks.map((task) => task.id),
                plan: proposed.plan,
              });
          } catch (error) {
            journalError =
              error instanceof Error ? error.message : String(error);
          }
        } else if (!this.replanClaims.has(claimKey)) {
          this.replanClaims.add(claimKey);
          claimed = true;
        }
        if (!claimed) {
          replanNotes.push(
            "Stall replan claim already exists in the journal; the revised graph was not redispatched.",
          );
          break;
        }
        currentLedger = reviseTaskLedger(currentLedger, {
          planVersion: nextPlanVersion,
          facts: currentLedger.facts,
          unknowns: currentLedger.unknowns,
          assumptions: currentLedger.assumptions,
          constraints: currentLedger.constraints,
          taskGraph: proposed.plan.subtasks.map((task) => ({
            id: task.id,
            title: task.objective,
            prompt: task.objective,
            dependencies: [...task.dependencies],
            acceptanceCriteria: [...task.acceptanceCriteria],
            requiredCapabilities: [...task.requiredReadCapabilities],
            writeCapabilities: [...task.writeCapabilities],
            kind: task.kind,
            status: "pending" as const,
          })),
        });
        if (submissionRef) submissionRef.ledger = currentLedger;
        currentValidation = proposed;
        currentPlanVersion = nextPlanVersion;
        roleState.latestRecords = records;
        if (roleRouting) {
          roleState.packets = proposed.plan.subtasks.map((task) =>
            roleState.packetFor(task, undefined, true),
          );
          if (submissionRef) submissionRef.packets = roleState.packets;
        }
        replansUsed += 1;
        repairHistory = [
          ...repairHistory,
          ...result.repairHistory.filter(
            (entry) => !repairHistory.some((prior) => prior.id === entry.id),
          ),
        ];
        const next = await runVersion(
          currentValidation,
          currentPlanVersion,
          repairHistory,
        );
        const nextIds = new Set(next.result.records.map((record) => record.id));
        records = [
          ...records.filter(
            (record) =>
              record.status === "completed" && !nextIds.has(record.id),
          ),
          ...next.result.records,
        ];
        workersStarted += next.result.workersStarted;
        result = {
          ...next.result,
          records,
          workersStarted,
          repairHistory: [
            ...repairHistory,
            ...next.result.repairHistory.filter(
              (entry) => !repairHistory.some((prior) => prior.id === entry.id),
            ),
          ],
        };
        stall = next.stall;
        replanNotes.push(
          `Stall recovery executed revised task graph plan version ${currentPlanVersion} under a fenced journal claim with new attempt identity (${replansUsed}/${maxReplans} replans).`,
        );
      }
      if (this.deps.journal && !journalError) {
        try {
          this.deps.journal.append({
            runId: input.runId,
            attempt: currentPlanVersion,
            type: "worker_state",
            payload: {
              planExecution: true,
              planExecutionSettled: true,
              status: "settled",
              planVersion: currentPlanVersion,
              replansUsed,
              maxReplans,
              workers: records.map((record) => ({
                workerId: record.id,
                status: record.status,
                attempt: record.attempt,
                attemptId: record.attemptId,
                objective: record.objective,
                result: record.result,
                usage: record.usage,
                repairTurns: record.repairTurns,
                waitingReason: record.waitingReason,
                decisionReason: record.decisionReason,
              })),
            },
          });
        } catch (error) {
          journalError = error instanceof Error ? error.message : String(error);
        }
      }
      const stallAssessment = lastStall ?? this.progressLedger(input.runId)?.stall;
      roleState.refreshAccounting(result.records);
      const identifiedResult =
        roleRouting && roleState.roleAccounting
          ? {
              ...result,
              records: roleState.withRoleIdentity(result.records),
              plannerExecutor: {
                planner: roleRouting.planner,
                executor: roleRouting.executor,
                packets: roleState.packets ?? [],
                accounting: roleState.roleAccounting,
              },
            }
          : result;
      const notice = `${result.notice}${stallNoticeText(stallAssessment, replansUsed, maxReplans, replanNotes)}${journalError ? ` Plan execution journal degraded: ${journalError}` : ""}`;
      return notice === result.notice ? identifiedResult : { ...identifiedResult, notice };
    })().catch((error) =>
      settlePlanExecutionError(this.deps.journal, input, validation, error),
    );
    this.runs.set(input.idempotencyKey, {
      runId: input.runId,
      promise,
      planHash: validation.planHash,
    });
    submissionRef = {
      runId: input.runId,
      duplicate: false,
      promise,
      ledger,
      packets: roleState.packets,
      roleAccounting: roleState.roleAccounting,
    };
    return submissionRef;
  }

  progressLedger(runId: string): ProgressLedger | undefined {
    return this.deps.journal
      ? projectProgressLedgerFromJournal(this.deps.journal, runId)
      : undefined;
  }

  private journalRepairHistory(runId: string): RepairHistoryEntry[] {
    return (this.deps.journal?.readAll() ?? [])
      .filter(
        (event) => event.runId === runId && event.type === "repair_history",
      )
      .map((event) => event.payload.entry)
      .filter(
        (entry): entry is RepairHistoryEntry =>
          !!entry && typeof entry === "object",
      );
  }

  private restoredRecords(
    runId: string,
    subtasks: Array<{ id: string; objective: string }>,
  ): SubtaskExecutionRecord[] {
    const events = (this.deps.journal?.readAll() ?? []).filter(
      (event) => event.runId === runId,
    );
    const settled = events.some(
      (event) => event.payload.planExecutionSettled === true,
    );
    const latest = new Map<string, SubtaskExecutionRecord>();
    for (const event of events) {
      if (
        event.type !== "worker_state" ||
        (event.payload.planExecution !== true &&
          event.payload.planExecutionSettled !== true &&
          event.payload.planExecutionRecords !== true)
      )
        continue;
      const record =
        event.payload.planExecution === true
          ? restoredRecord(event)
          : undefined;
      if (record) latest.set(record.id, record);
      const workers = Array.isArray(event.payload.workers)
        ? event.payload.workers
        : [];
      for (const worker of workers) {
        if (!worker || typeof worker !== "object") continue;
        const entry = worker as Record<string, unknown>;
        const id =
          typeof entry.workerId === "string"
            ? entry.workerId
            : typeof entry.id === "string"
              ? entry.id
              : undefined;
        if (!id || typeof entry.status !== "string") continue;
        latest.set(id, {
          id,
          objective:
            typeof entry.objective === "string"
              ? entry.objective
              : typeof entry.title === "string"
                ? entry.title
                : id,
          status: entry.status as SubtaskExecutionRecord["status"],
          attempt: typeof entry.attempt === "number" ? entry.attempt : 1,
          attemptId:
            typeof entry.attemptId === "string" ? entry.attemptId : undefined,
          waitingReason:
            typeof entry.waitingReason === "string"
              ? entry.waitingReason
              : undefined,
          result: entry.result as SubtaskExecutionRecord["result"],
          usage:
            (entry.usage as SubtaskExecutionRecord["usage"]) ?? {
              ...ZERO_USAGE,
            },
          repairTurns:
            typeof entry.repairTurns === "number" ? entry.repairTurns : 0,
          decisionReason:
            typeof entry.decisionReason === "string"
              ? entry.decisionReason
              : undefined,
        });
      }
    }
    const repairHistory = this.journalRepairHistory(runId);
    return subtasks.map((task) => {
      const record = latest.get(task.id);
      const history = repairHistory.filter(
        (entry) => entry.subtaskId === task.id,
      );
      if (!record) {
        return {
          id: task.id,
          objective: task.objective,
          status: "blocked" as const,
          attempt: 0,
          waitingReason:
            "Existing plan run has no persisted state for this subtask; outcome unknown, never redispatched.",
          usage: { ...ZERO_USAGE },
          repairTurns: history.length,
          repairHistory: history,
          decisionReason:
            "Existing plan run returned without redispatch; subtask outcome unknown.",
        };
      }
      if (!settled && !isTerminalSubtaskStatus(record.status)) {
        return {
          ...record,
          status: "blocked" as const,
          waitingReason:
            "Existing plan run is interrupted or still running elsewhere; outcome unknown, never redispatched.",
          repairHistory: history,
          decisionReason:
            "Existing plan run returned without redispatch; subtask outcome unknown.",
        };
      }
      return { ...record, repairHistory: history };
    });
  }
}

export function createPlanActCaller(
  service: PlanExecutionService = new PlanExecutionService({
    journal: new WorkerJournal(),
  }),
): PlanActCaller {
  return service;
}

let productionService: PlanExecutionService | undefined;

export const planActCaller: PlanActCaller = {
  submit: (input) => {
    productionService ??= new PlanExecutionService({
      journal: new WorkerJournal(),
    });
    return productionService.submit(input);
  },
};

export function executePlanAct(
  input: PlanActCallerInput,
  caller: PlanActCaller = planActCaller,
): PlanActCallerSubmission {
  return caller.submit(input);
}
