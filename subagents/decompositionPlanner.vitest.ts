import { describe, expect, it, vi } from "vitest";

import { planDecomposition } from "./decompositionPlanner";

const task = (id: string, dependencies: string[] = []) => ({
  id,
  objective: `Investigate ${id}`,
  acceptanceCriteria: [`${id} answered`],
  dependencies,
  requiredReadCapabilities: ["read_file"],
  risk: "low",
  budget: { contextTokens: 5000, toolCalls: 5, timeSeconds: 60 },
});

const validPlan = {
  schemaVersion: 1,
  objective: "Understand the system",
  subtasks: [task("b", ["a"]), task("a")],
};

describe("planDecomposition", () => {
  it("flag off bypasses without calling the planner", async () => {
    const planner = vi.fn(async () => validPlan);
    const result = await planDecomposition({
      enabled: false,
      planner,
    });
    expect(result.mode).toBe("single-agent");
    expect(planner).not.toHaveBeenCalled();
    expect(result.workersStarted).toBe(0);
  });

  it("selected model single decision starts zero workers", async () => {
    const planner = vi.fn(async () => ({
      mode: "single",
      reason: "one coherent task",
    }));
    const result = await planDecomposition({ enabled: true, planner });
    expect(result.mode).toBe("single-agent");
    expect(result.decision).toBe("single");
    expect(planner).toHaveBeenCalledTimes(1);
    expect(result.workersStarted).toBe(0);
    expect(result.notice).toContain("one coherent task");
  });

  it("rejects a single decision carrying subtasks or extra fields", async () => {
    const planner = vi.fn(async () => ({
      mode: "single",
      reason: "x",
      subtasks: validPlan.subtasks,
    }));
    const result = await planDecomposition({ enabled: true, planner });
    expect(result.mode).toBe("single-agent");
    expect(result.decision).toBe("fallback");
    expect(planner).toHaveBeenCalledTimes(2);
  });

  it("accepts an explicit decomposed decision and strips the mode", async () => {
    const result = await planDecomposition({
      enabled: true,
      planner: async () => ({ mode: "decomposed", ...validPlan }),
    });
    expect(result.mode).toBe("decomposed");
    expect(result.decision).toBe("decomposed");
    expect(result.plan).not.toHaveProperty("mode");
  });

  it("valid plan decomposes in dependency order, zero workers started", async () => {
    const notices: string[] = [];
    const result = await planDecomposition({
      enabled: true,
      planner: async () => JSON.stringify(validPlan),
      onNotice: (notice) => notices.push(notice),
    });
    expect(result.mode).toBe("decomposed");
    expect(result.order).toEqual(["a", "b"]);
    expect(result.workersStarted).toBe(0);
    expect(notices).toHaveLength(1);
  });

  it("one bounded repair can fix malformed output", async () => {
    const planner = vi
      .fn()
      .mockResolvedValueOnce("{not json")
      .mockResolvedValueOnce(validPlan);
    const result = await planDecomposition({
      enabled: true,
      planner,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.repairAttempted).toBe(true);
    expect(planner).toHaveBeenCalledTimes(2);
    expect(planner.mock.calls[1][0].errors.length).toBeGreaterThan(0);
  });

  it("one-subtask planner output stays invalid for retry and fallback, no generic split", async () => {
    const planner = vi.fn(async () => ({
      schemaVersion: 1,
      objective: "Review",
      subtasks: [task("frontend")],
    }));
    const result = await planDecomposition({ enabled: true, planner });
    expect(result.mode).toBe("single-agent");
    expect(result.decision).toBe("fallback");
    expect(planner).toHaveBeenCalledTimes(2);
  });

  it("deterministically repairs a read-only dependency cycle instead of falling back", async () => {
    const planner = vi.fn(async () => ({
      schemaVersion: 1,
      objective: "x",
      subtasks: [task("a", ["b"]), task("b", ["a"])],
    }));
    const result = await planDecomposition({
      enabled: true,
      planner,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.order).toEqual(["b", "a"]);
    expect(result.workersStarted).toBe(0);
    expect(planner).toHaveBeenCalledTimes(1);
  });

  it("invalid after repair falls back visibly, zero workers", async () => {
    const notices: string[] = [];
    const planner = vi.fn(async () => ({
      schemaVersion: 1,
      objective: "x",
      subtasks: [
        { ...task("a", ["b"]), requiredReadCapabilities: ["edit_file"] },
        task("b", ["a"]),
      ],
    }));
    const result = await planDecomposition({
      enabled: true,
      planner,
      onNotice: (notice) => notices.push(notice),
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
    expect(planner).toHaveBeenCalledTimes(2);
    expect(result.notice).toContain("falling back");
    expect(result.notice).toContain("No workers started");
    expect(notices).toEqual([result.notice]);
  });

  it("planner failure and unavailability fall back, never throw", async () => {
    const throwing = await planDecomposition({
      enabled: true,
      planner: async () => {
        throw new Error("model down");
      },
    });
    expect(throwing.mode).toBe("single-agent");
    expect(throwing.notice).toContain("unavailable");

    const empty = await planDecomposition({
      enabled: true,
      planner: async () => null,
    });
    expect(empty.mode).toBe("single-agent");
    expect(empty.workersStarted).toBe(0);
  });

  it("deterministically repairs tiny budgets and inactive read tools", async () => {
    const result = await planDecomposition({
      enabled: true,
      activeToolNames: ["ls", "grep_search", "read_file"],
      planner: async () => ({
        mode: "decomposed",
        schemaVersion: 1,
        objective: "Review",
        subtasks: ["frontend", "backend", "docs"].map((id) => ({
          id,
          objective: `Review ${id}`,
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["file_glob_search", "file_glob_search"],
          risk: "low",
          budget: { contextTokens: 1106, toolCalls: 1, timeSeconds: 10 },
        })),
      }),
    });
    expect(result.mode).toBe("decomposed");
    expect(
      result.plan?.subtasks.every(
        (task) =>
          task.budget.contextTokens >= 32768 &&
          task.budget.toolCalls >= 6 &&
          !task.requiredReadCapabilities.includes("file_glob_search" as never),
      ),
    ).toBe(true);
  });

  it("capability escalation in planner output is rejected", async () => {
    const escalated = {
      ...validPlan,
      subtasks: [
        { ...task("a"), requiredReadCapabilities: ["edit_file"] },
        task("b"),
      ],
    };
    const result = await planDecomposition({
      enabled: true,
      planner: async () => escalated,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
  });
});
