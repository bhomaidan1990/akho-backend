import { assertValidTaskGraph } from "./graph";
import { createTaskLedger, type EvidenceItem, type TaskLedger } from "./ledger";
import {
  evidenceIds,
  projectProgressLedgerFromJournal,
  type ProgressLedger,
} from "./ledgerProjection";
import { detectStall, type ExecutionStep } from "./stallDetection";
import type { AgentTask } from "./types";
import {
  buildWorkerIsolationEnvelope,
  createArtifactOffloader,
  isolateWorkerResponse,
  validateWorkerFileAccess,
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
  validateDecompositionPlan,
  type DecompositionBudgetLimits,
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
  packets: ExecutorPacket[] | undefined;
  isolation: PlanActCallerInput["isolation"];
  runSubtask: SubtaskRunner;
}): SubtaskRunner {
  const { roleRouting, packetFor, dispatchedPackets, packets, isolation, runSubtask } = deps;
  if (isolation && !roleRouting)
    return async () => {
      throw new Error(
        "Worker dispatch denied: isolation requires plannerExecutor routing and packet scope, dispatch fails closed",
      );
    };
  return roleRouting
    ? async (args) => {
          const packet = packetFor(
            args.subtask as never,
            args.repair ??
              (args.stallFeed ? { errors: [args.stallFeed] } : undefined),
          );
          dispatchedPackets.set(args.subtask.id, packet);
          if (packets) {
            const index = packets.findIndex(
              (entry) => entry.task.id === packet.task.id,
            );
            if (index >= 0) packets[index] = packet;
          }
          if (!isolation?.delegation)
            throw new Error(
              "Worker dispatch denied: explicit delegation grant is required, no synthetic viaRegistry grant, dispatch fails closed",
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
          for (const file of packet.task.filesInScope) {
            validateWorkerFileAccess({
              policy: isolation.workspacePolicy,
              path: file,
              intent: args.subtask.kind === "write" ? "write" : "read",
              kind: args.subtask.kind === "write" ? "write" : "read",
              filesInScope: packet.task.filesInScope,
            });
          }
          const outcome = await runSubtask({
            ...args,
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

function createStallFeedRunner(
  dispatchSubtask: SubtaskRunner,
  totalTasks: number,
): { runner: SubtaskRunner; feeds: () => number; maxFeeds: number } {
  const stallSteps: ExecutionStep[] = [];
  const dispatched = new Set<string>();
  const completed = new Set<string>();
  let stallFeeds = 0;
  let pendingStallFeed: string | undefined;
  const MAX_STALL_FEEDS = 2;
  const runner: SubtaskRunner = async (args) => {
    dispatched.add(args.subtask.id);
    const feed = pendingStallFeed;
    pendingStallFeed = undefined;
    const dispatch = (stallFeed?: string) => {
      if (stallFeed) stallFeeds += 1;
      return dispatchSubtask(
        stallFeed
          ? {
              ...args,
              prompt: `${args.prompt}\n\nStall recovery replan feed ${stallFeeds}/${MAX_STALL_FEEDS}: ${stallFeed}. Change approach, do not repeat the same reads, tool results, or errors, and submit verified evidence with provenance or a blocked result naming the new blocker.`,
              stallFeed,
            }
          : args,
      );
    };
    let outcome = await dispatch(feed);
    const recordStep = () => {
      const result = outcome.result as unknown as Record<string, unknown>;
      if (outcome.result.status === "completed")
        completed.add(args.subtask.id);
      for (const file of outcome.result.filesRead ?? [])
        stallSteps.push({
          workerId: args.subtask.id,
          tool: "read_file",
          target: file,
          completedTasks: completed.size,
          totalTasks: totalTasks,
        });
      stallSteps.push({
        workerId: args.subtask.id,
        evidenceIds: evidenceIds({ result }),
        error: outcome.result.blockers?.[0],
        completedTasks: completed.size,
        totalTasks: totalTasks,
        claimedNearComplete:
          typeof outcome.result.summary === "string" &&
          /near(ly)?[ -]complete|almost done/i.test(outcome.result.summary),
      });
    };
    recordStep();
    const stall = detectStall(stallSteps);
    if (stall.stalled && stallFeeds < MAX_STALL_FEEDS && !pendingStallFeed) {
      const detail = stall.signals
        .map((signal) => `${signal.kind}: ${signal.detail}`)
        .join("; ");
      if (dispatched.size < totalTasks) {
        pendingStallFeed = detail;
      } else {
        outcome = await dispatch(detail);
        recordStep();
      }
    }
    return outcome;
  };
  return { runner, feeds: () => stallFeeds, maxFeeds: MAX_STALL_FEEDS };
}

export class PlanExecutionService implements PlanActCaller {
  private readonly runs = new Map<
    string,
    { runId: string; promise: Promise<SequentialExecutionResult> }
  >();

  constructor(private readonly deps: { journal?: WorkerJournal } = {}) {}

  submit(input: PlanActCallerInput): PlanActCallerSubmission {
    if (!input.idempotencyKey.trim() || !input.runId.trim()) {
      throw new Error(
        "PlanAct submission requires a non-empty idempotencyKey and runId.",
      );
    }
    const planVersion = input.planVersion ?? 1;
    const existing = this.runs.get(input.idempotencyKey);
    if (existing) {
      return {
        runId: existing.runId,
        duplicate: true,
        promise: existing.promise,
      };
    }
    const validation = validateDecompositionPlan(
      input.planInput,
      input.limits,
      input.validationOptions,
    );
    if (!validation.ok) {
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
    if (validation.plan.subtasks.some((task) => task.kind === "write")) {
      const promise = Promise.resolve<SequentialExecutionResult>({
        mode: "single-agent",
        notice:
          "Write subtasks are not executable through the read-only PlanAct sequential executor. No workers started.",
        workersStarted: 0,
        records: [],
        repairHistory: [],
        planHash: validation.planHash,
      });
      return { runId: input.runId, duplicate: false, promise };
    }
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
    const roleRouting = input.plannerExecutor;
    let packets: ExecutorPacket[] | undefined;
    let roleAccounting: RoleAccounting | undefined;
    let submissionRef: PlanActCallerSubmission | undefined;
    const dispatchedPackets = new Map<string, ExecutorPacket>();
    let latestRecords: SubtaskExecutionRecord[] = [];
    const packetFor = (
      task: (typeof validation.plan.subtasks)[number],
      repair?: { errors: string[] },
      validateOnly = false,
    ): ExecutorPacket => {
      if (!roleRouting) throw new Error("plannerExecutor routing is required");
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
            const dependency = latestRecords.find(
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
          runId: ledger.runId,
          planId: ledger.planId,
          planVersion: ledger.planVersion,
        },
        approvedObjective: validation.plan.objective,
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
        constraints: roleRouting.constraints ?? ledger.constraints,
        dependencyArtifacts,
        repair,
        executor: roleRouting.executor,
        minContextTokens: roleRouting.minContextTokens,
        measuredCapacityTokens: roleRouting.measuredCapacityTokens,
      });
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
      roleAccounting = createRoleAccounting(
        roleRouting.planner,
        roleRouting.executor,
        roleRouting.plannerUsage,
      );
      packets = validation.plan.subtasks.map((task) =>
        packetFor(task, undefined, true),
      );
    }
    const withRoleIdentity = (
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
              dispatchedPackets.get(record.id) ??
              packets?.find((packet) => packet.task.id === record.id)
            )?.scopeHash,
          }))
        : records;
    const refreshAccounting = (records: SubtaskExecutionRecord[]) => {
      if (!roleRouting || !roleAccounting) return;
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
      roleAccounting = createRoleAccounting(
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
      if (submissionRef) submissionRef.roleAccounting = roleAccounting;
    };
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
            },
          },
          (events) =>
            events.some((event) => isClaimFor(event, input.idempotencyKey)),
        );
        journalEvents = claim.events;
        if (!claim.appended) {
          const existing = journalEvents.find((event) =>
            isClaimFor(event, input.idempotencyKey),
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
          this.runs.set(input.idempotencyKey, { runId, promise });
          return {
            runId,
            duplicate: true,
            promise,
            ledger,
            packets,
            roleAccounting,
          };
        }
      } catch (error) {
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
    const persistedTransitions = new Map<string, string>();
    const persistTransitions = (records: SubtaskExecutionRecord[]) => {
      if (!this.deps.journal || journalError) return;
      for (const record of records) {
        const transition = `${record.status}:${record.attempt}:${record.repairTurns}`;
        if (persistedTransitions.get(record.id) === transition) continue;
        persistedTransitions.set(record.id, transition);
        try {
          this.deps.journal.append({
            runId: input.runId,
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
          journalError = error instanceof Error ? error.message : String(error);
          return;
        }
      }
    };
    const dispatchSubtask = createIsolatedDispatch({
      roleRouting,
      packetFor: packetFor as never,
      dispatchedPackets,
      packets,
      isolation: input.isolation,
      runSubtask: input.runSubtask,
    });
    const stallFeed = createStallFeedRunner(
      dispatchSubtask,
      validation.plan.subtasks.length,
    );
    const runWithStallFeed = stallFeed.runner;
    const promise = executeSequentialPlan({
      enabled: true,
      planInput: validation.plan,
      runSubtask: runWithStallFeed,
      admission: input.admission,
      limits: input.limits,
      parentSignal: input.parentSignal,
      initialRepairHistory: this.journalRepairHistory(input.runId),
      onRepairHistory: (entry) => {
        try {
          this.deps.journal?.recordRepairHistory({
            runId: input.runId,
            entry,
          });
        } catch (error) {
          journalError = error instanceof Error ? error.message : String(error);
        }
        input.onRepairHistory?.(entry);
      },
      onState: (records) => {
        latestRecords = records;
        refreshAccounting(records);
        const identified = withRoleIdentity(records);
        persistTransitions(identified);
        input.onState?.(identified);
      },
    }).then((result) => {
      if (this.deps.journal && !journalError) {
        try {
          this.deps.journal.append({
            runId: input.runId,
            attempt: 1,
            type: "worker_state",
            payload: {
              planExecution: true,
              planExecutionSettled: true,
              status: "settled",
              workers: result.records.map((record) => ({
                workerId: record.id,
                status: record.status,
                attempt: record.attempt,
              })),
            },
          });
        } catch (error) {
          journalError = error instanceof Error ? error.message : String(error);
        }
      }
      const progress = this.progressLedger(input.runId);
      const stallNotice = progress?.stall.stalled
        ? ` Stall detected deterministically (${progress.stall.signals
            .map((signal) => signal.kind)
            .join(
              ", ",
            )}); measurable progress ${progress.measurableProgress.completedTasks}/${progress.measurableProgress.totalTasks} tasks, ${progress.measurableProgress.evidenceItems} evidence items. Bounded stall recovery feeds used: ${stallFeed.feeds()}/${stallFeed.maxFeeds}.`
        : "";
      refreshAccounting(result.records);
      const identifiedResult =
        roleRouting && roleAccounting
          ? {
              ...result,
              records: withRoleIdentity(result.records),
              plannerExecutor: {
                planner: roleRouting.planner,
                executor: roleRouting.executor,
                packets: packets ?? [],
                accounting: roleAccounting,
              },
            }
          : result;
      const notice = `${result.notice}${stallNotice}${
        journalError ? ` Plan execution journal degraded: ${journalError}` : ""
      }`;
      return notice === result.notice
        ? identifiedResult
        : { ...identifiedResult, notice };
    });
    this.runs.set(input.idempotencyKey, { runId: input.runId, promise });
    submissionRef = {
      runId: input.runId,
      duplicate: false,
      promise,
      ledger,
      packets,
      roleAccounting,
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
      if (event.type !== "worker_state" || event.payload.planExecution !== true)
        continue;
      const record = restoredRecord(event);
      if (record) latest.set(record.id, record);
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
