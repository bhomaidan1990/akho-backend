import { describe, expect, it } from "vitest";

import {
  DecompositionPlan,
  validateDecompositionPlan,
} from "./decompositionPlan";
import {
  buildTaskEnvelope,
  checkTypedWorkerResult,
  SubtaskExecutionRecord,
  synthesizeSequentialEvidence,
  waitingReasonFor,
  ZERO_USAGE,
} from "./sequentialExecution";
import { WorkerResult } from "./workerResult";

function plan(): DecompositionPlan {
  const result = validateDecompositionPlan({
    schemaVersion: 1,
    objective: "Trace routing and workers",
    subtasks: [
      {
        id: "a",
        objective: "Trace routing",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["grep_search", "read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "b",
        objective: "Trace workers",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
    ],
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.plan;
}

const good: WorkerResult = {
  schemaVersion: 1,
  status: "completed",
  summary: "Routing is gated",
  findings: [
    {
      claim: "Flag gates routing",
      evidence: [
        {
          path: "backend/config/chatModelRouting.ts",
          line: 191,
          observation: "flag check",
          verified: true,
        },
      ],
    },
  ],
  filesRead: ["backend/config/chatModelRouting.ts"],
  blockers: [],
  taskId: "a",
  attemptId: "attempt:test:a:1",
};

function record(
  id: string,
  status: SubtaskExecutionRecord["status"],
  result?: WorkerResult,
): SubtaskExecutionRecord {
  return {
    id,
    objective: id,
    status,
    attempt: 1,
    result,
    usage: { ...ZERO_USAGE, tokens: 100, toolCalls: 2, wallMs: 50 },
    repairTurns: 0,
  };
}

describe("checkTypedWorkerResult", () => {
  it("envelope and result identity gap-G", () => {
    const task = plan().subtasks[0];
    const envelope = buildTaskEnvelope({ runId: "run-1", planVersion: 1, taskId: task.id, attemptId: "attempt:run-1:a:1", objective: task.objective, acceptanceCriteria: task.acceptanceCriteria, inputArtifacts: [], contextBudget: 8000, requiredCapabilities: task.requiredReadCapabilities, allowedTools: ["read_file"], outputSchema: { type: "worker-result" }, timeout: 300 });
    expect(envelope.attemptId).toContain("attempt:");
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: "attempt:wrong", artifacts: [], tests: [] }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: envelope.attemptId, artifacts: ["out.md"], tests: ["vitest PASS"] }, task, envelope).ok).toBe(true);
    expect(checkTypedWorkerResult({ ...good, blockers: ["blocked"] }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: undefined, attemptId: undefined }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: undefined }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: undefined, attemptId: envelope.attemptId }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: "other", attemptId: envelope.attemptId }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: "attempt:run-1:a:1:repair:1" }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: envelope.attemptId, provenance: { source: "local-swarm-mcp", kind: "summarization", attemptId: "attempt:stale", externalTaskId: "ext-1" } }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: task.id, attemptId: envelope.attemptId, provenance: { source: "local-swarm-mcp", kind: "summarization", attemptId: envelope.attemptId } }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good, taskId: undefined, attemptId: undefined }, task).ok).toBe(false);
    expect(() => buildTaskEnvelope({ ...envelope, contextBudget: 0 })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, attemptId: "attempt:other:a:1" })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, attemptId: "bogus" })).toThrow();
    const mutableSchema: Record<string, unknown> = { nested: { type: "worker-result" } };
    const frozen = buildTaskEnvelope({ ...envelope, outputSchema: mutableSchema });
    (mutableSchema.nested as Record<string, unknown>).type = "mutated";
    expect((frozen.outputSchema.nested as Record<string, unknown>).type).toBe("worker-result");
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.outputSchema.nested)).toBe(true);
    expect(Object.isFrozen(frozen.allowedTools)).toBe(true);
    expect(() => buildTaskEnvelope({ ...envelope, allowedTools: Array(65).fill("read_file") })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, allowedTools: ["read_file", "read_file"] })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, acceptanceCriteria: [""] })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, inputArtifacts: ["../secret"] })).toThrow();
    expect(() => buildTaskEnvelope({ ...envelope, outputSchema: { big: "x".repeat(10001) } })).toThrow();
  });

  it("envelope result identity is exact and required gap-G", () => {
    const task = plan().subtasks[0];
    const envelope = buildTaskEnvelope({ runId: "run-1", planVersion: 1, taskId: task.id, attemptId: "attempt:run-1:a:1", objective: task.objective, acceptanceCriteria: task.acceptanceCriteria, inputArtifacts: [], contextBudget: 8000, requiredCapabilities: task.requiredReadCapabilities, allowedTools: ["read_file"], outputSchema: { type: "worker-result" }, timeout: 300 });
    const exact = { ...good, taskId: task.id, attemptId: envelope.attemptId };
    expect(checkTypedWorkerResult(exact, task, envelope).ok).toBe(true);
    expect(checkTypedWorkerResult({ ...exact, taskId: undefined }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...exact, attemptId: undefined }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...good }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...exact, taskId: "other-task" }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...exact, attemptId: "attempt:run-1:a:0" }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({
      ...exact,
      provenance: { source: "local-swarm-mcp" as const, externalTaskId: "ext-1", kind: "summarization" },
    }, task, envelope).ok).toBe(false);
    expect(checkTypedWorkerResult({
      ...exact,
      provenance: { source: "local-swarm-mcp" as const, attemptId: "attempt:stale", externalTaskId: "ext-1", kind: "summarization" },
    }, task, envelope).ok).toBe(false);
  });

  it("delegated result identity and provenance are exact gap-G", () => {
    const task = {
      ...plan().subtasks[0],
      requiredReadCapabilities: [],
      localDelegation: { kind: "summarization" as const },
    };
    const delegated: WorkerResult = {
      schemaVersion: 1,
      status: "completed",
      summary: "Delegated summary",
      findings: [],
      filesRead: [],
      blockers: [],
      taskId: task.id,
      attemptId: "attempt:run-1:a:1",
      provenance: {
        source: "local-swarm-mcp",
        attemptId: "attempt:run-1:a:1",
        externalTaskId: "ext-1",
        kind: "summarization",
      },
    };
    expect(checkTypedWorkerResult(delegated, task).ok).toBe(true);
    expect(checkTypedWorkerResult({ ...delegated, taskId: undefined }, task).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...delegated, attemptId: undefined }, task).ok).toBe(false);
    expect(checkTypedWorkerResult({ ...delegated, taskId: "other-task" }, task).ok).toBe(false);
    expect(checkTypedWorkerResult({
      ...delegated,
      provenance: { ...delegated.provenance!, attemptId: undefined },
    }, task).ok).toBe(false);
    expect(checkTypedWorkerResult({
      ...delegated,
      provenance: { ...delegated.provenance!, attemptId: "attempt:stale" },
    }, task).ok).toBe(false);
  });

  it("accepts verified evidence-backed success", () => {
    expect(checkTypedWorkerResult(good, plan().subtasks[0]).ok).toBe(true);
  });

  it("rejects empty and unsupported success", () => {
    const task = plan().subtasks[0];
    expect(
      checkTypedWorkerResult(
        { ...good, summary: " ", findings: [], filesRead: [] },
        task,
      ).ok,
    ).toBe(false);
    expect(
      checkTypedWorkerResult(
        {
          ...good,
          findings: [{ claim: "x", evidence: [] }],
        },
        task,
      ).ok,
    ).toBe(false);
    expect(
      checkTypedWorkerResult(
        {
          ...good,
          findings: [
            {
              claim: "x",
              evidence: [{ path: "a.ts", observation: "y", verified: false }],
            },
          ],
        },
        task,
      ).ok,
    ).toBe(false);
    expect(
      checkTypedWorkerResult(
        {
          ...good,
          findings: [
            {
              claim: "x",
              evidence: [{ path: "a.ts", line: 1, observation: "y" }],
            },
          ],
          filesRead: ["a.ts"],
        },
        task,
      ).ok,
    ).toBe(false);
  });

  it("accepts a self-contained answer with no workspace claim", () => {
    const task = {
      ...plan().subtasks[0],
      acceptanceCriteria: ["answer"],
      requiredReadCapabilities: [],
    };
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "completed",
          summary: "Sentiment is positive",
          findings: [{ claim: "Sentiment is positive", evidence: [] }],
          filesRead: [],
          blockers: [],
          taskId: "a",
          attemptId: "attempt:test:a:1",
        },
        task,
      ).ok,
    ).toBe(true);
    // A subtask naming files still requires evidence.
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "completed",
          summary: "Sentiment is positive",
          findings: [{ claim: "Sentiment is positive", evidence: [] }],
          filesRead: [],
          blockers: [],
          taskId: "a",
          attemptId: "attempt:test:a:1",
        },
        { ...task, files: ["notes/input.txt"] },
      ).ok,
    ).toBe(false);
  });

  it("rejects out-of-scope evidence paths", () => {
    const task = plan().subtasks[0];
    for (const path of ["/etc/passwd", "../secret.ts", "https://x.test/a"]) {
      expect(
        checkTypedWorkerResult(
          {
            ...good,
            findings: [{ claim: "x", evidence: [{ path, observation: "y" }] }],
            filesRead: [path],
          },
          task,
        ).ok,
      ).toBe(false);
    }
  });

  it("passes honest blocked results with a reason, rejects silent ones", () => {
    const task = plan().subtasks[0];
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "blocked",
          summary: "",
          findings: [],
          filesRead: [],
          blockers: ["tool unavailable"],
          taskId: "a",
          attemptId: "attempt:test:a:1",
        },
        task,
      ).ok,
    ).toBe(true);
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "blocked",
          summary: "",
          findings: [],
          filesRead: [],
          blockers: [],
        },
        task,
      ).ok,
    ).toBe(false);
  });
});

