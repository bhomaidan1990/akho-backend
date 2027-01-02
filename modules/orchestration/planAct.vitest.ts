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

describe("plan act critical correctness", () => {
  it("concurrent duplicate submit executes each task once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    let calls = 0;
    const slow: AgentExecutor = {
      execute: vi.fn(async (task, context) => {
        calls += 1;
        await new Promise((resolveWait) => setTimeout(resolveWait, 30));
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "completed" as const,
          evidence: [`${task.id}.ts:1`],
          blockers: [],
        };
      }),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => "completed" as const),
    };
    const [first, second] = await Promise.all([
      executePlanAct({
        markdown,
        runId: "run-concurrent",
        planVersion: 1,
        stateDir: dir,
        executor: slow,
      }),
      executePlanAct({
        markdown,
        runId: "run-concurrent",
        planVersion: 1,
        stateDir: dir,
        executor: slow,
      }),
    ]);
    expect(calls).toBe(2);
    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(second.duplicate).toBe(true);
  });

  it("rejects runId path traversal and plan hash mismatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    await expect(
      executePlanAct({
        markdown,
        runId: "../escape",
        planVersion: 1,
        stateDir: dir,
        executor: executor(),
      }),
    ).rejects.toThrow("Invalid runId");
    await executePlanAct({
      markdown,
      runId: "run-hash",
      planVersion: 1,
      stateDir: dir,
      executor: executor(),
    });
    await expect(
      executePlanAct({
        markdown: "# Other\n\n- [ ] a: Changed\n",
        runId: "run-hash",
        planVersion: 1,
        stateDir: dir,
        executor: executor(),
      }),
    ).rejects.toThrow("Plan hash mismatch");
  });

  it("rejects cyclic and missing dependency plans before dispatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const exec = executor();
    await expect(
      executePlanAct({
        markdown: "# P\n\n- [ ] a: A (depends: b)\n- [ ] b: B (depends: a)\n",
        runId: "run-cycle",
        planVersion: 1,
        stateDir: dir,
        executor: exec,
      }),
    ).rejects.toThrow("cycle");
    await expect(
      executePlanAct({
        markdown: "# P\n\n- [ ] a: A (depends: missing)\n",
        runId: "run-missing",
        planVersion: 1,
        stateDir: dir,
        executor: exec,
      }),
    ).rejects.toThrow("missing dependency");
    expect(exec.execute).not.toHaveBeenCalled();
  });

  it("crash recovery blocks started-but-unpersisted task without re-executing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const { createHash } = await import("node:crypto");
    const { writeFileSync } = await import("node:fs");
    const planHash = createHash("sha256").update(markdown).digest("hex");
    writeFileSync(
      join(dir, "run-crash.json"),
      JSON.stringify({
        runId: "run-crash",
        planVersion: 1,
        planHash,
        tasks: {
          a: {
            status: "running",
            attemptId: "run-crash:a:1",
            updatedAt: new Date().toISOString(),
          },
          b: {
            status: "pending",
            attemptId: "run-crash:b:1",
            updatedAt: new Date().toISOString(),
          },
        },
        results: {},
      }),
    );
    const exec = executor();
    const result = await executePlanAct({
      markdown,
      runId: "run-crash",
      planVersion: 1,
      stateDir: dir,
      executor: exec,
    });
    expect(exec.execute).not.toHaveBeenCalled();
    expect(result.status).toBe("blocked");
    expect(result.results[0].blockers.join()).toContain("not re-executed");
    expect(result.results[1].status).toBe("blocked");
  });

  it("persists running state before dispatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const { readFileSync } = await import("node:fs");
    let observed = "";
    const exec: AgentExecutor = {
      execute: vi.fn(async (task, context) => {
        const state = JSON.parse(
          readFileSync(join(dir, "run-durable.json"), "utf8"),
        );
        observed = state.tasks[task.id].status;
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "completed" as const,
          evidence: [`${task.id}.ts:1`],
          blockers: [],
        };
      }),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => "completed" as const),
    };
    await executePlanAct({
      markdown: "# P\n\n- [ ] a: Only\n",
      runId: "run-durable",
      planVersion: 1,
      stateDir: dir,
      executor: exec,
    });
    expect(observed).toBe("running");
  });

  it("rejected plan hash leaves canonical PLAN.md untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const { readFileSync } = await import("node:fs");
    await executePlanAct({
      markdown,
      runId: "run-plan-file",
      planVersion: 1,
      stateDir: dir,
      executor: executor(),
    });
    const before = readFileSync(join(dir, "PLAN.md"), "utf8");
    await expect(
      executePlanAct({
        markdown: "# Other\n\n- [ ] a: Changed\n",
        runId: "run-plan-file",
        planVersion: 1,
        stateDir: dir,
        executor: executor(),
      }),
    ).rejects.toThrow("Plan hash mismatch");
    expect(readFileSync(join(dir, "PLAN.md"), "utf8")).toBe(before);
    expect(before).toBe(markdown);
  });

  it("stale lock takeover is fenced: concurrent recoverers execute once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    const { utimesSync, writeFileSync } = await import("node:fs");
    const lockPath = join(dir, "run-stale.lock");
    writeFileSync(lockPath, "999999:dead-owner\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    let calls = 0;
    const slow: AgentExecutor = {
      execute: vi.fn(async (task, context) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "completed" as const,
          evidence: [`${task.id}.ts:1`],
          blockers: [],
        };
      }),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => "completed" as const),
    };
    const input = {
      markdown,
      runId: "run-stale",
      planVersion: 1,
      stateDir: dir,
      executor: slow,
      staleLockMs: 1_000,
    };
    const [first, second] = await Promise.all([
      executePlanAct(input),
      executePlanAct(input),
    ]);
    expect(calls).toBe(2);
    expect([first.duplicate, second.duplicate].sort()).toEqual([false, true]);
  });

  it("lock heartbeat prevents stale takeover during long execution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-act-"));
    let calls = 0;
    const slow: AgentExecutor = {
      execute: vi.fn(async (task, context) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          taskId: task.id,
          attemptId: context.attemptId,
          status: "completed" as const,
          evidence: [`${task.id}.ts:1`],
          blockers: [],
        };
      }),
      cancel: vi.fn(async () => undefined),
      getStatus: vi.fn(async () => "completed" as const),
    };
    const input = {
      markdown,
      runId: "run-heartbeat",
      planVersion: 1,
      stateDir: dir,
      executor: slow,
      staleLockMs: 90,
    };
    await Promise.all([executePlanAct(input), executePlanAct(input)]);
    expect(calls).toBe(2);
  });
});
