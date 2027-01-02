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
}

export interface PlanActCallerSubmission {
  runId: string;
  duplicate: boolean;
  promise: Promise<SequentialExecutionResult>;
  ledger?: TaskLedger;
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
  };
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
          return { runId, duplicate: true, promise, ledger };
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
    const stallSteps: ExecutionStep[] = [];
    const dispatched = new Set<string>();
    const completed = new Set<string>();
    let stallFeeds = 0;
    let pendingStallFeed: string | undefined;
    const MAX_STALL_FEEDS = 2;
    const runWithStallFeed: SubtaskRunner = async (args) => {
      dispatched.add(args.subtask.id);
      const feed = pendingStallFeed;
      pendingStallFeed = undefined;
      const dispatch = (stallFeed?: string) =>
        input.runSubtask(
          stallFeed
            ? {
                ...args,
                prompt: `${args.prompt}\n\nStall recovery replan feed ${stallFeeds}/${MAX_STALL_FEEDS}: ${stallFeed}. Change approach, do not repeat the same reads, tool results, or errors, and submit verified evidence with provenance or a blocked result naming the new blocker.`,
                repair: args.repair ?? { errors: [stallFeed] },
              }
            : args,
        );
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
            totalTasks: validation.plan.subtasks.length,
          });
        stallSteps.push({
          workerId: args.subtask.id,
          evidenceIds: evidenceIds({ result }),
          error: outcome.result.blockers?.[0],
          completedTasks: completed.size,
          totalTasks: validation.plan.subtasks.length,
          claimedNearComplete:
            typeof outcome.result.summary === "string" &&
            /near(ly)?[ -]complete|almost done/i.test(outcome.result.summary),
        });
      };
      recordStep();
      const stall = detectStall(stallSteps);
      if (stall.stalled && stallFeeds < MAX_STALL_FEEDS) {
        stallFeeds += 1;
        const detail = stall.signals
          .map((signal) => `${signal.kind}: ${signal.detail}`)
          .join("; ");
        if (dispatched.size < validation.plan.subtasks.length) {
          pendingStallFeed = detail;
        } else if (!args.repair) {
          outcome = await dispatch(detail);
          recordStep();
        } else {
          pendingStallFeed = detail;
        }
      }
      return outcome;
    };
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
        persistTransitions(records);
        input.onState?.(records);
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
            )}); measurable progress ${progress.measurableProgress.completedTasks}/${progress.measurableProgress.totalTasks} tasks, ${progress.measurableProgress.evidenceItems} evidence items. Bounded stall recovery feeds used: ${stallFeeds}/${MAX_STALL_FEEDS}.`
        : "";
      const notice = `${result.notice}${stallNotice}${
        journalError ? ` Plan execution journal degraded: ${journalError}` : ""
      }`;
      return notice === result.notice ? result : { ...result, notice };
    });
    this.runs.set(input.idempotencyKey, { runId: input.runId, promise });
    return { runId: input.runId, duplicate: false, promise, ledger };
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