describe("waitingReasonFor and synthesis", () => {
  it("names waiting and blocked dependency reasons", () => {
    const p = plan();
    const records = new Map([
      ["a", record("a", "running")],
      ["b", record("b", "waiting")],
    ]);
    expect(waitingReasonFor(p.subtasks[1], records)).toContain(
      "Waiting for dependency a",
    );
    records.set("a", record("a", "failed"));
    expect(waitingReasonFor(p.subtasks[1], records)).toContain(
      "Blocked: dependency a ended as failed",
    );
    records.set("a", record("a", "completed", good));
    expect(waitingReasonFor(p.subtasks[1], records)).toBeUndefined();
  });

  it("synthesizes bounded typed findings without transcripts", () => {
    const synthesis = synthesizeSequentialEvidence(plan(), [
      record("a", "completed", good),
      {
        ...record("b", "blocked"),
        waitingReason: "Blocked: dependency a ended as failed",
      },
    ]);
    expect(synthesis.status).toBe("partial");
    expect(synthesis.text).toContain("Flag gates routing");
    expect(synthesis.text).toContain("backend/config/chatModelRouting.ts:191");
    expect(synthesis.text.length).toBeLessThanOrEqual(24000);
    expect(synthesis.totals.tokens).toBe(200);
    expect(synthesis.totals.costUsd).toBeUndefined();
  });
});

