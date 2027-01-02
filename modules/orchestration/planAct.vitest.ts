import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerJournal } from "../../subagents/journal";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import { bindSessionToolAuthorization } from "../../internal/tools/permissions/permissionModes";
import { issueDelegationGrant } from "./workerIsolation";
import {
  createPlanActCaller,
  executePlanAct,
  parsePlanMarkdown,
  PlanExecutionService,
} from "./planAct";

const markdown = `# Demo plan

- [ ] a: First task
- [ ] b: Second task (depends: a)
`;

describe("plan markdown boundary", () => {
  it("parses checkbox tasks with dependencies", () => {
    const plan = parsePlanMarkdown(markdown);
    expect(plan.title).toBe("Demo plan");
    expect(plan.tasks.map((task) => task.id)).toEqual(["a", "b"]);
    expect(plan.tasks[1].dependencies).toEqual(["a"]);
  });

  it("rejects empty and whitespace-only plans", () => {
    expect(() => parsePlanMarkdown("")).toThrow(/no tasks/);
    expect(() => parsePlanMarkdown("  \n\n  ")).toThrow(/no tasks/);
    expect(() => parsePlanMarkdown("# Title only\n")).toThrow(/no tasks/);
  });

  it("rejects duplicate, missing, and cyclic dependencies", () => {
    expect(() =>
      parsePlanMarkdown("# T\n\n- [ ] a: One\n- [ ] a: Two\n"),
    ).toThrow();
    expect(() =>
      parsePlanMarkdown("# T\n\n- [ ] a: One (depends: missing)\n"),
    ).toThrow();
    expect(() =>
      parsePlanMarkdown(
        "# T\n\n- [ ] a: One (depends: b)\n- [ ] b: Two (depends: a)\n",
      ),
    ).toThrow();
  });

  it("preserves completion, acceptance, capabilities, kind, and context", () => {
    const plan = parsePlanMarkdown(`# Demo

- [x] a: First task
  - acceptance: tests pass; evidence cited
  - capabilities: read_file, grep_search
- [ ] b: Implement it (depends: a)
  - acceptance: behavior verified
  - capabilities: read_file, edit_file
  - kind: write
  - context: Keep the existing permission gate.
  - vision: true
`);
    expect(plan.tasks[0].status).toBe("completed");
    expect(plan.tasks[0].acceptanceCriteria).toEqual([
      "tests pass",
      "evidence cited",
    ]);
    expect(plan.tasks[0].requiredCapabilities).toEqual([
      "read_file",
      "grep_search",
    ]);
    expect(plan.tasks[1].status).toBe("pending");
    expect(plan.tasks[1].kind).toBe("write");
    expect(plan.tasks[1].requiresVision).toBe(true);
    expect(plan.tasks[1].acceptanceCriteria).toEqual(["behavior verified"]);
    expect(plan.tasks[1].prompt).toContain(
      "Keep the existing permission gate.",
    );
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempJournal(): { journal: WorkerJournal; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-act-"));
  dirs.push(dir);
  return { journal: new WorkerJournal(dir), dir };
}

function decompositionPlan() {
  const subtask = (id: string, dependencies: string[]) => ({
    id,
    objective: `Objective ${id}`,
    acceptanceCriteria: [`evidence for ${id}`],
    dependencies,
    requiredReadCapabilities: ["read_file"],
    risk: "low",
    budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
  });
  return {
    schemaVersion: 1,
    objective: "Trace plan act",
    subtasks: [subtask("a", []), subtask("b", ["a"]), subtask("c", [])],
  };
}

function recordingRunner(journal?: WorkerJournal) {
  const calls: Array<{ id: string; prompt: string; executorConfig?: unknown; executorSessionId?: string }> = [];
  const runningPersisted: boolean[] = [];
  const runner: SubtaskRunner = async ({ subtask, prompt, attemptId, executorConfig, executorSessionId }) => {
    calls.push({ id: subtask.id, prompt, executorConfig, executorSessionId });
    if (journal) {
      runningPersisted.push(
        journal
          .readAll()
          .some(
            (event) =>
              event.type === "worker_state" &&
              event.workerId === subtask.id &&
              event.payload.status === "running",
          ),
      );
    }
    return {
      result: {
        taskId: subtask.id,
        attemptId,
        schemaVersion: 1,
        status: "completed",
        summary: `done-${subtask.id}`,
        findings: [
          {
            claim: `claim-${subtask.id}`,
            evidence: [
              {
                path: `${subtask.id}.ts`,
                line: 3,
                observation: `evidence-${subtask.id}`,
                verified: true,
              },
            ],
          },
        ],
        filesRead: [`${subtask.id}.ts`],
        blockers: [],
      },
      usage: { contextTokens: 100, toolCalls: 1, tokens: 50, wallMs: 10 },
    };
  };
  return { runner, calls, runningPersisted };
}

describe("production PlanAct caller", () => {
  it("executes through the production runner with dependency-scoped context and persisted transitions", async () => {
    const { journal } = tempJournal();
    const caller = createPlanActCaller(new PlanExecutionService({ journal }));
    const { runner, calls, runningPersisted } = recordingRunner(journal);
    const submission = executePlanAct(
      {
        planInput: decompositionPlan(),
        runSubtask: runner,
        idempotencyKey: "session:plan:run-1:v1:hash",
        runId: "run-1",
        planVersion: 1,
      },
      caller,
    );
    expect(submission.duplicate).toBe(false);
    const result = await submission.promise;
    expect(result.records.map((record) => record.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
    const dependentPrompt = calls.find((call) => call.id === "b")!.prompt;
    expect(dependentPrompt).toContain("evidence-a");
    expect(dependentPrompt).not.toContain("evidence-c");
    expect(runningPersisted).toEqual([true, true, true]);
    const events = journal.readAll();
    expect(events.some((event) => event.type === "dispatch_claim")).toBe(true);
    expect(events.some((event) => event.type === "plan_version")).toBe(true);
    expect(
      events.some((event) => event.payload.planExecutionSettled === true),
    ).toBe(true);
    const transitions = events
      .filter(
        (event) =>
          event.type === "worker_state" &&
          event.payload.planExecution === true &&
          event.workerId === "a",
      )
      .map((event) => event.payload.status);
    expect(transitions).toContain("running");
    expect(transitions[transitions.length - 1]).toBe("completed");
  });

  it("concurrent duplicate submissions execute each task once", async () => {
    const { journal } = tempJournal();
    const caller = createPlanActCaller(new PlanExecutionService({ journal }));
    const { runner, calls } = recordingRunner();
    const input = {
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "session:plan:run-2:v1:hash",
      runId: "run-2",
      planVersion: 1,
    };
    const first = caller.submit(input);
    const second = caller.submit(input);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    const [firstResult, secondResult] = await Promise.all([
      first.promise,
      second.promise,
    ]);
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
    expect(secondResult.records.map((record) => record.status)).toEqual(
      firstResult.records.map((record) => record.status),
    );
  });

  it("restart returns the persisted run without redispatching completed tasks", async () => {
    const { journal, dir } = tempJournal();
    const first = recordingRunner();
    const input = {
      planInput: decompositionPlan(),
      idempotencyKey: "session:plan:run-3:v1:hash",
      runId: "run-3",
      planVersion: 1,
    };
    await createPlanActCaller(new PlanExecutionService({ journal })).submit({
      ...input,
      runSubtask: first.runner,
    }).promise;
    expect(first.calls).toHaveLength(3);
    const restarted = recordingRunner();
    const submission = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    ).submit({ ...input, runSubtask: restarted.runner });
    expect(submission.duplicate).toBe(true);
    const result = await submission.promise;
    expect(restarted.calls).toEqual([]);
    expect(result.workersStarted).toBe(0);
    expect(result.records.map((record) => record.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(result.records[0].result?.findings[0].evidence[0].observation).toBe(
      "evidence-a",
    );
    expect(result.synthesis?.status).toBe("completed");
  });

  it("interrupted existing run is blocked honestly and never redispatched", async () => {
    const { journal } = tempJournal();
    journal.append({
      runId: "run-4",
      attempt: 1,
      type: "dispatch_claim",
      payload: {
        idempotencyKey: "session:plan:run-4:v1:hash",
        planExecution: true,
        planVersion: 1,
        runRef: "run-4",
      },
    });
    const record = (id: string, status: string) => ({
      id,
      objective: `Objective ${id}`,
      status,
      attempt: 1,
      usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 },
      repairTurns: 0,
    });
    journal.append({
      runId: "run-4",
      workerId: "a",
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        status: "completed",
        record: record("a", "completed"),
      },
    });
    journal.append({
      runId: "run-4",
      workerId: "b",
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        status: "running",
        record: record("b", "running"),
      },
    });
    const { runner, calls } = recordingRunner();
    const submission = createPlanActCaller(
      new PlanExecutionService({ journal }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "session:plan:run-4:v1:hash",
      runId: "run-4",
      planVersion: 1,
    });
    expect(submission.duplicate).toBe(true);
    const result = await submission.promise;
    expect(calls).toEqual([]);
    expect(result.records.map((entry) => entry.status)).toEqual([
      "completed",
      "blocked",
      "blocked",
    ]);
  });

  it("invalid plan does not claim the idempotency key", async () => {
    const { journal } = tempJournal();
    const caller = createPlanActCaller(new PlanExecutionService({ journal }));
    const { runner, calls } = recordingRunner();
    const invalid = await caller.submit({
      planInput: { schemaVersion: 1, objective: "x", subtasks: [] },
      runSubtask: runner,
      idempotencyKey: "session:plan:run-5:v1:hash",
      runId: "run-5",
    }).promise;
    expect(invalid.workersStarted).toBe(0);
    expect(
      journal.readAll().some((event) => event.type === "dispatch_claim"),
    ).toBe(false);
    const corrected = caller.submit({
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "session:plan:run-5:v1:hash",
      runId: "run-5",
    });
    expect(corrected.duplicate).toBe(false);
    await corrected.promise;
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
  });
});

describe("crash recovery without duplicate side effects", () => {
  const claim = (
    journal: WorkerJournal,
    runId: string,
    key: string,
    claimedAt?: number,
  ) =>
    journal.append({
      runId,
      attempt: 1,
      type: "dispatch_claim",
      payload: {
        idempotencyKey: key,
        planExecution: true,
        planVersion: 1,
        runRef: runId,
        ...(claimedAt === undefined ? {} : { claimedAt }),
      },
    });
  const state = (
    journal: WorkerJournal,
    runId: string,
    id: string,
    status: string,
  ) =>
    journal.append({
      runId,
      workerId: id,
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        status,
        record: {
          id,
          objective: `Objective ${id}`,
          status,
          attempt: 1,
          usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 },
          repairTurns: 0,
          ...(status === "completed"
            ? {
                result: {
                  taskId: id,
                  schemaVersion: 1,
                  status: "completed",
                  summary: `done-${id}`,
                  findings: [
                    {
                      claim: `claim-${id}`,
                      evidence: [
                        {
                          path: `${id}.ts`,
                          line: 3,
                          observation: `evidence-${id}`,
                          verified: true,
                        },
                      ],
                    },
                  ],
                  filesRead: [`${id}.ts`],
                  blockers: [],
                },
              }
            : {}),
        },
      },
    });

  it("stale claim-only crash recovers once, fresh claim stays fenced", async () => {
    const stale = tempJournal();
    claim(stale.journal, "run-stale", "plan:stale", Date.now() - 10 * 60_000);
    const recovered = recordingRunner();
    const retry = createPlanActCaller(
      new PlanExecutionService({ journal: stale.journal }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: recovered.runner,
      idempotencyKey: "plan:stale",
      runId: "run-stale-retry",
      planVersion: 1,
    });
    expect(retry.duplicate).toBe(false);
    const retryResult = await retry.promise;
    expect(recovered.calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
    expect(retryResult.records.map((entry) => entry.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    const again = recordingRunner();
    const duplicate = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(stale.dir) }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: again.runner,
      idempotencyKey: "plan:stale",
      runId: "run-stale-retry",
      planVersion: 1,
    });
    expect(duplicate.duplicate).toBe(true);
    await duplicate.promise;
    expect(again.calls).toEqual([]);

    const fresh = tempJournal();
    claim(fresh.journal, "run-fresh", "plan:fresh", Date.now());
    const fenced = recordingRunner();
    const blocked = createPlanActCaller(
      new PlanExecutionService({ journal: fresh.journal }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: fenced.runner,
      idempotencyKey: "plan:fresh",
      runId: "run-fresh",
      planVersion: 1,
    });
    expect(blocked.duplicate).toBe(true);
    const blockedResult = await blocked.promise;
    expect(fenced.calls).toEqual([]);
    expect(blockedResult.records.map((entry) => entry.status)).toEqual([
      "blocked",
      "blocked",
      "blocked",
    ]);
  });

  it("journal failure before dispatch leaves the claim retryable after restart", async () => {
    const { journal, dir } = tempJournal();
    const original = journal.recordPlanVersion.bind(journal);
    let failOnce = true;
    journal.recordPlanVersion = ((input: never) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("disk full");
      }
      return original(input);
    }) as typeof journal.recordPlanVersion;
    const first = recordingRunner();
    expect(() =>
      createPlanActCaller(new PlanExecutionService({ journal })).submit({
        planInput: decompositionPlan(),
        runSubtask: first.runner,
        idempotencyKey: "plan:journal",
        runId: "run-journal",
        planVersion: 1,
      }),
    ).toThrow(/journal unavailable before dispatch/);
    expect(first.calls).toEqual([]);
    const restarted = recordingRunner();
    const retry = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: restarted.runner,
      idempotencyKey: "plan:journal",
      runId: "run-journal-retry",
      planVersion: 1,
    });
    expect(retry.duplicate).toBe(false);
    await retry.promise;
    expect(restarted.calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
  });

  it("same idempotency key bound to a different plan fails closed in memory and after restart", async () => {
    const { journal, dir } = tempJournal();
    const service = new PlanExecutionService({ journal });
    const { runner, calls } = recordingRunner();
    await service.submit({
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "plan:identity",
      runId: "run-identity",
      planVersion: 1,
    }).promise;
    const changed = { ...decompositionPlan(), objective: "Different work" };
    expect(() =>
      service.submit({
        planInput: changed,
        runSubtask: runner,
        idempotencyKey: "plan:identity",
        runId: "run-identity-2",
        planVersion: 1,
      }),
    ).toThrow(/different plan/);
    expect(() =>
      new PlanExecutionService({ journal: new WorkerJournal(dir) }).submit({
        planInput: changed,
        runSubtask: runner,
        idempotencyKey: "plan:identity",
        runId: "run-identity-2",
        planVersion: 1,
      }),
    ).toThrow(/different plan/);
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
  });

  it("crash during verification blocks unknown work, crash after verification returns existing records", async () => {
    const during = tempJournal();
    claim(during.journal, "run-verify", "plan:verify");
    state(during.journal, "run-verify", "a", "completed");
    state(during.journal, "run-verify", "b", "verifying");
    state(during.journal, "run-verify", "c", "running");
    const duringRunner = recordingRunner();
    const duringResult = await createPlanActCaller(
      new PlanExecutionService({ journal: during.journal }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: duringRunner.runner,
      idempotencyKey: "plan:verify",
      runId: "run-verify",
      planVersion: 1,
    }).promise;
    expect(duringRunner.calls).toEqual([]);
    expect(duringResult.records.map((entry) => entry.status)).toEqual([
      "completed",
      "blocked",
      "blocked",
    ]);

    const after = tempJournal();
    claim(after.journal, "run-verified", "plan:verified");
    for (const id of ["a", "b", "c"])
      state(after.journal, "run-verified", id, "completed");
    const afterRunner = recordingRunner();
    const afterSubmission = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(after.dir) }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: afterRunner.runner,
      idempotencyKey: "plan:verified",
      runId: "run-verified",
      planVersion: 1,
    });
    expect(afterSubmission.duplicate).toBe(true);
    const afterResult = await afterSubmission.promise;
    expect(afterRunner.calls).toEqual([]);
    expect(afterResult.records.map((entry) => entry.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(afterResult.synthesis?.status).toBe("completed");
  });

  it("settled payload alone restores the existing execution after restart", async () => {
    const { journal, dir } = tempJournal();
    claim(journal, "run-settled", "plan:settled");
    journal.append({
      runId: "run-settled",
      attempt: 1,
      type: "worker_state",
      payload: {
        planExecution: true,
        planExecutionSettled: true,
        status: "settled",
        workers: ["a", "b", "c"].map((id) => ({
          workerId: id,
          status: "completed",
          attempt: 1,
          objective: `Objective ${id}`,
          result: {
            taskId: id,
            schemaVersion: 1,
            status: "completed",
            summary: `done-${id}`,
            findings: [],
            filesRead: [`${id}.ts`],
            blockers: [],
          },
          usage: { contextTokens: 1, toolCalls: 1, tokens: 2, wallMs: 3 },
          repairTurns: 0,
        })),
      },
    });
    const { runner, calls } = recordingRunner();
    const submission = createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "plan:settled",
      runId: "run-settled",
      planVersion: 1,
    });
    expect(submission.duplicate).toBe(true);
    const result = await submission.promise;
    expect(calls).toEqual([]);
    expect(result.records.map((entry) => entry.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(result.records[0].result?.summary).toBe("done-a");
  });
});

