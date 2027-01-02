import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerJournal } from "../../subagents/journal";
import {
  createTaskLedger,
  reviseTaskLedger,
  validateEvidenceItem,
  type EvidenceItem,
} from "./ledger";
import {
  projectProgressLedger,
  projectProgressLedgerFromJournal,
} from "./ledgerProjection";
import { PlanExecutionService } from "./planAct";
import { detectStall } from "./stallDetection";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function tempJournal(): { journal: WorkerJournal; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
  dirs.push(dir);
  return { journal: new WorkerJournal(dir), dir };
}

const fact: EvidenceItem = {
  claim: "Plan execution persists transitions in the worker journal",
  source: "repository-file",
  references: [{ path: "modules/orchestration/planAct.ts", line: 165 }],
  confidence: "confirmed",
};

function ledgerInput() {
  return {
    runId: "run-1",
    planId: "plan-hash-1",
    planVersion: 1,
    facts: [fact],
    unknowns: ["Whether the journal is durable on this host"],
    assumptions: [
      {
        claim: "Workers finish without replanning",
        source: "user-request" as const,
        references: [{ testName: "ledger assumption fixture" }],
        confidence: "partial" as const,
      },
    ],
    constraints: ["No second persistence for progress"],
    taskGraph: [
      {
        id: "a",
        title: "A",
        prompt: "A",
        dependencies: [],
        acceptanceCriteria: ["evidence"],
        requiredCapabilities: ["read_file"],
      },
      {
        id: "b",
        title: "B",
        prompt: "B",
        dependencies: ["a"],
        acceptanceCriteria: ["evidence"],
        requiredCapabilities: ["read_file"],
      },
    ],
  };
}

describe("TaskLedger evidence validation", () => {
  it("accepts provenance-carrying facts and copies them", () => {
    const ledger = createTaskLedger(ledgerInput());
    expect(ledger.facts).toEqual([fact]);
    expect(ledger.taskGraph.map((task) => task.id)).toEqual(["a", "b"]);
    ledger.facts[0].claim = "mutated";
    expect(fact.claim).not.toBe("mutated");
  });

  it("rejects facts without provenance, unsafe paths, and credential urls", () => {
    expect(validateEvidenceItem({ ...fact, references: [] })).toContain(
      "evidence item requires at least one reference",
    );
    expect(
      validateEvidenceItem({
        ...fact,
        references: [{ path: "../secret.ts", line: 1 }],
      }).join(" "),
    ).toMatch(/workspace relative/);
    expect(
      validateEvidenceItem({
        claim: "x",
        source: "external-reference",
        references: [{ url: "https://user:pass@example.invalid/page" }],
        confidence: "partial",
      }).join(" "),
    ).toMatch(/credentials/);
    expect(() =>
      createTaskLedger({
        ...ledgerInput(),
        facts: [{ ...fact, references: [{}] }],
      }),
    ).toThrow(/requires path, url, or testName/);
  });

  it("keeps assumptions partial and rejects cyclic task graphs", () => {
    const input = ledgerInput();
    expect(() =>
      createTaskLedger({
        ...input,
        assumptions: [{ ...input.assumptions[0], confidence: "confirmed" }],
      }),
    ).toThrow(/partial confidence/);
    expect(() =>
      createTaskLedger({
        ...input,
        taskGraph: [
          { ...input.taskGraph[0], dependencies: ["b"] },
          input.taskGraph[1],
        ],
      }),
    ).toThrow(/cycle/);
  });

  it("versions revisions monotonically without mutating the previous ledger", () => {
    const first = createTaskLedger(ledgerInput());
    const second = reviseTaskLedger(first, {
      ...ledgerInput(),
      planVersion: 2,
      unknowns: [],
    });
    expect(second.planVersion).toBe(2);
    expect(first.planVersion).toBe(1);
    expect(first.unknowns).toHaveLength(1);
    expect(() =>
      reviseTaskLedger(second, { ...ledgerInput(), planVersion: 2 }),
    ).toThrow(/must exceed 2/);
  });
});