describe("conflict attribution", () => {
  it("contradictory findings stay attributed, never merged", () => {
    const record = (
      id: string,
      claim: string,
      observation: string,
    ): SubtaskExecutionRecord => ({
      id,
      objective: id,
      status: "completed",
      attempt: 1,
      usage: { ...ZERO_USAGE },
      repairTurns: 0,
      result: {
        schemaVersion: 1,
        status: "completed",
        summary: claim,
        findings: [
          {
            claim,
            evidence: [
              {
                path: "backend/a.ts",
                line: 10,
                observation,
                verified: true,
              },
            ],
          },
        ],
        filesRead: ["backend/a.ts"],
        blockers: [],
      },
    });
    const synthesis = synthesizeSequentialEvidence(plan(), [
      record("a", "Flag gates routing", "flag check present"),
      record("b", "Routing is ungated", "no flag check"),
    ]);
    expect(synthesis.conflicts).toHaveLength(1);
    expect(synthesis.conflicts[0].location).toBe("backend/a.ts:10");
    expect(
      synthesis.conflicts[0].entries.map((entry) => entry.subtaskId),
    ).toEqual(["a", "b"]);
    expect(synthesis.text).toContain("Conflict at backend/a.ts:10");
    expect(synthesis.text).toContain("attributed, not merged");
    // Both findings survive per subtask.
    expect(synthesis.subtasks[0].findings[0].claim).toBe("Flag gates routing");
    expect(synthesis.subtasks[1].findings[0].claim).toBe("Routing is ungated");
  });

  it("agreeing findings produce no conflict", () => {
    const synthesis = synthesizeSequentialEvidence(plan(), [
      {
        id: "a",
        objective: "a",
        status: "completed",
        attempt: 1,
        usage: { ...ZERO_USAGE },
        repairTurns: 0,
        result: good,
      },
    ]);
    expect(synthesis.conflicts).toEqual([]);
  });
});

describe("truthful blocked synthesis", () => {
  it("read-capable plan subtask cannot complete with no evidence", () => {
    const task = plan().subtasks[0];
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "completed",
          summary: "Done",
          findings: [{ claim: "Done", evidence: [] }],
          filesRead: [],
          blockers: [],
        },
        task,
      ).ok,
    ).toBe(false);
  });
  it("dependent synthesis subtask cannot complete with no verified evidence", () => {
    const task = {
      ...plan().subtasks[1],
      requiredReadCapabilities: [],
      files: undefined,
    };
    expect(
      checkTypedWorkerResult(
        {
          schemaVersion: 1,
          status: "completed",
          summary: "Synthesis done",
          findings: [{ claim: "Synthesis done", evidence: [] }],
          filesRead: [],
          blockers: [],
        },
        task as never,
      ).ok,
    ).toBe(false);
  });
  it("completed record with blocked result synthesizes blocked, not completed", () => {
    const blocked: WorkerResult = {
      schemaVersion: 1,
      status: "blocked",
      summary: "No evidence",
      findings: [],
      filesRead: [],
      blockers: ["no evidence"],
    };
    const synthesis = synthesizeSequentialEvidence(plan(), [
      record("a", "completed", blocked),
      record("b", "blocked", blocked),
    ]);
    expect(synthesis.status).toBe("blocked");
    expect(synthesis.subtasks[0].status).toBe("blocked");
  });
});
