import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerResult } from "../internal/subagents/workerResult";

import {
  buildSubtaskPrompt,
  createPhaseASubtaskRunner,
  executeSequentialPlan as executeSequentialPlanRaw,
  createPlanActCaller,
  PlanExecutionService,
  SequentialPlanExecutor,
  SubtaskRunner,
} from "./sequentialExecutor";
import { validateDecompositionPlan } from "../internal/subagents/decompositionPlan";
import { WorkerJournal } from "./journal";

function planInput() {
  return {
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
        budget: {
          contextTokens: 8000,
          toolCalls: 8,
          timeSeconds: 300,
          costUsd: undefined as number | undefined,
        },
      },
      {
        id: "b",
        objective: "Trace workers",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: {
          contextTokens: 8000,
          toolCalls: 8,
          timeSeconds: 300,
          costUsd: undefined as number | undefined,
        },
      },
      {
        id: "c",
        objective: "Trace UI rows",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: {
          contextTokens: 8000,
          toolCalls: 8,
          timeSeconds: 300,
          costUsd: undefined as number | undefined,
        },
      },
    ],
  };
}

function goodResult(pathName = "backend/a.ts"): WorkerResult {
  return {
    schemaVersion: 1,
    status: "completed",
    summary: "Found it",
    findings: [
      {
        claim: "Claim",
        evidence: [
          { path: pathName, line: 3, observation: "seen", verified: true },
        ],
      },
    ],
    filesRead: [pathName],
    blockers: [],
  };
}

const usage = { contextTokens: 500, toolCalls: 2, tokens: 300, wallMs: 40 };

function identified(runner: SubtaskRunner): SubtaskRunner {
  return async (args) => {
    const outcome = await runner(args);
    if (!outcome.result.taskId && !outcome.result.attemptId) {
      outcome.result = {
        ...outcome.result,
        taskId: args.subtask.id,
        attemptId: args.attemptId,
      };
    }
    return outcome;
  };
}

const executeSequentialPlan: typeof executeSequentialPlanRaw = (args) =>
  executeSequentialPlanRaw({
    ...args,
    runSubtask: identified(args.runSubtask),
  });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildSubtaskPrompt", () => {
  it("includes the bounded task-specific context in the isolated worker packet", () => {
    const context =
      "Original constraints. Relevant files: src/a.ts, test/a.test.ts.";
    const plan = {
      schemaVersion: 1 as const,
      objective: "Investigate the regression",
      subtasks: [],
    };
    const subtask = {
      id: "research",
      objective: "Trace the affected call path",
      context,
      files: ["src/a.ts", "test/a.test.ts"],
      acceptanceCriteria: ["Return file and line evidence"],
      dependencies: [],
      requiredReadCapabilities: ["read_file"],
      kind: "read" as const,
      writeCapabilities: [],
      risk: "normal" as const,
      budget: { contextTokens: 4000, toolCalls: 8, timeSeconds: 180 },
      status: "pending" as const,
      mode: "read-only" as const,
    };
    const prompt = buildSubtaskPrompt(plan as any, subtask as any, new Map());
    expect(prompt).toContain(context);
    expect(prompt).toContain("Relevant files (required task scope)");
    expect(prompt).toContain("- src/a.ts");
    expect(prompt).toContain("- test/a.test.ts");
    expect(prompt).toContain("Allowed read tools only: read_file");
  });
});

