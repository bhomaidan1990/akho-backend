import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { executePlanAct, parsePlanMarkdown } from "./planAct";
import type { AgentExecutor } from "./types";

const markdown = `# Demo plan

- [ ] a: First task
- [ ] b: Second task (depends: a)
`;

function executor(): AgentExecutor {
  return {
    execute: vi.fn(async (task, context) => ({
      taskId: task.id,
      attemptId: context.attemptId,
      status: "completed" as const,
      evidence: [`${task.id}.ts:1`],
      blockers: [],
    })),
    cancel: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => "completed" as const),
  };
}

describe("plan then act", () => {
  it("parses checkbox tasks with dependencies", () => {
    const plan = parsePlanMarkdown(markdown);
    expect(plan.title).toBe("Demo plan");
    expect(plan.tasks.map((task) => task.id)).toEqual(["a", "b"]);
    expect(plan.tasks[1].dependencies).toEqual(["a"]);
  });

  it("executes in dependency order with fresh context per task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const exec = executor();
    const result = await executePlanAct({
      markdown,
      runId: "run-1",
      planVersion: 1,
      stateDir: dir,
      executor: exec,
    });
    expect(result.status).toBe("completed");
    expect(result.results.map((entry) => entry.taskId)).toEqual(["a", "b"]);
    expect(exec.execute).toHaveBeenCalledTimes(2);
  });

  it("duplicate submit returns same run without re-executing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const first = executor();
    await executePlanAct({
      markdown,
      runId: "run-2",
      planVersion: 1,
      stateDir: dir,
      executor: first,
    });
    const second = executor();
    const result = await executePlanAct({
      markdown,
      runId: "run-2",
      planVersion: 1,
      stateDir: dir,
      executor: second,
    });
    expect(result.duplicate).toBe(true);
    expect(result.status).toBe("completed");
    expect(second.execute).not.toHaveBeenCalled();
  });

  it("completed without evidence becomes blocked, never completed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const exec: AgentExecutor = {
      execute: vi.fn(async (task, context) => ({
        taskId: task.id,
        attemptId: context.attemptId,
        status: "completed" as const,
        evidence: [],
        blockers: [],
      })),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => "blocked" as const),
    };
    const result = await executePlanAct({
      markdown: "# P\n\n- [ ] a: Only task\n",
      runId: "run-3",
      planVersion: 1,
      stateDir: dir,
      executor: exec,
    });
    expect(result.status).toBe("blocked");
    expect(result.results[0].blockers).toContain("completed without evidence");
  });
});
