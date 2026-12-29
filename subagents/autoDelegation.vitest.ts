import { describe, expect, it, vi } from "vitest";

import { deriveComplexitySignals, maybeAutoDelegate } from "./autoDelegation";

const complexRequest = [
  "Investigate the auth flow in auth/session.ts and the billing flow in billing/invoice.ts and the search flow in search/index.ts.",
  "You must verify token refresh handling, you must ensure invoice totals stay correct, and you should confirm search ranking is preserved.",
  "Tests must pass and the public API must not change.",
].join("\n");

const task = (id: string) => ({
  id,
  objective: `Investigate ${id}`,
  acceptanceCriteria: [`${id} answered with evidence`],
  dependencies: [],
  requiredReadCapabilities: ["read_file", "grep_search"],
  risk: "low",
  budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
});

const validPlan = {
  schemaVersion: 1,
  objective: "Investigate three areas",
  subtasks: [task("auth"), task("billing"), task("search")],
};

const enabledFlags = {
  enableSubagentsPhaseA: true,
  enableDecompositionPlanning: true,
};

describe("deriveComplexitySignals", () => {
  it("scores a multi-area request with criteria as complex", () => {
    const signals = deriveComplexitySignals(complexRequest);
    expect(signals.independentAreas).toBeGreaterThanOrEqual(2);
    expect(signals.acceptanceCriteria).toBeGreaterThanOrEqual(2);
    expect(signals.taskType).toBe("complex");
  });

  it("scores a short request as simple", () => {
    const signals = deriveComplexitySignals("Fix the typo in README.md");
    expect(signals.taskType).toBe("simple");
    expect(signals.independentAreas).toBeLessThan(2);
  });
});

describe("maybeAutoDelegate", () => {
  it("does nothing when flags are off, planner and dispatch untouched", async () => {
    const planner = vi.fn(async () => validPlan);
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: {},
      requestText: complexRequest,
      planner,
      dispatch,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.contextText).toBeUndefined();
    expect(planner).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps a simple request single-agent without calling the planner", async () => {
    const planner = vi.fn(async () => validPlan);
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: "Fix the typo in README.md",
      planner,
      dispatch,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.contextText).toBeUndefined();
    expect(planner).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("auto-decomposes a complex request and injects validated findings", async () => {
    const planner = vi.fn(async () => JSON.stringify(validPlan));
    const dispatch = vi.fn(async (plan: unknown) => {
      expect((plan as typeof validPlan).subtasks).toHaveLength(3);
      return [
        {
          content: JSON.stringify({
            workers: [
              { workerId: "auth", status: "completed" },
              { workerId: "billing", status: "completed" },
              { workerId: "search", status: "completed" },
            ],
            synthesis: { status: "completed" },
            workersStarted: 3,
          }),
        },
      ];
    });
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner,
      dispatch,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.workersStarted).toBe(3);
    expect(result.failures).toEqual([]);
    expect(result.contextText).toContain("Automatic delegation");
    expect(result.contextText).toContain("completed");
  });

  it("never reports failed workers as success and surfaces them", async () => {
    const dispatch = vi.fn(async () => [
      {
        content: JSON.stringify({
          workers: [
            { workerId: "auth", status: "completed" },
            { workerId: "billing", status: "failed" },
            { workerId: "search", status: "blocked" },
          ],
          synthesis: { status: "partial" },
          workersStarted: 3,
        }),
      },
    ]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.failures).toEqual(["billing: failed", "search: blocked"]);
    expect(result.contextText).toContain("billing: failed");
    expect(result.contextText).toContain("never present failed");
    expect(result.notice).toContain("failed or blocked");
  });

  it("falls back to single-agent with a surfaced notice when dispatch throws", async () => {
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch: async () => {
        throw new Error("worker host unavailable");
      },
    });
    expect(result.mode).toBe("single-agent");
    expect(result.notice).toContain("worker host unavailable");
    expect(result.contextText).toContain("single agent");
  });

  it("falls back when the planner returns an invalid plan, no dispatch", async () => {
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => ({ schemaVersion: 1, objective: "x", subtasks: [] }),
      dispatch,
    });
    expect(result.mode).toBe("single-agent");
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.contextText).toContain("single agent");
  });

  it("rejects write subtasks from the planner, writes stay gated", async () => {
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const writePlan = {
      ...validPlan,
      subtasks: validPlan.subtasks.map((t) => ({
        ...t,
        kind: "write",
        mode: "write",
        writeCapabilities: ["edit_file"],
      })),
    };
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => writePlan,
      dispatch,
    });
    expect(result.mode).toBe("single-agent");
    expect(dispatch).not.toHaveBeenCalled();
  });
});