describe("ProgressLedger projection", () => {
  it("replays deterministically from journal sequence with no new store", () => {
    const { journal, dir } = tempJournal();
    journal.append({
      runId: "run-1",
      attempt: 1,
      type: "run_created",
      payload: { workerIds: ["a", "b"] },
    });
    journal.recordPlanVersion({
      runId: "run-1",
      attempt: 1,
      planVersion: 1,
      planHash: "hash-1",
      subtaskIds: ["a", "b"],
    });
    journal.append({
      runId: "run-1",
      workerId: "a",
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        status: "completed",
        record: {
          id: "a",
          objective: "A",
          status: "completed",
          attempt: 1,
          result: {
            summary: "done a",
            findings: [
              {
                claim: "claim-a",
                evidence: [
                  {
                    path: "a.ts",
                    line: 3,
                    observation: "seen",
                    verified: true,
                  },
                ],
              },
            ],
            filesRead: ["a.ts"],
            blockers: [],
          },
        },
      },
    });
    const before = fs.readdirSync(dir).sort();
    const first = projectProgressLedgerFromJournal(journal, "run-1");
    const replayed = projectProgressLedger(
      [...journal.readAll()].reverse(),
      "run-1",
    );
    expect(replayed).toEqual(first);
    expect(first.planId).toBe("hash-1");
    expect(first.totals).toMatchObject({ tasks: 2, completed: 1, pending: 1 });
    expect(first.measurableProgress).toMatchObject({
      completedTasks: 1,
      evidenceItems: 1,
      distinctFilesRead: 1,
    });
    expect(fs.readdirSync(dir).sort()).toEqual(before);
    expect(before).toEqual(["events.jsonl"]);
  });

  it("isolates runs so worker histories never merge", () => {
    const { journal } = tempJournal();
    journal.append({
      runId: "run-1",
      attempt: 1,
      type: "run_created",
      payload: { workerIds: ["a"] },
    });
    journal.append({
      runId: "run-2",
      attempt: 1,
      type: "run_created",
      payload: { workerIds: ["x", "y"] },
    });
    expect(
      projectProgressLedgerFromJournal(journal, "run-1").workers.map(
        (w) => w.workerId,
      ),
    ).toEqual(["a"]);
    expect(
      projectProgressLedgerFromJournal(journal, "run-2").totals.tasks,
    ).toBe(2);
  });
});

describe("deterministic stall detection", () => {
  it("flags repeated reads, tool results, and errors with no progress after", () => {
    const reads = detectStall([
      { tool: "read_file", target: "a.ts" },
      { tool: "read_file", target: "a.ts" },
      { tool: "read_file", target: "a.ts" },
    ]);
    expect(reads.stalled).toBe(true);
    expect(reads.signals.map((s) => s.kind)).toContain("repeated-file-reads");
    expect(reads.recoveryHint).toBe("replan");
    const tool = detectStall(
      Array.from({ length: 3 }, () => ({
        tool: "grep_search",
        resultDigest: "same",
      })),
    );
    expect(tool.signals.map((s) => s.kind)).toContain("repeated-tool-result");
    const errors = detectStall(
      Array.from({ length: 3 }, () => ({ error: "boom" })),
    );
    expect(errors.signals.map((s) => s.kind)).toContain("repeated-error");
  });

  it("flags no new evidence and near-complete claims without measurable progress", () => {
    const idle = detectStall([
      { tool: "ls" },
      { tool: "ls" },
      { tool: "ls" },
      { tool: "ls" },
    ]);
    expect(idle.signals.map((s) => s.kind)).toContain("no-new-evidence");
    const claim = detectStall([
      { evidenceIds: ["e1"], completedTasks: 1, totalTasks: 4 },
      { claimedNearComplete: true, completedTasks: 1, totalTasks: 4 },
    ]);
    expect(claim.stalled).toBe(true);
    expect(claim.signals.map((s) => s.kind)).toContain(
      "near-complete-without-progress",
    );
    expect(claim.measurableProgress).toEqual({
      completedTasks: 1,
      totalTasks: 4,
      evidenceItems: 1,
    });
  });

  it("does not flag progress, recovery after repeats, or repeated evidence ids as new", () => {
    expect(
      detectStall([
        { tool: "read_file", target: "a.ts" },
        { tool: "read_file", target: "a.ts" },
        { tool: "read_file", target: "a.ts" },
        { evidenceIds: ["e1"], completedTasks: 1, totalTasks: 2 },
      ]).stalled,
    ).toBe(false);
    expect(
      detectStall([
        { evidenceIds: ["e1"] },
        { evidenceIds: ["e2"], completedTasks: 1, totalTasks: 1 },
      ]).stalled,
    ).toBe(false);
    const repeatedEvidence = detectStall([
      { evidenceIds: ["e1"] },
      { evidenceIds: ["e1"] },
      { evidenceIds: ["e1"] },
      { evidenceIds: ["e1"] },
      { evidenceIds: ["e1"] },
    ]);
    expect(repeatedEvidence.stalled).toBe(true);
    expect(repeatedEvidence.measurableProgress.evidenceItems).toBe(1);
  });
});