describe("executeSequentialPlan", () => {
  it("flag disabled and invalid plan start zero workers", async () => {
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls++;
      return { result: goodResult(), usage };
    };
    const off = await executeSequentialPlan({
      enabled: false,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(off.mode).toBe("single-agent");
    expect(off.workersStarted).toBe(0);
    const invalid = await executeSequentialPlan({
      enabled: true,
      planInput: { schemaVersion: 1, objective: "x", subtasks: [] },
      runSubtask: runner,
    });
    expect(invalid.mode).toBe("single-agent");
    expect(invalid.workersStarted).toBe(0);
    expect(calls).toBe(0);
  });

  it("executes sequentially in dependency order, never in parallel", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const runner: SubtaskRunner = async ({ subtask, prompt }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(subtask.id);
      if (subtask.id === "b") {
        expect(prompt).toContain("Dependency a typed result (completed):");
        expect(prompt).toContain("Claim");
        expect(prompt).toContain("backend/a.ts:3");
        expect(prompt).toContain("(verified): seen");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.mode).toBe("decomposed");
    expect(order).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(1);
    expect(result.synthesis?.status).toBe("completed");
    expect(result.workersStarted).toBe(3);
  });

  it("failed dependency blocks dependents, independent subtasks still run", async () => {
    const seen: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      seen.push(subtask.id);
      if (subtask.id === "a") {
        return {
          result: {
            schemaVersion: 1,
            status: "blocked",
            summary: "",
            findings: [],
            filesRead: [],
            blockers: ["grep tool unavailable"],
          },
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(seen).toEqual(["a", "c"]);
    const b = result.records.find((r) => r.id === "b");
    expect(b?.status).toBe("blocked");
    expect(b?.waitingReason).toContain("dependency a ended as blocked");
    expect(result.synthesis?.status).toBe("partial");
    expect(result.synthesis?.text).toContain("grep tool unavailable");
  });

  it("invalid result gets two repairs, then BLOCKED with history", async () => {
    let calls = 0;
    const runner: SubtaskRunner = async ({ subtask }) => {
      calls++;
      if (subtask.id === "a") {
        return {
          result: { ...goodResult(), findings: [], filesRead: [] },
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    const a = result.records.find((r) => r.id === "a");
    expect(a?.status).toBe("blocked");
    expect(a?.repairTurns).toBe(2);
    expect(a?.repairHistory).toHaveLength(2);
    expect(a?.repairHistory?.[1].outcome).toBe("still-failing");
    expect(a?.decisionReason).toContain("BLOCKED");
    expect(a?.result?.blockers.join(" ")).toContain("unsupported");
    expect(a?.result?.blockers.join(" ")).toContain("Next action");
    // a three times (initial plus two repairs), c once, b never.
    expect(calls).toBe(4);
    expect(result.repairHistory).toHaveLength(2);
  });

  it("missing or stale result identity is rejected, never stamped gap-G", async () => {
    let aCalls = 0;
    const runner: SubtaskRunner = async ({ subtask, attemptId }) => {
      if (subtask.id !== "a")
        return {
          result: { ...goodResult(), taskId: subtask.id, attemptId },
          usage,
        };
      aCalls++;
      if (aCalls === 1) return { result: goodResult(), usage };
      if (aCalls === 2)
        return {
          result: { ...goodResult(), taskId: "a", attemptId: "attempt:stale" },
          usage,
        };
      return { result: { ...goodResult(), taskId: "a", attemptId }, usage };
    };
    const result = await executeSequentialPlanRaw({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    const a = result.records.find((r) => r.id === "a");
    expect(aCalls).toBe(3);
    expect(a?.status).toBe("completed");
    expect(a?.repairTurns).toBe(2);
    expect(a?.result?.attemptId).toContain(":repair:2");
  });

  it("mismatched task identity is rejected, never restamped gap-G", async () => {
    let aCalls = 0;
    const runner: SubtaskRunner = async ({ subtask, attemptId }) => {
      if (subtask.id !== "a")
        return {
          result: { ...goodResult(), taskId: subtask.id, attemptId },
          usage,
        };
      aCalls++;
      if (aCalls === 1)
        return {
          result: { ...goodResult(), taskId: "other", attemptId },
          usage,
        };
      return { result: { ...goodResult(), taskId: "a", attemptId }, usage };
    };
    const result = await executeSequentialPlanRaw({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    const a = result.records.find((r) => r.id === "a");
    expect(aCalls).toBe(2);
    expect(a?.status).toBe("completed");
    expect(a?.repairTurns).toBe(1);
    expect(a?.result?.taskId).toBe("a");
    expect(a?.result?.attemptId).toContain(":repair:1");
  });

  it("repair can succeed on the second bounded attempt", async () => {
    let aCalls = 0;
    const attemptIds: string[] = [];
    const runner: SubtaskRunner = async ({
      subtask,
      repair,
      attemptId,
      envelope,
    }) => {
      if (subtask.id === "a") {
        expect(envelope?.attemptId).toBe(attemptId);
        attemptIds.push(attemptId ?? "");
      }
      if (subtask.id === "a" && ++aCalls === 1) {
        expect(repair).toBeUndefined();
        return {
          result: {
            ...goodResult(),
            findings: [
              {
                claim: "x",
                evidence: [
                  { path: "/etc/passwd", observation: "y", verified: true },
                ],
              },
            ],
            filesRead: ["/etc/passwd"],
          },
          usage,
        };
      }
      if (subtask.id === "a") {
        expect(repair?.errors.join(" ")).toContain("out of scope");
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(result.synthesis?.totals.repairTurns).toBe(1);
    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).not.toBe(attemptIds[0]);
    expect(attemptIds[1]).toContain(":repair:1");
    expect(result.records.find((r) => r.id === "a")?.result?.attemptId).toBe(
      attemptIds[1],
    );
  });

  it("worker retries cannot loop past the repair cap", async () => {
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    let calls = 0;
    const executor = new SequentialPlanExecutor({
      plan: validation.plan,
      order: validation.order,
      runSubtask: identified(async ({ subtask }) => {
        calls++;
        if (subtask.id === "a") {
          return {
            result: { ...goodResult(), findings: [], filesRead: [] },
            usage,
          };
        }
        return { result: goodResult(), usage };
      }),
    });
    await executor.run();
    const callsAfterRun = calls;
    await executor.retrySubtask("a");
    await executor.retrySubtask("a");
    expect(calls).toBe(callsAfterRun);
    const a = executor.snapshotRecords().find((r) => r.id === "a");
    expect(a?.status).toBe("blocked");
    expect(a?.repairTurns).toBe(2);
  });

  it("per-worker and aggregate budgets are enforced", async () => {
    const runner: SubtaskRunner = async () => ({
      result: goodResult(),
      usage: { ...usage, toolCalls: 99 },
    });
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.records[0].status).toBe("budget_exhausted");
    expect(result.records[0].result?.blockers.join(" ")).toContain(
      "exceed subtask budget",
    );
  });

  it("keeps completed findings when only the context estimate exceeds budget", async () => {
    const runner: SubtaskRunner = async () => ({
      result: goodResult(),
      usage: { ...usage, contextTokens: 999999 },
    });
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
    });
    expect(result.records[0].status).toBe("completed");
    expect(result.records[0].result?.findings.length).toBeGreaterThan(0);
  });

  it("repair budget is bounded and aggregate headroom reaches later subtasks", async () => {
    const plan = planInput();
    for (const subtask of plan.subtasks) {
      subtask.budget = {
        contextTokens: 35000,
        toolCalls: 18,
        timeSeconds: 300,
        costUsd: undefined,
      };
      subtask.dependencies = [];
    }
    const seenBudgets: Record<string, number[]> = {};
    const runner: SubtaskRunner = async ({ subtask, repair }) => {
      (seenBudgets[subtask.id] ??= []).push(subtask.budget.toolCalls);
      const attemptUsage = {
        contextTokens: 10000,
        toolCalls: subtask.budget.toolCalls,
        tokens: 1000,
        wallMs: 1000,
      };
      if (subtask.id === "a" && !repair) {
        return {
          result: { ...goodResult(), findings: [], filesRead: [] },
          usage: attemptUsage,
        };
      }
      return { result: goodResult(), usage: attemptUsage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: plan,
      runSubtask: runner,
      limits: {
        maxContextTokens: 200000,
        maxToolCalls: 54,
        maxTimeSeconds: 1800,
      },
    });
    expect(seenBudgets.a[1]).toBeLessThanOrEqual(6);
    expect(seenBudgets.c[0]).toBeLessThanOrEqual(12);
    expect(result.records.map((record) => record.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
  });

  it("unknown and projected aggregate cost cannot bypass the cap #131", async () => {
    const plan = planInput();
    plan.subtasks = plan.subtasks.slice(0, 2);
    for (const subtask of plan.subtasks)
      subtask.budget = { ...subtask.budget, costUsd: 0.4 };
    let aCalls = 0;
    const runner: SubtaskRunner = async ({ subtask }) => {
      if (subtask.id === "a" && aCalls++ === 0) {
        return {
          result: { ...goodResult(), findings: [], filesRead: [] },
          usage: { ...usage, costUsd: 0.4 },
        };
      }
      return { result: goodResult(), usage: { ...usage, costUsd: 0.4 } };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: plan,
      runSubtask: runner,
      limits: {
        maxContextTokens: 200000,
        maxToolCalls: 120,
        maxTimeSeconds: 1800,
        maxCostUsd: 1,
      },
    });
    expect(result.records[0].status).toBe("completed");
    expect(result.records[1].status).toBe("budget_exhausted");
    expect(result.records[1].result?.blockers.join(" ")).toContain(
      "Aggregate cost",
    );
  });

  it("cancel and retry are independent per subtask", async () => {
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    let aAttempts = 0;
    const executor = new SequentialPlanExecutor({
      plan: validation.plan,
      order: validation.order,
      runSubtask: identified(async ({ subtask }) => {
        if (subtask.id === "a" && ++aAttempts === 1) {
          return {
            result: {
              schemaVersion: 1,
              status: "failed",
              summary: "boom",
              findings: [],
              filesRead: [],
              blockers: ["boom"],
            },
            usage,
          };
        }
        return { result: goodResult(), usage };
      }),
    });
    expect(executor.cancelSubtask("c")).toBe(true);
    const first = await executor.run();
    expect(first.status).toBe("blocked");
    const retried = await executor.retrySubtask("a");
    const records = executor.snapshotRecords();
    expect(records.find((r) => r.id === "a")?.attempt).toBe(2);
    expect(records.find((r) => r.id === "a")?.status).toBe("completed");
    expect(records.find((r) => r.id === "b")?.status).toBe("completed");
    expect(records.find((r) => r.id === "c")?.status).toBe("cancelled");
    expect(retried.status).toBe("partial");
  });
});

describe("createPhaseASubtaskRunner", () => {
  it("reuses Phase A loop, filters tools, blocked tool is a blocker", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seq-runs-"));
    dirs.push(dir);
    const offered: string[][] = [];
    let index = 0;
    const turns = [
      { tool: "terminal", args: { command: "ls" } },
      {
        tool: "submit_result",
        args: {
          summary: "Blocked tool recorded",
          findings: [
            {
              claim: "Terminal unavailable",
              evidence: [
                {
                  path: "backend/a.ts",
                  line: 1,
                  observation: "blocked message",
                },
              ],
            },
          ],
          filesRead: ["backend/a.ts"],
          blockers: [],
        },
      },
    ];
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        _messages: unknown,
        _signal: AbortSignal,
        options?: { tools?: Array<{ function: { name: string } }> },
      ) {
        offered.push((options?.tools ?? []).map((tool) => tool.function.name));
        const turn = turns[Math.min(index++, turns.length - 1)];
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${index}`,
              type: "function",
              function: {
                name: turn.tool,
                arguments: JSON.stringify(turn.args),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const executed: string[] = [];
    const runner = createPhaseASubtaskRunner({
      llm,
      recordDir: dir,
      executeTool: async (name) => {
        executed.push(name);
        return "output";
      },
      verifyEvidenceFile: async () => 10,
    });
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan");
    const outcome = await runner({
      subtask: validation.plan.subtasks[0],
      prompt: "trace",
      attempt: 1,
      signal: new AbortController().signal,
    });
    // Terminal never reaches the executor, evidence unverified
    // because no file was accessed, checker will reject success.
    expect(executed).toEqual([]);
    expect(outcome.result.findings[0].evidence[0].verified).toBe(false);
    expect(offered[0]).toContain("grep_search");
    expect(offered[0]).not.toContain("ls");
    expect(offered[0]).not.toContain("terminal");
  });
});

// Admission and reservations (issue #22, M4.S2).
import { ReservationManager } from "../internal/subagents/admission";
import { resolveCapacity } from "../internal/subagents/capacityTelemetry";

function cloudPool(capacity: number) {
  return resolveCapacity({
    kind: "model-host",
    origin: "cloud",
    providerId: "p",
    observedAt: new Date().toISOString(),
    providerLimit: capacity,
  });
}

function independentPlan(count: number) {
  return {
    schemaVersion: 1,
    objective: "Parallel read-only",
    subtasks: Array.from({ length: count }, (_, index) => ({
      id: `t${index}`,
      objective: `Trace area ${index}`,
      acceptanceCriteria: ["evidence"],
      dependencies: [],
      requiredReadCapabilities: ["read_file"],
      risk: "low",
      budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    })),
  };
}

describe("admission scheduling", () => {
  it("known independent cloud capacity runs in parallel within the pool", async () => {
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(6),
      runSubtask: runner,
      admission: { pools: [cloudPool(3)] },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(3);
  });

  it("unknown capacity stays serial and queued work shows a wait reason", async () => {
    let active = 0;
    let maxActive = 0;
    const waitReasons: string[] = [];
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(3),
      runSubtask: runner,
      admission: { pools: [resolveCapacity(undefined)] },
      onState: (records) => {
        for (const record of records) {
          if (record.waitingReason?.includes("Waiting for capacity")) {
            waitReasons.push(record.waitingReason);
          }
        }
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(1);
    expect(waitReasons.length).toBeGreaterThan(0);
    expect(waitReasons[0]).toContain("Queued, not started");
  });

  it("MCP pool constrains admission even when model capacity remains", async () => {
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(4)],
        requirementsFor: () => [
          { poolKey: "mcp-tool-server:shared", capacity: 1 },
        ],
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBe(1);
  });

  it("silent worker lease expires and fences completion gap-D", async () => {
    const globalManager = new ReservationManager();
    const runner: SubtaskRunner = async ({ subtask }) => {
      if (subtask.id === "t0")
        await new Promise((resolve) => setTimeout(resolve, 130));
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(1)],
        perRunLimit: 1,
        globalLimit: 1,
        globalManager,
        leaseMs: 45,
      },
    });
    expect(result.records[0].status).toBe("unknown");
    expect(result.records[0].result?.status).not.toBe("completed");
    const replacement = globalManager.tryAcquire("replacement", [
      { poolKey: "global:workers", capacity: 1 },
    ]);
    expect(replacement.ok).toBe(true);
    if (replacement.ok) replacement.reservation.release();
  });

  it("verified progress heartbeat renews lease gap-D", async () => {
    const globalManager = new ReservationManager();
    const runner: SubtaskRunner = async ({ subtask, onHeartbeat }) => {
      for (let i = 0; subtask.id === "t0" && i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        onHeartbeat?.();
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(1)],
        perRunLimit: 1,
        globalLimit: 1,
        globalManager,
        leaseMs: 60,
      },
    });
    expect(result.records[0].status).toBe("completed");
    expect(globalManager.activeCount()).toBe(0);
  });

  it("global lease expiry fences concurrent completion as unknown gap-D", async () => {
    let fakeNow = 1000;
    const globalManager = new ReservationManager({ now: () => fakeNow });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const runner: SubtaskRunner = async ({ signal, onHeartbeat }) => {
      calls++;
      const beat =
        calls > 1 ? setInterval(() => onHeartbeat?.(), 20) : undefined;
      started();
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
        setTimeout(resolve, 400);
      });
      if (beat) clearInterval(beat);
      return { result: goodResult(), usage };
    };
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(1)],
        perRunLimit: 1,
        globalLimit: 1,
        globalManager,
        leaseMs: 90,
      },
    });
    await startedPromise;
    fakeNow += 10000;
    const result = await running;
    expect(result.records[0].status).toBe("unknown");
    expect(result.records[0].result?.status).not.toBe("completed");
    expect(result.records[1].status).toBe("completed");
    const replacement = globalManager.tryAcquire("replacement", [
      { poolKey: "global:workers", capacity: 1 },
    ]);
    expect(replacement.ok).toBe(true);
    if (replacement.ok) replacement.reservation.release();
  });

  it("lease time passing before commit fences completion without abort gap-D", async () => {
    let fakeNow = 1000;
    const globalManager = new ReservationManager({ now: () => fakeNow });
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls++;
      if (calls === 1) fakeNow += 10000;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(1)],
        perRunLimit: 1,
        globalLimit: 1,
        globalManager,
        leaseMs: 90,
      },
    });
    expect(result.records[0].status).toBe("unknown");
    expect(result.records[0].result?.status).not.toBe("completed");
  });

  it("per-run and global limits hold across concurrent plan runs", async () => {
    const globalManager = new ReservationManager();
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return { result: goodResult(), usage };
    };
    const admission = {
      pools: [cloudPool(8)],
      perRunLimit: 2,
      globalLimit: 3,
      globalManager,
    };
    const [one, two] = await Promise.all([
      executeSequentialPlan({
        enabled: true,
        planInput: independentPlan(4),
        runSubtask: runner,
        admission,
      }),
      executeSequentialPlan({
        enabled: true,
        planInput: independentPlan(4),
        runSubtask: runner,
        admission,
      }),
    ]);
    expect(one.synthesis?.status).toBe("completed");
    expect(two.synthesis?.status).toBe("completed");
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(globalManager.activeCount()).toBe(0);
  });

  it("failed dependencies prevent downstream, siblings still complete", async () => {
    const started: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      started.push(subtask.id);
      if (subtask.id === "a") {
        return {
          result: {
            schemaVersion: 1,
            status: "failed",
            summary: "boom",
            findings: [],
            filesRead: [],
            blockers: ["boom"],
          } as WorkerResult,
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: planInput(),
      runSubtask: runner,
      admission: { pools: [cloudPool(3)] },
    });
    expect(started).not.toContain("b");
    expect(started).toContain("c");
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("b")).toBe("blocked");
    expect(byId.get("c")).toBe("completed");
  });

  it("reservations release on failure, timeout, exception, and cancel", async () => {
    const globalManager = new ReservationManager();
    const runner: SubtaskRunner = async ({ subtask, signal }) => {
      if (subtask.id === "t0") {
        throw new Error("startup exploded");
      }
      if (subtask.id === "t1") {
        return {
          result: {
            schemaVersion: 1,
            status: "timed_out",
            summary: "timed out",
            findings: [],
            filesRead: [],
            blockers: ["timeout"],
          } as WorkerResult,
          usage,
        };
      }
      if (subtask.id === "t2") {
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 200);
        });
        return { result: goodResult(), usage };
      }
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(4)],
        globalManager,
      },
      onExecutor: (created) => {
        executor = created;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor?.cancelSubtask("t2")).toBe(true);
    const result = await running;
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("t0")).toBe("failed");
    expect(byId.get("t1")).toBe("timed_out");
    expect(byId.get("t2")).toBe("cancelled");
    expect(byId.get("t3")).toBe("completed");
    expect(globalManager.activeCount()).toBe(0);
  });

  it("cancelling a queued subtask never starts it and frees the queue", async () => {
    const started: string[] = [];
    const runner: SubtaskRunner = async ({ subtask }) => {
      started.push(subtask.id);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(3),
      runSubtask: runner,
      admission: { pools: [cloudPool(1)] },
      onExecutor: (created) => {
        executor = created;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(executor?.cancelSubtask("t1")).toBe(true);
    const result = await running;
    expect(started).toEqual(["t0", "t2"]);
    const byId = new Map(result.records.map((r) => [r.id, r.status]));
    expect(byId.get("t1")).toBe("cancelled");
    expect(byId.get("t2")).toBe("completed");
  });

  it("retry goes through admission and releases afterwards", async () => {
    const globalManager = new ReservationManager();
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls++;
      if (calls === 1) {
        return {
          result: {
            schemaVersion: 1,
            status: "failed",
            summary: "first attempt failed",
            findings: [],
            filesRead: [],
            blockers: ["transient"],
          } as WorkerResult,
          usage,
        };
      }
      return { result: goodResult(), usage };
    };
    let executor: SequentialPlanExecutor | undefined;
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: runner,
      admission: { pools: [cloudPool(1)], globalManager },
      onExecutor: (created) => {
        executor = created;
      },
    });
    expect(result.records[0].status).toBe("failed");
    expect(globalManager.activeCount()).toBe(0);
    const synthesis = await executor?.retrySubtask("t0");
    expect(synthesis?.status).toBe("completed");
    expect(globalManager.activeCount()).toBe(0);
  });

  it("stress: races across many launches never oversubscribe", async () => {
    const globalManager = new ReservationManager();
    let active = 0;
    let maxActive = 0;
    const runner: SubtaskRunner = async ({ subtask }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) =>
        setTimeout(resolve, (subtask.id.charCodeAt(1) % 3) + 1),
      );
      active--;
      return { result: goodResult(), usage };
    };
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(6),
      runSubtask: runner,
      admission: {
        pools: [cloudPool(2)],
        perRunLimit: 2,
        globalLimit: 2,
        globalManager,
        requirementsFor: () => [
          { poolKey: "mcp-tool-server:shared", capacity: 2 },
        ],
      },
    });
    expect(result.synthesis?.status).toBe("completed");
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(globalManager.activeCount()).toBe(0);
  });
});

describe("per-task model resource admission", () => {
  it("reserves each task against its selected model host, not the parent host", async () => {
    const hostByTask: Record<string, string> = {
      t0: "ssh:host-a",
      t1: "ssh:host-a",
      t2: "remote:host-b",
      t3: "remote:host-b",
    };
    const activeByHost = new Map<string, number>();
    const maxByHost = new Map<string, number>();
    let totalActive = 0;
    let maxTotal = 0;

    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(4),
      runSubtask: async ({ subtask }) => {
        const host = hostByTask[subtask.id];
        const active = (activeByHost.get(host) ?? 0) + 1;
        activeByHost.set(host, active);
        maxByHost.set(host, Math.max(maxByHost.get(host) ?? 0, active));
        totalActive++;
        maxTotal = Math.max(maxTotal, totalActive);
        await new Promise((resolve) => setTimeout(resolve, 20));
        totalActive--;
        activeByHost.set(host, (activeByHost.get(host) ?? 1) - 1);
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 4,
        prepareRequirementsFor: async (subtask) => [
          {
            poolKey: `model-host:${hostByTask[subtask.id]}`,
            capacity: 1,
          },
        ],
      },
    });

    expect(result.synthesis?.status).toBe("completed");
    expect(maxByHost.get("ssh:host-a")).toBe(1);
    expect(maxByHost.get("remote:host-b")).toBe(1);
    // Different selected hosts can execute concurrently.
    expect(maxTotal).toBe(2);
  });

  it("blocks a subtask when model selection cannot produce an eligible worker", async () => {
    let workerCalls = 0;
    const result = await executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: async () => {
        workerCalls++;
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 2,
        prepareRequirementsFor: async (subtask) => {
          if (subtask.id === "t0") {
            throw new Error(
              "Model routing found no eligible model: tool-use capability missing or unknown.",
            );
          }
          return [{ poolKey: "model-host:eligible", capacity: 1 }];
        },
      },
    });

    expect(workerCalls).toBe(1);
    expect(result.records.find((record) => record.id === "t0")?.status).toBe(
      "blocked",
    );
    expect(
      result.records.find((record) => record.id === "t0")?.decisionReason,
    ).toContain("no eligible model");
    expect(result.records.find((record) => record.id === "t1")?.status).toBe(
      "completed",
    );
  });

  it("caches a worker model assignment across repair retries", async () => {
    let preparationCalls = 0;
    let executionCalls = 0;
    let executor: SequentialPlanExecutor | undefined;
    const running = executeSequentialPlan({
      enabled: true,
      planInput: independentPlan(2),
      runSubtask: async () => {
        executionCalls++;
        if (executionCalls === 1) {
          return {
            result: {
              schemaVersion: 1,
              status: "failed",
              summary: "transient",
              findings: [],
              filesRead: [],
              blockers: ["transient"],
            } as WorkerResult,
            usage,
          };
        }
        return { result: goodResult(), usage };
      },
      admission: {
        pools: [],
        perRunLimit: 1,
        prepareRequirementsFor: async () => {
          preparationCalls++;
          return [{ poolKey: "model-host:pinned-worker", capacity: 1 }];
        },
      },
      onExecutor: (created) => {
        executor = created;
      },
    });
    const first = await running;
    expect(first.records.find((record) => record.id === "t0")?.status).toBe(
      "failed",
    );
    expect(preparationCalls).toBe(2);
    await executor?.retrySubtask("t0");
    // t1 was prepared once by the first run; t0 reuses its cached
    // assignment on retry and does not ask the router to reselect.
    expect(preparationCalls).toBe(2);
  });
  it("passes a live fence to each subtask and invalidates it after the outcome gap-B", async () => {
    const validation = validateDecompositionPlan(planInput());
    if (!validation.ok) throw new Error("plan invalid");
    const fences: Array<(() => boolean) | undefined> = [];
    const liveDuring: boolean[] = [];
    const runner: SubtaskRunner = async ({ fence }) => {
      fences.push(fence);
      liveDuring.push(fence?.() === true);
      return { result: goodResult(), usage };
    };
    const executor = new SequentialPlanExecutor({
      plan: validation.plan,
      order: validation.order,
      runSubtask: runner,
      runId: "run-fence",
    });
    await executor.run();
    expect(fences.length).toBeGreaterThan(0);
    expect(liveDuring.every(Boolean)).toBe(true);
    expect(fences.every((fence) => fence?.() === false)).toBe(true);
  });
});

describe("PlanActCaller gap-H production boundary", () => {
  it("concurrent and restart duplicates do not redispatch, dependency context only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-act-caller-"));
    dirs.push(dir);
    const prompts = new Map<string, string>();
    let starts = 0;
    const runSubtask: SubtaskRunner = async ({
      subtask,
      prompt,
      attemptId,
    }) => {
      starts += 1;
      prompts.set(subtask.id, prompt);
      return {
        result: {
          ...goodResult(`backend/${subtask.id}.ts`),
          summary: `evidence-${subtask.id}`,
          taskId: subtask.id,
          attemptId,
        },
        usage,
      };
    };
    const caller = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    );
    const otherCaller = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    );
    const input = {
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan-act:caller:1",
      runId: "run-plan-act-caller",
      planVersion: 1,
    };
    const first = caller.submit(input);
    const concurrent = otherCaller.submit({
      ...input,
      runId: "run-plan-act-caller-duplicate",
    });
    expect(concurrent.duplicate).toBe(true);
    expect(concurrent.runId).toBe(first.runId);
    await Promise.all([first.promise, concurrent.promise]);
    expect(starts).toBe(3);
    expect(prompts.get("b")).toContain("evidence-a");
    expect(prompts.get("b")).not.toContain("evidence-c");

    const restarted = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    );
    const afterRestart = restarted.submit({
      ...input,
      runId: "run-plan-act-caller-restart",
    });
    expect(afterRestart.duplicate).toBe(true);
    expect(afterRestart.runId).toBe(first.runId);
    const restored = await afterRestart.promise;
    expect(restored.workersStarted).toBe(0);
    expect(starts).toBe(3);
  });
});

describe("PlanExecutionService gap-H", () => {
  it("duplicate submit same run, snapshot timeline, no redispatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-"));
    dirs.push(dir);
    const journal = new WorkerJournal(dir);
    let starts = 0;
    const runSubtask: SubtaskRunner = identified(async () => {
      starts++;
      return { result: goodResult(), usage };
    });
    const service = new PlanExecutionService({ journal });
    const first = service.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:1",
      runId: "run-plan-1",
      planVersion: 1,
    });
    const dup = service.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:1",
      runId: "run-plan-1",
      planVersion: 1,
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.runId).toBe(first.runId);
    await first.promise;
    expect(starts).toBe(3);
    const snap = service.snapshot("run-plan-1");
    expect(snap?.records.every((r) => r.status === "completed")).toBe(true);
    expect(snap?.timeline.length).toBeGreaterThan(0);
    const restarted = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    });
    const dup2 = restarted.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:1",
      runId: "run-plan-1",
      planVersion: 1,
    });
    expect(dup2.duplicate).toBe(true);
    await dup2.promise;
    expect(starts).toBe(3);
    const restored = restarted.snapshot("run-plan-1");
    expect(restored?.settled).toBe(true);
    expect(restored?.records[0].objective).not.toBe(restored?.records[0].id);
    expect(restored?.records[0].objective.length).toBeGreaterThan(3);
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-open-"));
    dirs.push(dir2);
    const openJournal = new WorkerJournal(dir2);
    openJournal.append({
      runId: "run-open",
      attempt: 1,
      type: "dispatch_claim",
      payload: {
        idempotencyKey: "plan:open",
        planExecution: true,
        planVersion: 1,
      },
    });
    openJournal.recordPlanVersion({
      runId: "run-open",
      attempt: 1,
      planVersion: 1,
      planHash: "h",
      subtaskIds: ["a", "b", "c"],
      plan: planInput() as never,
    });
    const openSnap = new PlanExecutionService({
      journal: openJournal,
    }).snapshot("run-open");
    expect(openSnap?.settled).toBe(false);
    expect(openSnap?.records[0]).toMatchObject({
      id: "a",
      objective: "Trace routing",
      status: "unknown",
    });
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-recovery-"));
    dirs.push(dir3);
    const recovery = new WorkerJournal(dir3);
    recovery.recordPlanVersion({
      runId: "run-recovery",
      attempt: 1,
      planVersion: 1,
      planHash: "h",
      subtaskIds: ["a", "b", "c"],
      plan: planInput() as never,
    });
    const repairAttemptId = "attempt:run-recovery:a:1:repair:1";
    const workerEvent = (status: string, attemptId: string, result?: unknown) =>
      recovery.append({
        runId: "run-recovery",
        workerId: "a",
        attemptId,
        attempt: 1,
        type: "worker_state",
        payload: {
          workers: [{ workerId: "a", attemptId, attempt: 1, status, result }],
        },
      });
    workerEvent("unknown", repairAttemptId);
    workerEvent("completed", repairAttemptId, {
      ...goodResult(),
      taskId: "a",
      attemptId: "attempt:run-recovery:a:1",
      provenance: {
        source: "local-swarm-mcp",
        kind: "summarization",
        attemptId: "attempt:run-recovery:a:1",
        externalTaskId: "ext-stale",
      },
    });
    expect(
      new PlanExecutionService({ journal: recovery }).snapshot("run-recovery")
        ?.records[0].status,
    ).toBe("unknown");
    workerEvent("completed", repairAttemptId, {
      ...goodResult(),
      taskId: "a",
      attemptId: repairAttemptId,
      provenance: {
        source: "local-swarm-mcp",
        kind: "summarization",
        attemptId: repairAttemptId,
        externalTaskId: "ext-1",
      },
    });
    const recovered = new PlanExecutionService({ journal: recovery }).snapshot(
      "run-recovery",
    );
    expect(recovered?.records[0].status).toBe("completed");
    expect(recovered?.records[0].result?.attemptId).toBe(repairAttemptId);
  });

  it("plan version change under same idempotency key conflicts, disconnect snapshot authoritative", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-version-"));
    dirs.push(dir);
    let starts = 0;
    const runSubtask: SubtaskRunner = identified(async () => {
      starts++;
      return { result: goodResult(), usage };
    });
    const service = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    });
    const first = service.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:v",
      runId: "run-v1",
      planVersion: 1,
    });
    await first.promise;
    const changed = planInput();
    changed.objective = "Different objective";
    expect(() =>
      service.submit({
        planInput: changed,
        runSubtask,
        idempotencyKey: "plan:v",
        runId: "run-v2",
        planVersion: 2,
      }),
    ).toThrow(/different plan version/);
    const restarted = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    });
    expect(() =>
      restarted.submit({
        planInput: changed,
        runSubtask,
        idempotencyKey: "plan:v",
        runId: "run-v2",
        planVersion: 2,
      }),
    ).toThrow(/different plan version/);
    expect(starts).toBe(3);
    const snap = restarted.snapshot("run-v1");
    expect(snap?.planVersion).toBe(1);
    expect(snap?.records.every((r) => r.status === "completed")).toBe(true);
  });

  it("validation failure and journal failure leave no unresolved claim", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-claim-"));
    dirs.push(dir);
    const journal = new WorkerJournal(dir);
    let starts = 0;
    const runSubtask: SubtaskRunner = identified(async () => {
      starts++;
      return { result: goodResult(), usage };
    });
    const service = new PlanExecutionService({ journal });
    await service.submit({
      planInput: { schemaVersion: 1, objective: "x", subtasks: [] },
      runSubtask,
      idempotencyKey: "plan:bad",
      runId: "run-bad",
    }).promise;
    expect(journal.readAll().some((e) => e.type === "dispatch_claim")).toBe(
      false,
    );
    const ok = service.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:bad",
      runId: "run-bad",
    });
    expect(ok.duplicate).toBe(false);
    await ok.promise;
    expect(starts).toBe(3);
    const failing = new WorkerJournal(dir);
    const orig = failing.recordPlanVersion.bind(failing);
    let failOnce = true;
    failing.recordPlanVersion = ((input: never) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("disk full");
      }
      return orig(input);
    }) as typeof failing.recordPlanVersion;
    const svc2 = new PlanExecutionService({ journal: failing });
    expect(() =>
      svc2.submit({
        planInput: planInput(),
        runSubtask,
        idempotencyKey: "plan:journal",
        runId: "run-journal",
      }),
    ).toThrow(/disk full/);
    expect(starts).toBe(3);
    const retry = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    }).submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:journal",
      runId: "run-journal-retry",
    });
    expect(retry.duplicate).toBe(false);
    await retry.promise;
    expect(starts).toBe(6);
  });

  it("execution rejection resolves claim, duplicate returns settled failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-reject-"));
    dirs.push(dir);
    const journal = new WorkerJournal(dir);
    const runSubtask: SubtaskRunner = identified(async () => ({
      result: goodResult(),
      usage,
    }));
    const service = new PlanExecutionService({ journal });
    const sub = service.submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:reject",
      runId: "run-reject",
      onState: () => {
        throw new Error("consumer boom");
      },
    });
    const result = await sub.promise;
    expect(result.notice).toMatch(/execution failed/i);
    expect(
      journal.readAll().some((e) => e.payload.planExecutionSettled === true),
    ).toBe(true);
    const dup = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    }).submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:reject",
      runId: "run-reject-2",
    });
    expect(dup.duplicate).toBe(true);
    expect(
      (await dup.promise).records.every((r) => r.status !== "completed"),
    ).toBe(true);
  });

  it("stale claim-only crash is recoverable, dispatched crash stays unknown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-crash-"));
    dirs.push(dir);
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "run-crash",
      attempt: 1,
      type: "dispatch_claim",
      payload: {
        idempotencyKey: "plan:crash",
        planExecution: true,
        planVersion: 1,
        claimedAt: Date.now() - 10 * 60_000,
      },
    });
    let starts = 0;
    const runSubtask: SubtaskRunner = identified(async () => {
      starts++;
      return { result: goodResult(), usage };
    });
    const retry = new PlanExecutionService({ journal }).submit({
      planInput: planInput(),
      runSubtask,
      idempotencyKey: "plan:crash",
      runId: "run-crash-retry",
    });
    expect(retry.duplicate).toBe(false);
    await retry.promise;
    expect(starts).toBe(3);
  });

  it("restart reconstructs workers from final settled payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-exec-final-"));
    dirs.push(dir);
    const journal = new WorkerJournal(dir);
    journal.append({
      runId: "run-final",
      attempt: 1,
      type: "dispatch_claim",
      payload: {
        idempotencyKey: "plan:final",
        planExecution: true,
        planVersion: 1,
      },
    });
    journal.recordPlanVersion({
      runId: "run-final",
      attempt: 1,
      planVersion: 1,
      planHash: "h",
      subtaskIds: ["a", "b", "c"],
      plan: planInput() as never,
    });
    const mk = (id: string, status: string, repairTurns = 0) => ({
      workerId: id,
      attemptId: `attempt:run-final:${id}:1${repairTurns ? `:repair:${repairTurns}` : ""}`,
      attempt: 1,
      title: `Objective ${id}`,
      objective: `Objective ${id}`,
      status,
      repairTurns,
      waitingReason: status === "blocked" ? "waiting dep" : undefined,
      usage: { contextTokens: 5, toolCalls: 1, tokens: 7, wallMs: 9 },
      result: {
        schemaVersion: 1,
        status: status === "partial" ? "blocked" : status,
        summary: `s-${id}`,
        findings: [],
        filesRead: [],
        blockers: status === "completed" ? [] : ["b1"],
        taskId: id,
        attemptId: `attempt:run-final:${id}:1${repairTurns ? `:repair:${repairTurns}` : ""}`,
      },
    });
    journal.append({
      runId: "run-final",
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecutionSettled: true,
        status: "settled",
        workers: [
          mk("a", "completed", 1),
          mk("b", "blocked"),
          mk("c", "failed"),
        ],
      },
    });
    journal.recordRepairHistory({
      runId: "run-final",
      entry: {
        schemaVersion: 1,
        id: "r1",
        subtaskId: "a",
        attempt: 1,
        repairAttempt: 1,
        failureCategory: "missing-evidence",
        outcome: "repaired",
        tokens: 1,
        latencyMs: 1,
        checkIds: [],
        provenanceRef: "p",
        startedAt: 1,
        endedAt: 2,
      } as never,
    });
    const snap = new PlanExecutionService({
      journal: new WorkerJournal(dir),
    }).snapshot("run-final");
    expect(snap?.settled).toBe(true);
    expect(snap?.records.map((r) => r.status)).toEqual([
      "completed",
      "blocked",
      "failed",
    ]);
    expect(snap?.records[0].attemptId).toContain(":repair:1");
    expect(snap?.records[0].result?.summary).toBe("s-a");
    expect(snap?.records[0].repairHistory).toHaveLength(1);
    expect(snap?.records[1].waitingReason).toBe("waiting dep");
    expect(snap?.records[2].usage.tokens).toBe(7);
  });
});
