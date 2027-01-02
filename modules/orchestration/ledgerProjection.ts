import type { WorkerEvent, WorkerJournal } from "../../subagents/journal";
import {
  detectStall,
  type ExecutionStep,
  type StallAssessment,
} from "./stallDetection";

export interface ProgressWorker {
  workerId: string;
  status: string;
  attempt: number;
  evidenceCount: number;
  filesRead: string[];
  blockers: string[];
}

export interface ProgressLedger {
  runId: string;
  planId?: string;
  planVersion?: number;
  lastSeq: number;
  settled: boolean;
  workers: ProgressWorker[];
  totals: {
    tasks: number;
    completed: number;
    failed: number;
    blocked: number;
    running: number;
    pending: number;
  };
  measurableProgress: {
    completedTasks: number;
    totalTasks: number;
    evidenceItems: number;
    distinctFilesRead: number;
  };
  stall: StallAssessment;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : [];
}

export function evidenceIds(record: Record<string, unknown>): string[] {
  const result = asRecord(record.result);
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const ids = new Set<string>();
  for (const finding of findings) {
    const item = asRecord(finding);
    if (!item || typeof item.claim !== "string" || !item.claim.trim())
      continue;
    const evidence = Array.isArray(item.evidence) ? item.evidence : [];
    for (const entry of evidence) {
      const ref = asRecord(entry);
      if (ref?.verified !== true) continue;
      if (typeof ref.path !== "string" || !ref.path.trim()) continue;
      const path = ref.path.trim();
      if (path.startsWith("/") || path.split("/").includes("..")) continue;
      if (
        ref.line !== undefined &&
        (!Number.isSafeInteger(ref.line) || (ref.line as number) < 1)
      )
        continue;
      ids.add(`${item.claim.trim()}|${path}:${String(ref.line ?? "")}`);
    }
  }
  return [...ids];
}

export function executionHistoryFromJournal(
  events: WorkerEvent[],
  runId: string,
): ExecutionStep[] {
  const steps: ExecutionStep[] = [];
  const finishedOk = new Map<string, boolean>();
  for (const event of events) {
    if (event.runId !== runId) continue;
    if (
      event.type === "operation_finished" &&
      typeof event.payload.operationId === "string"
    )
      finishedOk.set(event.payload.operationId, event.payload.ok === true);
  }
  let totalTasks = 0;
  const completed = new Set<string>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.runId !== runId) continue;
    if (
      event.type === "plan_version" &&
      Array.isArray(event.payload.subtaskIds)
    )
      totalTasks = Math.max(totalTasks, event.payload.subtaskIds.length);
    if (event.type === "run_created" && Array.isArray(event.payload.workerIds))
      totalTasks = Math.max(totalTasks, event.payload.workerIds.length);
    if (event.type === "operation_started") {
      const operationId =
        typeof event.payload.operationId === "string"
          ? event.payload.operationId
          : undefined;
      steps.push({
        seq: event.seq,
        workerId: event.workerId,
        tool:
          typeof event.payload.tool === "string"
            ? event.payload.tool
            : undefined,
        resultDigest:
          typeof event.payload.argDigest === "string"
            ? event.payload.argDigest
            : undefined,
        error:
          operationId && finishedOk.get(operationId) === false
            ? `operation failed: ${String(event.payload.tool ?? "unknown")}`
            : undefined,
        completedTasks: completed.size,
        totalTasks,
      });
    }
    if (event.type === "worker_state") {
      const record = asRecord(event.payload.record);
      if (!record || typeof record.id !== "string") continue;
      const status =
        typeof record.status === "string" ? record.status : "unknown";
      if (status === "completed") completed.add(record.id);
      const result = asRecord(record.result);
      const blockers = stringList(result?.blockers);
      const filesRead = stringList(result?.filesRead);
      for (const file of filesRead)
        steps.push({
          seq: event.seq,
          workerId: record.id,
          tool: "read_file",
          target: file,
          completedTasks: completed.size,
          totalTasks,
        });
      steps.push({
        seq: event.seq,
        workerId: record.id,
        evidenceIds: evidenceIds(record),
        error: blockers[0],
        completedTasks: completed.size,
        totalTasks,
        claimedNearComplete:
          typeof result?.summary === "string" &&
          /near(ly)?[ -]complete|almost done/i.test(result.summary),
      });
    }
  }
  return steps;
}

export function projectProgressLedger(
  events: WorkerEvent[],
  runId: string,
): ProgressLedger {
  const runEvents = events
    .filter((event) => event.runId === runId)
    .sort((a, b) => a.seq - b.seq);
  const workers = new Map<string, ProgressWorker>();
  let planId: string | undefined;
  let planVersion: number | undefined;
  let settled = false;
  for (const event of runEvents) {
    if (event.type === "plan_version") {
      if (typeof event.payload.planHash === "string")
        planId = event.payload.planHash;
      if (typeof event.payload.planVersion === "number")
        planVersion = event.payload.planVersion;
      for (const id of stringList(event.payload.subtaskIds))
        if (!workers.has(id))
          workers.set(id, {
            workerId: id,
            status: "pending",
            attempt: 0,
            evidenceCount: 0,
            filesRead: [],
            blockers: [],
          });
    }
    if (event.type === "run_created")
      for (const id of stringList(event.payload.workerIds))
        if (!workers.has(id))
          workers.set(id, {
            workerId: id,
            status: "pending",
            attempt: 0,
            evidenceCount: 0,
            filesRead: [],
            blockers: [],
          });
    if (event.type === "worker_state") {
      if (event.payload.planExecutionSettled === true) settled = true;
      const record = asRecord(event.payload.record);
      if (!record || typeof record.id !== "string") continue;
      const result = asRecord(record.result);
      workers.set(record.id, {
        workerId: record.id,
        status: typeof record.status === "string" ? record.status : "unknown",
        attempt:
          typeof record.attempt === "number" ? record.attempt : event.attempt,
        evidenceCount: evidenceIds(record).length,
        filesRead: stringList(result?.filesRead),
        blockers: stringList(result?.blockers),
      });
    }
    if (event.type === "run_completed") settled = true;
  }
  const list = [...workers.values()];
  const count = (status: string) =>
    list.filter((worker) => worker.status === status).length;
  const stall = detectStall(executionHistoryFromJournal(runEvents, runId));
  return {
    runId,
    planId,
    planVersion,
    lastSeq: runEvents.reduce((max, event) => Math.max(max, event.seq), 0),
    settled,
    workers: list,
    totals: {
      tasks: list.length,
      completed: count("completed"),
      failed: count("failed"),
      blocked: count("blocked"),
      running: count("running"),
      pending: count("pending"),
    },
    measurableProgress: {
      completedTasks: count("completed"),
      totalTasks: list.length,
      evidenceItems: stall.measurableProgress.evidenceItems,
      distinctFilesRead: new Set(list.flatMap((worker) => worker.filesRead))
        .size,
    },
    stall,
  };
}

export function projectProgressLedgerFromJournal(
  journal: WorkerJournal,
  runId: string,
): ProgressLedger {
  return projectProgressLedger(journal.readAll(), runId);
}