describe("PlanExecutionService ledger wiring", () => {
  it("validates caller evidence before dispatch and projects progress after settle", async () => {
    const { journal } = tempJournal();
    const service = new PlanExecutionService({ journal });
    const planInput = {
      schemaVersion: 1,
      objective: "Ledger wiring",
      subtasks: ["a", "b"].map((id) => ({
        id,
        objective: `Objective ${id}`,
        acceptanceCriteria: [`evidence for ${id}`],
        dependencies: id === "b" ? ["a"] : [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      })),
    };
    const runner = async ({
      subtask,
      attemptId,
    }: {
      subtask: { id: string };
      attemptId: string;
    }) => ({
      result: {
        taskId: subtask.id,
        attemptId,
        schemaVersion: 1 as const,
        status: "completed" as const,
        summary: `done-${subtask.id}`,
        findings: [
          {
            claim: `claim-${subtask.id}`,
            evidence: [
              {
                path: `${subtask.id}.ts`,
                line: 1,
                observation: "seen",
                verified: true,
              },
            ],
          },
        ],
        filesRead: [`${subtask.id}.ts`],
        blockers: [],
      },
      usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
    });
    expect(() =>
      service.submit({
        planInput,
        runSubtask: runner as never,
        idempotencyKey: "bad-evidence",
        runId: "run-bad",
        ledger: { facts: [{ ...fact, references: [] }] },
      }),
    ).toThrow(/at least one reference/);
    const submission = service.submit({
      planInput,
      runSubtask: runner as never,
      idempotencyKey: "ledger-run",
      runId: "run-ledger",
      planVersion: 1,
      ledger: { facts: [fact], constraints: ["No second persistence"] },
    });
    expect(submission.ledger?.facts).toEqual([fact]);
    expect(submission.ledger?.taskGraph.map((task) => task.id)).toEqual([
      "a",
      "b",
    ]);
    const result = await submission.promise;
    expect(
      result.records.every((record) => record.status === "completed"),
    ).toBe(true);
    const progress = service.progressLedger("run-ledger");
    expect(progress?.settled).toBe(true);
    expect(progress?.totals.completed).toBe(2);
    expect(progress?.stall.stalled).toBe(false);
  });
});

describe("review fixes stage3", () => {
  it("does not count evidence claims without provenance", () => {
    const { journal } = tempJournal();
    journal.append({ runId: "run-prov", attempt: 1, type: "run_created", payload: { workerIds: ["a", "b"] } });
    const record = (id: string, findings: unknown[]) => ({
      id, objective: id, status: "completed", attempt: 1,
      result: { summary: "done", findings, filesRead: [], blockers: [] },
    });
    journal.append({ runId: "run-prov", workerId: "a", attempt: 1, type: "worker_state", payload: { record: record("a", [
      { claim: "bare claim", evidence: [] },
      { claim: "observation only", evidence: [{ observation: "seen", verified: true }] },
      { claim: "unverified path", evidence: [{ path: "a.ts", line: 1, observation: "seen" }] },
      { claim: "absolute path", evidence: [{ path: "/etc/passwd", line: 1, observation: "seen", verified: true }] },
      { claim: "traversal path", evidence: [{ path: "../outside.ts", line: 1, observation: "seen", verified: true }] },
      { claim: "", evidence: [{ path: "a.ts", line: 1, observation: "seen", verified: true }] },
      { claim: "bad line", evidence: [{ path: "a.ts", line: 0, observation: "seen", verified: true }] },
    ]) } });
    journal.append({ runId: "run-prov", workerId: "b", attempt: 1, type: "worker_state", payload: { record: record("b", [
      { claim: "provenanced", evidence: [{ path: "b.ts", line: 2, observation: "seen", verified: true }, { path: "b.ts", line: 2, observation: "seen again", verified: true }] },
    ]) } });
    const progress = projectProgressLedgerFromJournal(journal, "run-prov");
    expect(progress.workers.find((w) => w.workerId === "a")?.evidenceCount).toBe(0);
    expect(progress.workers.find((w) => w.workerId === "b")?.evidenceCount).toBe(1);
    expect(progress.measurableProgress.evidenceItems).toBe(1);
  });

  it("preserves writeCapabilities in the ledger task graph", () => {
    const input = ledgerInput();
    const ledger = createTaskLedger({
      ...input,
      taskGraph: [
        { ...input.taskGraph[0], kind: "write" as const, writeCapabilities: ["edit_file"] },
        input.taskGraph[1],
      ] as never,
    });
    expect((ledger.taskGraph[0] as { writeCapabilities?: string[] }).writeCapabilities).toEqual(["edit_file"]);
  });

  it("freezes the old graph on stall without feeding the next task or reinvoking an attempt", async () => {
    const calls: Array<{ id: string; attemptId: string; prompt: string }> = [];
    const planInput = {
      schemaVersion: 1,
      objective: "Stall freeze",
      subtasks: ["a", "b", "c", "d"].map((id) => ({
        id, objective: "Objective " + id, acceptanceCriteria: ["evidence"],
        dependencies: [], requiredReadCapabilities: ["read_file"], risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      })),
    };
    const runner = async ({ subtask, attemptId, prompt }: never) => {
      const args = { subtask, attemptId, prompt } as unknown as { subtask: { id: string }; attemptId: string; prompt: string };
      calls.push({ id: args.subtask.id, attemptId: args.attemptId, prompt: args.prompt });
      return {
        result: {
          taskId: args.subtask.id, attemptId: args.attemptId, schemaVersion: 1 as const,
          status: "blocked" as const, summary: "blocked", findings: [], filesRead: [], blockers: ["same blocker"],
        },
        usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
      };
    };
    const service = new PlanExecutionService({ journal: tempJournal().journal });
    const result = await service.submit({
      planInput, runSubtask: runner as never,
      idempotencyKey: "stall-freeze", runId: "run-stall-freeze",
    }).promise;
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
    expect(new Set(calls.map((call) => call.attemptId)).size).toBe(calls.length);
    expect(calls.some((call) => call.prompt.includes("Stall recovery"))).toBe(false);
    expect(result.records.find((record) => record.id === "d")?.result?.summary).toContain("Old task graph frozen");
    expect(result.notice).toContain("none was supplied");
  });

  it("executes a revised task graph under a fenced claim with new attempt identity", async () => {
    const { journal } = tempJournal();
    const calls: Array<{ id: string; attemptId: string }> = [];
    const subtask = (id: string, objective = "Objective " + id) => ({
      id, objective, acceptanceCriteria: ["evidence"], dependencies: [],
      requiredReadCapabilities: ["read_file"], risk: "low",
      budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    });
    const runner = async ({ subtask: task, attemptId }: never) => {
      const args = { subtask: task, attemptId } as unknown as { subtask: { id: string }; attemptId: string };
      calls.push({ id: args.subtask.id, attemptId: args.attemptId });
      const revised = args.subtask.id === "d-revised";
      return {
        result: {
          taskId: args.subtask.id, attemptId: args.attemptId, schemaVersion: 1 as const,
          status: revised ? "completed" as const : "blocked" as const,
          summary: revised ? "revised done" : "blocked",
          findings: revised ? [{ claim: "done", evidence: [{ path: "d.ts", line: 1, observation: "seen", verified: true }] }] : [],
          filesRead: revised ? ["d.ts"] : [], blockers: revised ? [] : ["same blocker"],
        },
        usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
      };
    };
    const service = new PlanExecutionService({ journal });
    const submission = service.submit({
      planInput: { schemaVersion: 1, objective: "Stall replan", subtasks: ["a", "b", "c", "d"].map((id) => subtask(id)) },
      runSubtask: runner as never,
      idempotencyKey: "stall-replan", runId: "run-stall-replan",
      replan: {
        maxReplans: 1,
        propose: ({ nextPlanVersion, records }) => {
          expect(nextPlanVersion).toBe(2);
          expect(records.some((record) => record.id === "d")).toBe(true);
          return { schemaVersion: 1, objective: "Stall replan", subtasks: [subtask("d-revised", "Revised approach for d")] };
        },
      },
    });
    const result = await submission.promise;
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c", "d-revised"]);
    expect(calls[3].attemptId).toContain("replan%3A2");
    expect(new Set(calls.map((call) => call.attemptId)).size).toBe(calls.length);
    expect(submission.ledger?.planVersion).toBe(2);
    expect(submission.ledger?.taskGraph.map((task) => task.id)).toEqual(["d-revised"]);
    expect(result.records.find((record) => record.id === "d-revised")?.status).toBe("completed");
    expect(result.notice).toContain("fenced journal claim");
    const claims = journal.readAll().filter((event) => event.payload.stallReplan === true);
    expect(claims).toHaveLength(1);
    expect(claims[0].payload).toMatchObject({ previousPlanVersion: 1, planVersion: 2, replansUsed: 1, maxReplans: 1 });
    expect(journal.readAll().some((event) => event.type === "plan_version" && event.payload.planVersion === 2)).toBe(true);
  });

  it("rejects an identical or over-budget replan without dispatch", async () => {
    const calls: string[] = [];
    const subtask = (id: string) => ({
      id, objective: "Objective " + id, acceptanceCriteria: ["evidence"], dependencies: [],
      requiredReadCapabilities: ["read_file"], risk: "low",
      budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    });
    const planInput = { schemaVersion: 1, objective: "Stall reject", subtasks: ["a", "b", "c", "d"].map(subtask) };
    const runner = async ({ subtask: task, attemptId }: never) => {
      const args = { subtask: task, attemptId } as unknown as { subtask: { id: string }; attemptId: string };
      calls.push(args.subtask.id);
      return {
        result: { taskId: args.subtask.id, attemptId: args.attemptId, schemaVersion: 1 as const, status: "blocked" as const, summary: "blocked", findings: [], filesRead: [], blockers: ["same blocker"] },
        usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
      };
    };
    const result = await new PlanExecutionService({ journal: tempJournal().journal }).submit({
      planInput, runSubtask: runner as never, idempotencyKey: "stall-reject", runId: "run-stall-reject",
      limits: { maxContextTokens: 32000, maxToolCalls: 32, maxTimeSeconds: 1200 },
      replan: { propose: () => planInput },
    }).promise;
    expect(calls).toEqual(["a", "b", "c"]);
    expect(result.notice).toContain("identical to the stalled graph");
  });
});
