import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerJournal } from "../../subagents/journal";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import {
  LANGGRAPH_SPIKE_PINS,
  LANGGRAPH_SPIKE_VERDICT,
} from "./langgraphSpike";
import {
  LANGGRAPH_SPIKE_DEFAULT_ENABLED,
  MemoryPhaseClaimStore,
  SqlitePhaseClaimStore,
  type PhaseName,
  type PhaseWorkflowDeps,
  type PhaseWorkflowInput,
  type PhaseWorkflowResult,
} from "./phaseWorkflow";
import { runPhaseWorkflow } from "./phaseWorkflowEntrypoint";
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

type Mode = "native" | "langgraph";

function run(
  mode: Mode,
  h: Harness,
  input: PhaseWorkflowInput,
  resumeDecision?: { approved: boolean; decisionId: string },
): Promise<PhaseWorkflowResult> {
  return runPhaseWorkflow(input, h.deps, {
    langGraphSpike: mode === "langgraph",
    checkpointPath: h.checkpointPath,
    resumeDecision,
  });
}

describe.each(["native", "langgraph"] as Mode[])(
  "phase workflow transitions (%s)",
  (mode) => {
    it("runs inventory, synthesize, validate, approval, execute, review in order and passes", async () => {
      const h = harness();
      const result = await run(mode, h, { runId: `pass-${mode}` });
      expect(result.status).toBe("passed");
      expect(result.phases).toEqual([
        "inventory",
        "synthesizePlan",
        "validateGraph",
        "humanApproval",
        "executePlan",
        "finalReview",
      ]);
      expect(result.inventoryRef).toBe(`inventory:pass-${mode}`);
      expect(result.executionRef).toBe(`plan-execution:pass-${mode}:v1:a1`);
      expect(h.counts.executeRunner).toBe(2);
    });

    it("replans with a new plan version and attempt identity when review fails, then passes", async () => {
      const h = harness({ reviewPasses: [false, true] });
      const result = await run(mode, h, {
        runId: `replan-${mode}`,
        maxReplans: 1,
      });
      expect(result.status).toBe("passed");
      expect(result.planVersion).toBe(2);
      expect(result.attempt).toBe(2);
      expect(result.attemptId).toBe(`replan-${mode}:v2:a2`);
      expect(h.counts.inventory).toBe(1);
      expect(h.counts.synthesizePlan).toBe(2);
      expect(h.counts.executeRunner).toBe(4);
    });

    it("stops at replan-exhausted and invalid-graph without executing past the bound", async () => {
      const exhausted = harness({ reviewPasses: [false, false] });
      const exhaustedResult = await run(mode, exhausted, {
        runId: `exhausted-${mode}`,
        maxReplans: 1,
      });
      expect(exhaustedResult.status).toBe("replan-exhausted");
      expect(exhaustedResult.attempt).toBe(2);

      const invalid = harness({ invalidFirst: true });
      const invalidResult = await run(mode, invalid, {
        runId: `invalid-${mode}`,
        maxReplans: 0,
      });
      expect(invalidResult.status).toBe("invalid-graph");
      expect(invalidResult.errors).toContain("plan has no subtasks");
      expect(invalid.counts.executeRunner).toBe(0);
    });

    it("waits for human approval, then resumes exactly once on duplicate resume", async () => {
      const h = harness();
      const input = { runId: `approval-${mode}`, requireApproval: true };
      const waiting = await run(mode, h, input);
      expect(waiting.status).toBe("awaiting-approval");
      expect(h.counts.executeRunner).toBe(0);
      const decision = { approved: true, decisionId: "decision-1" };
      const resumed = await run(mode, h, input, decision);
      expect(resumed.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      const duplicate = await run(mode, h, input, {
        approved: false,
        decisionId: "decision-2-flip-attempt",
      });
      expect(duplicate.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });

    it("rejects without executing when approval is denied", async () => {
      const h = harness();
      const result = await run(
        mode,
        h,
        { runId: `rejected-${mode}`, requireApproval: true },
        { approved: false, decisionId: "decision-no" },
      );
      expect(result.status).toBe("rejected");
      expect(h.counts.executeRunner).toBe(0);
    });

    it("recovers after a crash in final review without re-executing workers", async () => {
      const h = harness({ failReviewOnce: true });
      const input = { runId: `crash-${mode}` };
      await expect(run(mode, h, input)).rejects.toThrow(/simulated crash/);
      expect(h.counts.executeRunner).toBe(2);
      const recovered = await run(mode, h, input);
      expect(recovered.status).toBe("passed");
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });

    it("deduplicates concurrent duplicate submissions", async () => {
      const h = harness();
      const input = { runId: `concurrent-${mode}` };
      const [first, second] = await Promise.all([
        run(mode, h, input),
        run(mode, h, input),
      ]);
      expect(first.status).toBe("passed");
      expect(second.status).toBe("passed");
      expect(second.duplicate).toBe(true);
      expect(h.counts.executeRunner).toBe(2);
      expect(h.counts.synthesizePlan).toBe(1);
    });
  },
);

describe("langgraph spike specifics", () => {
  it("is opt-in, default off, pinned, and verdict DROP", () => {
    expect(LANGGRAPH_SPIKE_DEFAULT_ENABLED).toBe(false);
    expect(LANGGRAPH_SPIKE_VERDICT).toBe("DROP");
    expect(LANGGRAPH_SPIKE_PINS.langgraph).toBe("1.8.2");
    expect(LANGGRAPH_SPIKE_PINS.checkpointSqlite).toBe("1.1.1");
    expect(LANGGRAPH_SPIKE_PINS.license).toBe("MIT");
  });

  it("requires an explicit checkpoint path when opted in", async () => {
    const h = harness();
    await expect(
      runPhaseWorkflow({ runId: "no-checkpoint" }, h.deps, {
        langGraphSpike: true,
      }),
    ).rejects.toThrow(/checkpointPath/);
  });

  it("restarts the approval node on interrupt resume but records one decision and executes once", async () => {
    const h = harness();
    const input = { runId: "interrupt-restart", requireApproval: true };
    await run("langgraph", h, input);
    const entriesBeforeResume = h.phaseEntries.filter(
      (phase) => phase === "humanApproval",
    ).length;
    const result = await run("langgraph", h, input, {
      approved: true,
      decisionId: "decision-restart",
    });
    const entriesAfterResume = h.phaseEntries.filter(
      (phase) => phase === "humanApproval",
    ).length;
    expect(result.status).toBe("passed");
    expect(entriesBeforeResume).toBe(1);
    expect(entriesAfterResume).toBe(2);
    expect(h.counts.executeRunner).toBe(2);
  });

  it("recovers checkpoint and claims across a simulated process restart at approval", async () => {
    const first = harness({ persistentClaims: true });
    const input = { runId: "restart-approval", requireApproval: true };
    const waiting = await run("langgraph", first, input);
    expect(waiting.status).toBe("awaiting-approval");
    const second = harness({ persistentClaims: true });
    second.deps.claims = new SqlitePhaseClaimStore(first.claimsPath);
    const resumed = await runPhaseWorkflow(input, second.deps, {
      langGraphSpike: true,
      checkpointPath: first.checkpointPath,
      resumeDecision: { approved: true, decisionId: "decision-after-restart" },
    });
    expect(resumed.status).toBe("passed");
    expect(second.counts.inventory).toBe(0);
    expect(second.counts.synthesizePlan).toBe(0);
    expect(second.counts.executeRunner).toBe(2);
  });

  it("fails closed when a phase claim was left incomplete by a crash", async () => {
    const h = harness();
    h.deps.claims!.claim("phase:claimed-crash:v1:a1:synthesizePlan");
    await expect(
      run("langgraph", h, { runId: "claimed-crash" }),
    ).rejects.toThrow(/refusing to repeat/);
    expect(h.counts.synthesizePlan).toBe(0);
    expect(h.counts.executeRunner).toBe(0);
  });
});
