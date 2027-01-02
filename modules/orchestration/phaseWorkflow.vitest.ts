import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerJournal } from "../../subagents/journal";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import {
  PHASE_WORKFLOW_ENGINE,
  MemoryPhaseClaimStore,
  SqlitePhaseClaimStore,
  type PhaseName,
  type PhaseWorkflowDeps,
  type PhaseWorkflowInput,
  type PhaseWorkflowResult,
} from "./phaseWorkflow";
import { PHASE_WORKFLOW_PRODUCTION_ADOPTION, runPhaseWorkflow, runProductionPhaseWorkflow } from "./phaseWorkflowEntrypoint";
import { PlanExecutionService } from "./planAct";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phase-workflow-"));
  dirs.push(dir);
  return dir;
}

function decompositionPlan(objective: string) {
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
    objective,
    subtasks: [subtask("a", []), subtask("b", ["a"])],
  };
}

interface Harness {
  deps: PhaseWorkflowDeps;
  counts: Record<string, number>;
  phaseEntries: PhaseName[];
  checkpointPath: string;
  claimsPath: string;
}

function harness(
  options: {
    reviewPasses?: boolean[];
    invalidFirst?: boolean;
    failReviewOnce?: boolean;
    persistentClaims?: boolean;
  } = {},
): Harness {
  const dir = tempDir();
  const counts: Record<string, number> = {
    inventory: 0,
    synthesizePlan: 0,
    validateGraph: 0,
    executeRunner: 0,
    finalReview: 0,
  };
  const phaseEntries: PhaseName[] = [];
  const reviewPasses = [...(options.reviewPasses ?? [true])];
  let reviewFailed = false;
  const runner: SubtaskRunner = async ({ subtask, attemptId }) => {
    counts.executeRunner += 1;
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
  const claimsPath = path.join(dir, "claims.sqlite");
  const deps: PhaseWorkflowDeps = {
    claims: options.persistentClaims
      ? new SqlitePhaseClaimStore(claimsPath)
      : new MemoryPhaseClaimStore(),
    onPhase: (phase) => phaseEntries.push(phase),
    inventory: async (ctx) => {
      counts.inventory += 1;
      return `inventory:${ctx.runId}`;
    },
    synthesizePlan: async (ctx) => {
      counts.synthesizePlan += 1;
      return `plan:${ctx.attemptId}`;
    },
    loadPlanInput: async (ctx) =>
      options.invalidFirst && ctx.planVersion === 1
        ? { schemaVersion: 1, objective: "bad", subtasks: [] }
        : decompositionPlan(`Plan v${ctx.planVersion}`),
    validateGraph: async (ctx, planInput) => {
      counts.validateGraph += 1;
      const subtasks = (planInput as { subtasks?: unknown[] }).subtasks ?? [];
      return subtasks.length > 0
        ? { valid: true, errors: [] }
        : { valid: false, errors: ["plan has no subtasks"] };
    },
    planAct: new PlanExecutionService({
      journal: new WorkerJournal(path.join(dir, "journal")),
    }),
    planActInput: () => ({ runSubtask: runner }),
    finalReview: async (ctx) => {
      counts.finalReview += 1;
      if (options.failReviewOnce && !reviewFailed) {
        reviewFailed = true;
        throw new Error("simulated crash before review verdict");
      }
      return {
        pass: reviewPasses.shift() ?? true,
        ref: `review:${ctx.attemptId}`,
      };
    },
  };
  return {
    deps,
    counts,
    phaseEntries,
    checkpointPath: path.join(dir, "checkpoint.sqlite"),
    claimsPath,
  };
}

function run(
  h: Harness,
  input: PhaseWorkflowInput,
  resumeDecision?: { approved: boolean; decisionId: string },
): Promise<PhaseWorkflowResult> {
  return runPhaseWorkflow(input, h.deps, { resumeDecision });
}

describe("phase workflow transitions (native)", () => {
    it("runs inventory, synthesize, validate, approval, execute, review in order and passes", async () => {
      const h = harness();
      const result = await run(h, { runId: `pass-native` });
      expect(result.status).toBe("passed");
      expect(result.phases).toEqual([
        "inventory",
        "synthesizePlan",
        "validateGraph",
        "humanApproval",
        "executePlan",
        "finalReview",
      ]);
      expect(result.inventoryRef).toBe(`inventory:pass-native`);
      expect(result.executionRef).toBe(`plan-execution:pass-native:v1:a1`);
      expect(h.counts.executeRunner).toBe(2);
    });

    it("replans with a new plan version and attempt identity when review fails, then passes", async () => {
      const h = harness({ reviewPasses: [false, true] });
      const result = await run(h, {
        runId: `replan-native`,
        maxReplans: 1,
      });
      expect(result.status).toBe("passed");
      expect(result.planVersion).toBe(2);
      expect(result.attempt).toBe(2);
      expect(result.attemptId).toBe(`replan-native:v2:a2`);
      expect(h.counts.inventory).toBe(1);
      expect(h.counts.synthesizePlan).toBe(2);
      expect(h.counts.executeRunner).toBe(4);
    });

    it("stops at replan-exhausted and invalid-graph without executing past the bound", async () => {
      const exhausted = harness({ reviewPasses: [false, false] });
      const exhaustedResult = await run(exhausted, {
        runId: `exhausted-native`,
        maxReplans: 1,
      });
      expect(exhaustedResult.status).toBe("replan-exhausted");
      expect(exhaustedResult.attempt).toBe(2);

      const invalid = harness({ invalidFirst: true });
      const invalidResult = await run(invalid, {
        runId: `invalid-native`,
        maxReplans: 0,
      });
      expect(invalidResult.status).toBe("invalid-graph");
      expect(invalidResult.errors).toContain("plan has no subtasks");
      expect(invalid.counts.executeRunner).toBe(0);
    });

    it("waits for human approval, then resumes exactly once on duplicate resume", async () => {
      const h = harness();
      const input = { runId: `approval-native`, requireApproval: true };
      const waiting = await run(h, input);
      expect(waiting.status).toBe("awaiting-approval");
      expect(h.counts.executeRunner).toBe(0);
      const decision = { approved: true, decisionId: "decision-1" };
      const resumed = await run(h, input, decision);
      expect(resumed.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      const duplicate = await run(h, input, {
        approved: false,
        decisionId: "decision-2-flip-attempt",
      });
      expect(duplicate.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });

    it("rejects without executing when approval is denied", async () => {
      const h = harness();
      const result = await run(h,
        { runId: `rejected-native`, requireApproval: true },
        { approved: false, decisionId: "decision-no" },
      );
      expect(result.status).toBe("rejected");
      expect(h.counts.executeRunner).toBe(0);
    });

    it("recovers after a crash in final review without re-executing workers", async () => {
      const h = harness({ failReviewOnce: true });
      const input = { runId: `crash-native` };
      await expect(run(h, input)).rejects.toThrow(/simulated crash/);
      expect(h.counts.executeRunner).toBe(2);
      const recovered = await run(h, input);
      expect(recovered.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });

    it("deduplicates concurrent duplicate submissions", async () => {
      const h = harness();
      const input = { runId: `concurrent-native` };
      const [first, second] = await Promise.all([
        run(h, input),
        run(h, input),
      ]);
      expect(first.status).toBe("passed");
      expect(second.status).toBe("passed");
      expect(second.duplicate).toBe(true);
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });
});

describe("native-only phase workflow", () => {
  it("has no LangGraph dependency or spike entrypoint", () => {
    expect(PHASE_WORKFLOW_ENGINE).toBe("native");
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(deps).filter((name) => name.includes("langchain") || name.includes("langgraph"))).toEqual([]);
    expect(fs.existsSync(path.join(process.cwd(), "modules/orchestration/langgraphSpike.ts"))).toBe(false);
  });
});


describe("production adoption proof", () => {
  it("is native-only, LangGraph dropped, wired to delegateResearch plan dispatch", () => {
    expect(PHASE_WORKFLOW_PRODUCTION_ADOPTION.status).toBe("wired");
    expect(PHASE_WORKFLOW_PRODUCTION_ADOPTION.engine).toBe("native-only");
    expect(PHASE_WORKFLOW_PRODUCTION_ADOPTION.consumer).toContain("delegateResearch");
    expect(PHASE_WORKFLOW_PRODUCTION_ADOPTION.reason).toContain("DROP");
  });
  it("runs the production adapter end to end on PlanExecutionService exactly once", async () => {
    const h = harness();
    const phases: PhaseName[] = [];
    const { workflow, execution } = await runProductionPhaseWorkflow({
      runId: "production-native", planVersion: 3,
      plan: decompositionPlan("Production proof"), planHash: "hash-1",
      planAct: h.deps.planAct,
      planActInput: () => h.deps.planActInput(
        { runId: "production-native", planVersion: 3, attempt: 1, attemptId: "production-native:v3:a1" },
        decompositionPlan("Production proof")),
      onPhase: (phase) => phases.push(phase),
    });
    expect(workflow.status).toBe("passed");
    expect(workflow.planRef).toBe("plan:production-native:v3:hash-1");
    expect(phases).toEqual(["inventory", "synthesizePlan", "validateGraph", "humanApproval", "executePlan", "finalReview"]);
    expect(execution?.records.every((record) => record.status === "completed")).toBe(true);
    expect(h.counts.executeRunner).toBe(2);
  });
  it("durable claims prevent sequential duplicate production execution", async () => {
    const h = harness();
    const input = {
      runId: "production-duplicate", planVersion: 1,
      plan: decompositionPlan("Duplicate proof"), planHash: "hash-dup",
      claimsPath: h.claimsPath,
      planAct: h.deps.planAct,
      planActInput: () => h.deps.planActInput(
        { runId: "production-duplicate", planVersion: 1, attempt: 1, attemptId: "production-duplicate:v1:a1" },
        decompositionPlan("Duplicate proof")),
    };
    const first = await runProductionPhaseWorkflow(input);
    const second = await runProductionPhaseWorkflow(input);
    expect(first.workflow.status).toBe("passed");
    expect(second.workflow.status).toBe("passed");
    expect(h.counts.executeRunner).toBe(2);
  });
  it("invalid production plan fails graph validation with zero execution", async () => {
    const h = harness();
    const { workflow, execution } = await runProductionPhaseWorkflow({
      runId: "production-invalid", planVersion: 1,
      plan: { schemaVersion: 1, objective: "bad", subtasks: [] },
      planAct: h.deps.planAct,
      planActInput: () => h.deps.planActInput(
        { runId: "production-invalid", planVersion: 1, attempt: 1, attemptId: "production-invalid:v1:a1" }, {}),
    });
    expect(workflow.status).toBe("invalid-graph");
    expect(execution).toBeUndefined();
    expect(h.counts.executeRunner).toBe(0);
  });
});