describe("planner executor packet consumer", () => {
  const identity = (role: "planner" | "executor", modelId: string) => ({
    role,
    sessionId: `${role}-session`,
    modelId,
    origin: "local" as const,
    contextLength: 65536,
    toolUse: true,
    imageInput: true,
    healthy: true,
    pricing:
      role === "planner"
        ? { inputPerMillion: 1, outputPerMillion: 2 }
        : undefined,
  });
  const isolation = () => ({
    delegation: (() => {
      bindSessionToolAuthorization("parent-session", {
        permissionMode: "autonomous",
        autonomousOptedIn: true,
        effectiveTools: ["delegate_research"],
        toolPolicies: { delegate_research: "allowedWithoutPermission" },
      });
      return issueDelegationGrant({ sessionId: "parent-session", capabilities: ["delegate"] });
    })(),
    workspacePolicy: { authorize: (target: string) => target },
  });
  const routing = (executorModel = "executor-model") => ({
    planner: identity("planner", "planner-model"),
    executor: identity("executor", executorModel),
    architectureDecisions: ["reuse existing routing"],
    plannerUsage: { inputTokens: 1000000, outputTokens: 0 },
    plannerConfig: { selectedModelByRole: { chat: "planner-config-model" } },
    executorConfig: { selectedModelByRole: { chat: "executor-config-model" } },
  });

  it("executor receives packet only, records carry identity, accounting stays separate", async () => {
    const { journal } = tempJournal();
    const { runner, calls } = recordingRunner();
    const submission = createPlanActCaller(
      new PlanExecutionService({ journal }),
    ).submit({
      planInput: decompositionPlan(),
      runSubtask: runner,
      idempotencyKey: "session:plan:run-roles:v1:hash",
      runId: "run-roles",
      planVersion: 1,
      plannerExecutor: routing(),
      isolation: isolation(),
    });
    const result = await submission.promise;
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c"]);
    for (const call of calls) {
      expect(call.executorConfig).toEqual({ selectedModelByRole: { chat: "executor-config-model" } });
      expect(call.executorSessionId).toBe("executor-session");
    }
    for (const call of calls) {
      expect(call.prompt).toContain("Executor packet (approved scope");
      expect(call.prompt).toContain('"approvedObjective":"Trace plan act"');
      expect(call.prompt).not.toContain('planner-session","modelId');
    }
    const dependent = calls.find((call) => call.id === "b")!.prompt;
    expect(dependent).toContain('"taskId":"a"');
    expect(dependent).toContain("evidence-a");
    expect(dependent).not.toContain("evidence-c");
    expect(result.records[0]).toMatchObject({
      plannerModelId: "planner-model",
      executorModelId: "executor-model",
      plannerSessionId: "planner-session",
      executorSessionId: "executor-session",
    });
    expect(result.records[0].packetScopeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.plannerExecutor?.accounting.planner.usage.costUsd).toBe(1);
    expect(result.plannerExecutor?.accounting.executor.usage.inputTokens).toBe(
      300,
    );
    expect(
      result.plannerExecutor?.accounting.executor.usage.costUsd,
    ).toBeUndefined();
    expect(submission.packets?.map((packet) => packet.task.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(submission.packets?.[0].ledger.runId).toBe("run-roles");
  });

  it("changing executor model does not change packet scope in plan execution", async () => {
    const run = async (executorModel: string, runId: string) => {
      const { journal } = tempJournal();
      const { runner } = recordingRunner();
      const result = await createPlanActCaller(
        new PlanExecutionService({ journal }),
      ).submit({
        planInput: decompositionPlan(),
        runSubtask: runner,
        idempotencyKey: `session:plan:${runId}:v1:hash`,
        runId,
        planVersion: 1,
        plannerExecutor: routing(executorModel),
        isolation: isolation(),
      }).promise;
      return result.plannerExecutor!.packets;
    };
    const first = await run("executor-one", "run-scope-1");
    const second = await run("executor-two", "run-scope-2");
    expect(second.map((packet) => packet.scopeHash)).toEqual(
      first.map((packet) => packet.scopeHash),
    );
    expect(second.map((packet) => packet.task)).toEqual(
      first.map((packet) => packet.task),
    );
    expect(second[0].modelContext.executorModelId).toBe("executor-two");
  });

  it("planner caller identity is verified before dispatch", () => {
    const { journal } = tempJournal();
    const { runner, calls } = recordingRunner();
    const bad = routing();
    bad.planner = { ...bad.planner, healthy: undefined as never };
    expect(() =>
      createPlanActCaller(new PlanExecutionService({ journal })).submit({
        planInput: decompositionPlan(),
        runSubtask: runner,
        idempotencyKey: "session:plan:run-bad-planner:v1:hash",
        runId: "run-bad-planner",
        plannerExecutor: bad,
      }),
    ).toThrow(/planner/i);
    expect(calls).toEqual([]);
  });

  it("capability failure blocks dispatch before any worker starts", () => {
    const { journal } = tempJournal();
    const { runner, calls } = recordingRunner();
    const bad = routing();
    bad.executor = { ...bad.executor, contextLength: 8192 };
    expect(() =>
      createPlanActCaller(new PlanExecutionService({ journal })).submit({
        planInput: decompositionPlan(),
        runSubtask: runner,
        idempotencyKey: "session:plan:run-bad-executor:v1:hash",
        runId: "run-bad-executor",
        plannerExecutor: bad,
      }),
    ).toThrow(/below required 32768/);
    expect(calls).toEqual([]);
    expect(
      journal.readAll().some((event) => event.type === "dispatch_claim"),
    ).toBe(false);
  });
});
