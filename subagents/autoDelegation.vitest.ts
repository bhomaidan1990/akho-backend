import { describe, expect, it, vi } from "vitest";

import {
  argsFingerprint,
  type PermissionRule,
} from "../internal/tools/permissions/permissionModes";

import { parseWorkerRunSnapshot } from "../internal/subagents/workerResult";
import { compileChatMessages, extractToolSequence } from "../llm/countTokens";
import {
  autoDelegationIdForCurrentTurn,
  buildAutoDelegationContextMessages,
  decideAutoDelegationAuthorization,
  buildPlannerPrompt,
  deriveActiveToolNames,
  evaluateAutoDelegationGate,
  hasAutoDelegationInCurrentTurn,
  maybeAutoDelegate,
  runAutoDelegationOnce,
  allocateWorkerBudgets,
  fallbackDecompositionPlan,
  recordCompletedAutoDelegation,
  recordCreatePlanForObjective,
  resetObjectiveSuppressionRegistry,
  shouldSuppressCreatePlanSalvage,
} from "./autoDelegation";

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

const authorize = () => ({ allowed: true });

const snapshotContent = (
  workers: { workerId: string; status: string }[],
  extra: Record<string, unknown> = {},
) => {
  const completed = workers.filter((worker) => worker.status === "completed").length;
  const synthesisStatus =
    completed === workers.length
      ? "completed"
      : completed > 0
        ? "partial"
        : workers.some((worker) => worker.status === "blocked")
          ? "blocked"
          : "failed";
  return JSON.stringify({
    runId: "plan-auto-test",
    createdAt: 1,
    workers: workers.map((worker) => ({
      workerId: worker.workerId,
      subtaskId: worker.workerId,
      attempt: 1,
      runId: "plan-auto-test",
      title: `Investigate ${worker.workerId}`,
      status: worker.status,
      modelTitle: "Meaningful model",
      modelLocation: "Local",
      elapsedMs: 1,
      tokensUsed: 1,
      contextTokens: 1,
      toolsAllowed: ["read_file", "submit_result"],
      toolsCalled: ["read_file", "submit_result"],
      validationFailures: 0,
      fleet: {
        agentId: worker.workerId,
        task: `Investigate ${worker.workerId}`,
        status: worker.status,
        machine: "Local",
        origin: "local",
        endpointId: "llamarack-local",
        modelId: "meaningful-model",
        modelIdentityId:
          "model:v1:llamarack:local:llamarack-local:meaningful-model",
        modelTitle: "Meaningful model",
      },
      result: {
        schemaVersion: 1,
        status: worker.status,
        summary: `${worker.workerId} ${worker.status}`,
        findings:
          worker.status === "completed"
            ? [
                {
                  claim: `${worker.workerId} finding`,
                  evidence: [
                    {
                      path: "a.ts",
                      line: 1,
                      observation: "seen",
                      verified: true,
                    },
                  ],
                },
              ]
            : [],
        filesRead: worker.status === "completed" ? ["a.ts"] : [],
        blockers: worker.status === "completed" ? [] : [`${worker.workerId} ${worker.status}`],
      },
      mode: "read",
    })),
    status: synthesisStatus,
    synthesis: `Decomposition ${synthesisStatus}.`,
    synthesisState: {
      status: synthesisStatus,
      objective: "Investigate three areas",
      totals: {
        contextTokens: workers.length,
        toolCalls: workers.length,
        tokens: workers.length,
        wallMs: workers.length,
        repairTurns: 0,
      },
      subtasks: workers.map((worker) => ({
        id: worker.workerId,
        status: worker.status,
        attempt: 1,
        repairTurns: 0,
      })),
    },
    notice: `Decomposition ${synthesisStatus}.`,
    workersStarted: workers.length,
    ...extra,
  });
};


describe("buildPlannerPrompt", () => {
  it("asks the selected model to decide single or decomposed with no user hint", () => {
    const prompt = buildPlannerPrompt("Fix the typo in README.md");
    expect(prompt).toContain('"mode":"single"');
    expect(prompt).toContain('"mode":"decomposed"');
    expect(prompt).not.toMatch(/fleet|spawn|parallel agents|user asked/i);
  });
});

describe("fleet decomposition repair", () => {
  it("planner prompt names active tools only and the 32K floor", () => {
    const prompt = buildPlannerPrompt(
      "Review frontend, backend, and docs",
      undefined,
      ["ls", "grep_search", "read_file"],
    );
    expect(prompt).toContain("Active read tools only: ls, grep_search, read_file");
    expect(prompt).not.toContain("file_glob_search");
    expect(prompt).toContain('"contextTokens":32768');
  });

  it("fallback excludes inactive file_glob_search and floors budgets", () => {
    const plan = fallbackDecompositionPlan(
      "Review frontend, backend, and docs separately. Consolidate.",
      false,
      ["ls", "grep_search", "read_file"],
    );
    expect(plan?.subtasks.map((task) => task.id)).toEqual([
      "review-frontend",
      "review-backend",
      "review-docs",
    ]);
    expect(
      plan?.subtasks.flatMap((task) => task.requiredReadCapabilities),
    ).not.toContain("file_glob_search");
    expect(
      plan?.subtasks.every((task) => task.budget.contextTokens >= 32768),
    ).toBe(true);
  });

  it("identical invalid planner output falls back once with active tools and floor budgets", async () => {
    const planner = vi.fn(async () => ({
      mode: "decomposed",
      schemaVersion: 1,
      objective: "Review",
      subtasks: [
        {
          id: "frontend",
          objective: "Review frontend",
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["file_glob_search"],
          risk: "low",
          budget: { contextTokens: 1106, toolCalls: 1, timeSeconds: 10 },
        },
      ],
    }));
    const dispatch = vi.fn(async (plan: unknown) => {
      const subtasks = (
        plan as {
          subtasks: {
            id: string;
            budget: { contextTokens: number };
            requiredReadCapabilities: string[];
          }[];
        }
      ).subtasks;
      expect(subtasks).toHaveLength(3);
      expect(
        subtasks.every((task) => task.budget.contextTokens >= 32768),
      ).toBe(true);
      expect(
        subtasks.flatMap((task) => task.requiredReadCapabilities),
      ).not.toContain("file_glob_search");
      return [
        {
          content: snapshotContent(
            subtasks.map((task) => ({
              workerId: task.id,
              status: "completed",
            })),
          ),
        },
      ];
    });
    const logs: string[] = [];
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText:
        "Review frontend, backend, and docs separately. Consolidate a prioritized report.",
      contextLimit: 1106,
      activeToolNames: ["ls", "grep_search", "read_file", "delegate_research"],
      planner,
      dispatch,
      authorize,
      onLog: (event) => logs.push(event),
    });
    expect(planner).toHaveBeenCalledTimes(2);
    expect(result.workersStarted).toBe(3);
    expect(logs).toContain("decomposition.planner.identical-retry-blocked");
    expect(logs).toContain("decomposition.auto.dispatch");
  });

  it("allocateWorkerBudgets never shrinks below floor for a small selected context", () => {
    const allocated = allocateWorkerBudgets(validPlan as never, {
      contextLimit: 1106,
    });
    expect(
      allocated.subtasks.map((task) => task.budget.contextTokens),
    ).toEqual([32768, 32768, 32768]);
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
      authorize,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.contextText).toBeUndefined();
    expect(planner).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("selected model keeps a simple request single with zero workers", async () => {
    const planner = vi.fn(async () => ({
      mode: "single",
      reason: "one typo fix",
    }));
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: "Fix the typo in README.md",
      planner,
      dispatch,
      authorize,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
    expect(result.contextText).toBeUndefined();
    expect(planner).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("model decision wins over request appearance in both directions", async () => {
    const dispatch = vi.fn(async () => [
      {
        content: snapshotContent([
          { workerId: "auth", status: "completed" },
          { workerId: "billing", status: "completed" },
          { workerId: "search", status: "completed" },
        ]),
      },
    ]);
    const shortButDecomposed = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: "Check it",
      planner: async () => ({ mode: "decomposed", ...validPlan }),
      dispatch,
      authorize,
    });
    expect(shortButDecomposed.mode).toBe("decomposed");
    const longButSingle = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => ({ mode: "single", reason: "parts are coupled" }),
      dispatch,
      authorize,
    });
    expect(longButSingle.mode).toBe("single-agent");
    expect(longButSingle.workersStarted).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("deterministically decomposes multi-area request when planner output is invalid", async () => {
    const dispatch = vi.fn(async (plan: unknown) => {
      const subtasks = (plan as typeof validPlan).subtasks;
      expect(subtasks.map((subtask) => subtask.id)).toEqual([
        "review-frontend",
        "review-backend",
        "review-tests",
        "review-docs",
      ]);
      return [
        {
          content: snapshotContent(
            subtasks.map((subtask) => ({
              workerId: subtask.id,
              status: "completed",
            })),
          ),
        },
      ];
    });
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText:
        "Review this repo frontend, backend, tests, and docs separately. Consolidate a prioritized report.",
      planner: async () => "not json",
      dispatch,
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.workersStarted).toBe(4);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("deterministic multi-area slices override a valid planner single verdict", async () => {
    const dispatch = vi.fn(async (plan: unknown) => {
      const subtasks = (plan as typeof validPlan).subtasks;
      expect(subtasks.map((subtask) => subtask.id)).toEqual([
        "review-frontend",
        "review-backend",
        "review-tests",
        "review-docs",
      ]);
      return [
        {
          content: snapshotContent(
            subtasks.map((subtask) => ({
              workerId: subtask.id,
              status: "completed",
            })),
          ),
        },
      ];
    });
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText:
        "Review the frontend, backend, tests, and docs separately. Cross-check the findings and consolidate a prioritized report.",
      planner: async () => ({ mode: "single", reason: "one coherent review" }),
      dispatch,
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.workersStarted).toBe(4);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("deterministic override does not re-delegate an internal plan packet or a plan-only request", async () => {
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    for (const requestText of [
      "Fresh context for plan task 5 of 5 only. Original user request (verbatim, historical context): Review the frontend, backend, tests, and docs separately. Cross-check and consolidate.",
      "Create a plan only: review the frontend, backend, tests, and docs separately, cross-check, and consolidate. Do not execute.",
      "Investigate why the tests fail against the api",
    ]) {
      const result = await maybeAutoDelegate({
        flags: enabledFlags,
        requestText,
        planner: async () => ({ mode: "single", reason: "coupled" }),
        dispatch,
        authorize,
      });
      expect(result.mode).toBe("single-agent");
      expect(result.workersStarted).toBe(0);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("auto-decomposes a complex request and injects validated findings", async () => {
    const planner = vi.fn(async () => JSON.stringify(validPlan));
    const dispatch = vi.fn(async (plan: unknown) => {
      expect((plan as typeof validPlan).subtasks).toHaveLength(3);
      for (const subtask of (plan as typeof validPlan).subtasks) {
        expect(subtask.budget.contextTokens).toBe(32768);
        expect(subtask.budget.toolCalls).toBeLessThanOrEqual(10);
        expect(subtask.budget.toolCalls).toBeGreaterThanOrEqual(4);
      }
      return [
        {
          content: snapshotContent([
            { workerId: "auth", status: "completed" },
            { workerId: "billing", status: "completed" },
            { workerId: "search", status: "completed" },
          ]),
        },
      ];
    });
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner,
      dispatch,
      authorize,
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
        content: snapshotContent([
          { workerId: "auth", status: "completed" },
          { workerId: "billing", status: "failed" },
          { workerId: "search", status: "blocked" },
        ]),
      },
    ]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch,
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    expect(result.failures).toEqual([
      "synthesis: partial",
      "billing: failed",
      "search: blocked",
    ]);
    expect(result.contextText).toContain("billing: failed");
    expect(result.contextText).toContain("never as completed");
    expect(result.notice).toContain("Failed or blocked");
  });

  it("falls back to single-agent with a surfaced notice when dispatch throws", async () => {
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch: async () => {
        throw new Error("worker host unavailable");
      },
      authorize,
    });
    expect(result.mode).toBe("single-agent");
    expect(result.outcome).toBe("failed");
    expect(result.contextText).toContain(
      "Automatic delegation outcome: failed",
    );
    expect(result.notice).toContain("worker host unavailable");
    expect(result.contextText).toContain("single agent");
  });

  it("uses deterministic read-only fallback when planner returns an invalid plan", async () => {
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => ({ schemaVersion: 1, objective: "x", subtasks: [] }),
      dispatch,
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("rejects write subtasks from the planner and falls back read-only", async () => {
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
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const dispatched = result.dispatchedPlan as {
      subtasks: { kind?: string; writeCapabilities?: string[] }[];
    };
    expect(dispatched.subtasks.every((task) => task.kind === "read")).toBe(true);
    expect(
      dispatched.subtasks.every(
        (task) => (task.writeCapabilities?.length ?? 0) === 0,
      ),
    ).toBe(true);
  });

  it("falls back to single-agent when authorize denies, dispatch untouched", async () => {
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch,
      authorize: () => ({ allowed: false, reason: "manual-ask" }),
    });
    expect(result.mode).toBe("single-agent");
    expect(result.workersStarted).toBe(0);
    expect(result.failures).toEqual(["manual-ask"]);
    expect(result.notice).toContain("not started");
    expect(result.contextText).toContain(
      "Automatic delegation outcome: not-started",
    );
    expect(result.contextText).toContain("single agent");
    expect(dispatch).not.toHaveBeenCalled();
  });
});

const rememberedRule = (decision: "allow" | "deny") => ({
  id: "rule-1",
  toolName: "delegate_research",
  decision,
  createdAt: 1,
});

describe("evaluateAutoDelegationGate", () => {
  const baseGate = {
    sessionId: "session-1",
    mode: "agent",
    toolAuthorization: {
      permissionMode: "smart" as const,
      autonomousOptedIn: false,
      delegateResearchPolicy: "allowedWithoutPermission" as const,
      permissionRules: [],
    },
    effectiveToolNames: ["delegate_research", "read_file"],
    configuredTool: {
      readonly: true,
      defaultToolPolicy: "allowedWithoutPermission" as const,
    },
  };

  it.each([
    ["missing session", { sessionId: undefined }, "missing-session"],
    ["chat mode", { mode: "chat" }, "mode-not-agent-or-plan"],
    ["background mode", { mode: "background" }, "mode-not-agent-or-plan"],
    ["missing mode", { mode: undefined }, "mode-not-agent-or-plan"],
    [
      "missing authorization",
      { toolAuthorization: undefined },
      "missing-authorization",
    ],
    [
      "invalid permissionMode",
      {
        toolAuthorization: {
          ...baseGate.toolAuthorization,
          permissionMode: "yolo",
        },
      },
      "invalid-permission-mode",
    ],
    [
      "delegate_research missing from effective tools",
      { effectiveToolNames: ["read_file"] },
      "delegate-research-unavailable",
    ],
    [
      "configured tool absent",
      { configuredTool: undefined },
      "delegate-research-unavailable",
    ],
  ])("denies: %s", (_label, overrides, expectedReason) => {
    const gate = evaluateAutoDelegationGate({
      ...baseGate,
      ...(overrides as object),
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe(expectedReason);
  });

  it("allows a fully valid gate input", () => {
    const gate = evaluateAutoDelegationGate(baseGate);
    expect(gate.allowed).toBe(true);
    expect(gate.reason).toBe("ok");
  });

  it("allows Plan mode complex read-only auto fleet, Chat stays denied", () => {
    expect(evaluateAutoDelegationGate({ ...baseGate, mode: "plan" })).toEqual({
      allowed: true,
      reason: "ok",
    });
    expect(evaluateAutoDelegationGate({ ...baseGate, mode: "chat" }).allowed).toBe(false);
    const denied = evaluateAutoDelegationGate({
      ...baseGate,
      mode: "plan",
      toolAuthorization: {
        ...baseGate.toolAuthorization,
        effectiveTools: [],
      },
      effectiveToolNames: [],
    });
    expect(denied).toEqual({
      allowed: false,
      reason: "delegate-research-unavailable",
    });
    const modeDenied = evaluateAutoDelegationGate({
      ...baseGate,
      mode: "plan",
      toolAuthorization: {
        ...baseGate.toolAuthorization,
        toolModeAccess: { plan: ["artifact"] },
      },
    });
    expect(modeDenied.reason).toBe("tool-mode-deny");
  });

  it("derives active tools from effective plus configured when advertised is empty", () => {
    const configured = ["ls", "grep_search", "read_file", "create_plan", "delegate_research", "edit_existing_file"];
    expect(
      deriveActiveToolNames({
        advertisedToolNames: [],
        configuredToolNames: configured,
        effectiveToolNames: ["ls", "read_file", "create_plan", "delegate_research"],
      }),
    ).toEqual(["ls", "read_file", "create_plan", "delegate_research"]);
    expect(
      deriveActiveToolNames({
        advertisedToolNames: [],
        configuredToolNames: configured,
        effectiveToolNames: [],
      }),
    ).toEqual([]);
    expect(
      deriveActiveToolNames({
        advertisedToolNames: [],
        configuredToolNames: configured,
        effectiveToolNames: undefined,
      }),
    ).toEqual(configured);
    expect(
      deriveActiveToolNames({
        advertisedToolNames: ["mcp_read"],
        configuredToolNames: configured,
        effectiveToolNames: ["mcp_read", "delegate_research"],
      }),
    ).toEqual(["delegate_research", "mcp_read"]);
  });

  it("runs auto delegation once per turn key, concurrent and sequential", async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        mode: "decomposed" as const,
        outcome: "completed" as const,
        notice: "done",
        workersStarted: 3,
        failures: [],
        contextText: "evidence",
        dispatchedPlan: validPlan,
      };
    };
    const key = `session-plan-once-${Date.now()}:auto-delegation-test`;
    const [first, concurrent] = await Promise.all([
      runAutoDelegationOnce(key, run),
      runAutoDelegationOnce(key, run),
    ]);
    const sequential = await runAutoDelegationOnce(key, run);
    expect(calls).toBe(1);
    expect(first.duplicate).toBe(false);
    expect(concurrent.duplicate).toBe(true);
    expect(sequential.duplicate).toBe(true);
    expect(sequential.result.contextText).toBe("evidence");
    let attempts = 0;
    const flakyKey = `${key}-flaky`;
    await expect(
      runAutoDelegationOnce(flakyKey, async () => {
        attempts += 1;
        throw new Error("aborted");
      }),
    ).rejects.toThrow("aborted");
    const retried = await runAutoDelegationOnce(flakyKey, run);
    expect(attempts).toBe(1);
    expect(retried.duplicate).toBe(false);
    expect(calls).toBe(2);
  });

  it("toolModeAccess override can deny delegate_research in agent", () => {
    const gate = evaluateAutoDelegationGate({
      ...baseGate,
      toolAuthorization: {
        ...baseGate.toolAuthorization,
        toolModeAccess: { agent: ["write"] },
      },
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("tool-mode-deny");
    const auth = decideAutoDelegationAuthorization({
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      sessionMode: "agent",
      toolModeAccess: { agent: ["write"] },
      basePolicy: "allowedWithPermission",
      defaultToolPolicy: "allowedWithoutPermission",
    });
    expect(auth.allowed).toBe(false);
    expect(auth.policy).toBe("disabled");
    expect(auth.reason).toBe("tool-mode-deny");
  });

  it("reflects a registry availability flip in effective tools", () => {
    const before = evaluateAutoDelegationGate({
      ...baseGate,
      effectiveToolNames: ["read_file"],
    });
    const after = evaluateAutoDelegationGate(baseGate);
    expect(before.allowed).toBe(false);
    expect(after.allowed).toBe(true);
  });
});

describe("decideAutoDelegationAuthorization", () => {
  const baseAuth = {
    permissionMode: "smart" as const,
    autonomousOptedIn: false,
    readonly: true,
    basePolicy: "allowedWithoutPermission" as const,
    defaultToolPolicy: "allowedWithoutPermission" as const,
  };

  it.each([
    [
      "autonomous opted in",
      {
        permissionMode: "autonomous",
        autonomousOptedIn: true,
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithoutPermission",
      },
      true,
      "allowedWithoutPermission",
    ],
    [
      "autonomous selected, stale session flag",
      {
        permissionMode: "autonomous",
        autonomousOptedIn: false,
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithoutPermission",
      },
      true,
      "allowedWithoutPermission",
    ],
    [
      "manual mode",
      { permissionMode: "manual", autonomousOptedIn: false },
      false,
      "allowedWithPermission",
    ],
    [
      "smart default read risk",
      {
        permissionMode: "smart",
        autonomousOptedIn: false,
        basePolicy: "allowedWithoutPermission",
        defaultToolPolicy: "allowedWithoutPermission",
      },
      true,
      "allowedWithoutPermission",
    ],
    [
      "missing permissionMode",
      { permissionMode: undefined, autonomousOptedIn: false },
      false,
      "allowedWithPermission",
    ],
    [
      "invalid permissionMode",
      { permissionMode: "yolo", autonomousOptedIn: false },
      false,
      "allowedWithPermission",
    ],
  ])(
    "authorization: %s",
    (_label, overrides, expectedAllowed, expectedPolicy) => {
      const result = decideAutoDelegationAuthorization({
        ...baseAuth,
        ...(overrides as object),
      });
      expect(result.allowed).toBe(expectedAllowed);
      expect(result.policy).toBe(expectedPolicy);
    },
  );

  it("blocked by remembered deny rule", () => {
    const result = decideAutoDelegationAuthorization({
      ...baseAuth,
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      rules: [rememberedRule("deny")],
    });
    expect(result.allowed).toBe(false);
    expect(result.policy).toBe("disabled");
    expect(result.reason).toBe("remembered-deny");
  });

  it("blocked by args-scoped remembered deny rule", () => {
    const args = { plan: { objective: "x" } };
    const result = decideAutoDelegationAuthorization({
      ...baseAuth,
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      args,
      rules: [
        { ...rememberedRule("deny"), argsFingerprint: argsFingerprint(args) },
      ],
    });
    expect(result.allowed).toBe(false);
    expect(result.policy).toBe("disabled");
    expect(result.reason).toBe("remembered-deny");
  });

  it("allowed by remembered allow rule", () => {
    const result = decideAutoDelegationAuthorization({
      ...baseAuth,
      permissionMode: "manual",
      autonomousOptedIn: false,
      rules: [rememberedRule("allow")],
    });
    expect(result.allowed).toBe(true);
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.reason).toBe("remembered-allow");
  });

  it("smart explicit ask blocks via basePolicy allowedWithPermission with default allowedWithoutPermission", () => {
    const result = decideAutoDelegationAuthorization({
      ...baseAuth,
      permissionMode: "smart",
      autonomousOptedIn: false,
      basePolicy: "allowedWithPermission",
      defaultToolPolicy: "allowedWithoutPermission",
    });
    expect(result.allowed).toBe(false);
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.reason).toBe("explicit-tool-ask");
  });

  it("smart explicit auto allows via basePolicy allowedWithoutPermission and defaultToolPolicy allowedWithPermission", () => {
    const result = decideAutoDelegationAuthorization({
      ...baseAuth,
      permissionMode: "smart",
      autonomousOptedIn: false,
      basePolicy: "allowedWithoutPermission",
      defaultToolPolicy: "allowedWithPermission",
    });
    expect(result.allowed).toBe(true);
    expect(result.policy).toBe("allowedWithoutPermission");
  });

  it("disabled base policy blocks every mode", () => {
    for (const mode of ["manual", "smart", "autonomous"] as const) {
      const result = decideAutoDelegationAuthorization({
        permissionMode: mode,
        autonomousOptedIn: true,
        basePolicy: "disabled",
      });
      expect(result.allowed).toBe(false);
      expect(result.policy).toBe("disabled");
    }
  });

  it("autonomous Plan delegate_research needs no per-call approval", () => {
    const result = decideAutoDelegationAuthorization({
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      sessionMode: "plan",
      basePolicy: "allowedWithPermission",
      defaultToolPolicy: "allowedWithoutPermission",
      readonly: true,
    });
    expect(result).toEqual({
      allowed: true,
      policy: "allowedWithoutPermission",
      reason: "autonomous-auto",
    });
  });

  it("basePolicy flip changes the decision", () => {
    const blocked = decideAutoDelegationAuthorization({
      ...baseAuth,
      basePolicy: "disabled",
    });
    const allowed = decideAutoDelegationAuthorization({
      ...baseAuth,
      basePolicy: "allowedWithoutPermission",
    });
    expect(blocked.allowed).toBe(false);
    expect(allowed.allowed).toBe(true);
  });
});

describe("settled honesty", () => {
  const runDispatch = (items: { content: string; modelContent?: string }[]) =>
    maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch: async () => items,
      authorize,
    });
  const payload = (extra: Record<string, unknown>) => {
    const synthesis = extra.synthesis as { status?: string } | undefined;
    const statuses =
      synthesis?.status === "partial"
        ? ["completed", "failed", "blocked"]
        : synthesis?.status === "blocked"
          ? ["blocked", "blocked", "blocked"]
          : synthesis?.status === "failed"
            ? ["failed", "failed", "failed"]
            : ["completed", "completed", "completed"];
    const { synthesis: _synthesis, verification, ...rest } = extra;
    return [
      {
        content: snapshotContent(
          ["auth", "billing", "search"].map((workerId, index) => ({
            workerId,
            status: statuses[index],
          })),
          {
            ...rest,
            ...(verification
              ? {
                  verification: {
                    ...(verification as Record<string, unknown>),
                    checks: [
                      {
                        id: "evidence",
                        outcome: (verification as { outcome: string }).outcome,
                        evidenceKind: "file",
                        reason: "checked",
                      },
                    ],
                  },
                }
              : {}),
          },
        ),
      },
    ];
  };
  it.each([
    [
      "synthesis partial",
      payload({ synthesis: { status: "partial" } }),
      "partial",
    ],
    [
      "synthesis blocked",
      payload({ synthesis: { status: "blocked" } }),
      "blocked",
    ],
    [
      "synthesis failed",
      payload({ synthesis: { status: "failed" } }),
      "failed",
    ],
    [
      "verification FAIL",
      payload({ verification: { outcome: "FAIL" } }),
      "partial",
    ],
    [
      "repairReplan blocked",
      payload({ repairReplan: { blocked: { nextAction: "retry" } } }),
      "blocked",
    ],
    ["BLOCKED notice", payload({ notice: "run BLOCKED here" }), "blocked"],
    [
      "async receipt",
      [{ content: JSON.stringify({ async: true, ref: {} }) }],
      "failed",
    ],
    [
      "single-agent zero",
      [
        {
          content: JSON.stringify({ mode: "single-agent", workersStarted: 0 }),
        },
      ],
      "not-started",
    ],
    ["unparseable", [{ content: "not json" }], "failed"],
    ["empty object", [{ content: "{}" }], "failed"],
  ])("never completed: %s", async (_label, items, expectedOutcome) => {
    const result = await runDispatch(items as { content: string }[]);
    expect(result.outcome).toBe(expectedOutcome);
    expect(result.outcome).not.toBe("completed");
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.contextText).toContain("Automatic delegation outcome:");
    expect(result.contextText).toContain("untrusted evidence");
  });
  it("completed only when settled clean", async () => {
    const result = await runDispatch(
      payload({
        synthesis: { status: "completed" },
        verification: { outcome: "PASS" },
      }),
    );
    expect(result.outcome).toBe("completed");
    expect(result.failures).toEqual([]);
  });
  it("typed content wins over budgeted modelContent without duplication", async () => {
    const result = await runDispatch([
      {
        content: snapshotContent([
          { workerId: "auth", status: "completed" },
          { workerId: "billing", status: "completed" },
          { workerId: "search", status: "completed" },
        ]),
        modelContent: "[Result budgeted: middle omitted] MODEL_VIEW",
      },
    ]);
    expect(result.outcome).toBe("completed");
    expect(result.contextText).not.toContain("MODEL_VIEW");
    expect(parseWorkerRunSnapshot(result.snapshotText ?? "")).toBeDefined();
  });
  it("rejects a generic placeholder fleet identity in a typed snapshot", async () => {
    const content = snapshotContent([
      { workerId: "auth", status: "completed" },
      { workerId: "billing", status: "completed" },
      { workerId: "search", status: "completed" },
    ]).replaceAll("meaningful-model", "fleet-c");
    const result = await runDispatch([{ content }]);
    expect(result.outcome).toBe("blocked");
    expect(result.snapshotText).not.toContain("fleet-c");
  });
  it("typed snapshot is never truncated by budgeted modelContent", async () => {
    const result = await runDispatch([
      {
        content: snapshotContent([
          { workerId: "auth", status: "completed" },
          { workerId: "billing", status: "failed" },
          { workerId: "search", status: "blocked" },
        ]),
        modelContent: "x".repeat(30000),
      },
    ]);
    expect(result.contextText).toContain(
      "Automatic delegation outcome: partial",
    );
    expect(result.contextText).not.toContain("[delegated findings truncated]");
    expect(result.contextText?.length).toBeLessThan(26000);
    expect(parseWorkerRunSnapshot(result.snapshotText ?? "")).toBeDefined();
  });
  it("abort throws and dispatch untouched", async () => {
    const controller = new AbortController();
    controller.abort();
    const dispatch = vi.fn(async () => [{ content: "{}" }]);
    await expect(
      maybeAutoDelegate({
        flags: enabledFlags,
        requestText: complexRequest,
        planner: async () => validPlan,
        dispatch,
        authorize,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("auto delegation context messages", () => {
  const compile = (
    messages: ReturnType<typeof buildAutoDelegationContextMessages>,
  ) =>
    compileChatMessages({
      modelName: "test-model",
      msgs: [{ role: "user", content: complexRequest }, ...messages],
      knownContextLength: 100000,
      maxTokens: 100,
      supportsImages: false,
    }).compiledChatMessages;

  it("injects a matched assistant tool call and tool result for a dispatched plan", async () => {
    let dispatchedPlan: unknown;
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      sessionId: "session-1",
      toolCallId: "auto-delegation-test1",
      planner: async () => validPlan,
      dispatch: async (plan) => {
        dispatchedPlan = plan;
        return [
          {
            content: JSON.stringify({
              runId: "plan-auto-delegation-test1",
              sessionId: "session-1",
              toolCallId: "auto-delegation-test1",
              createdAt: 1,
              workers: [
                ...["auth", "billing", "search"].map((workerId) => ({
                  workerId,
                  subtaskId: workerId,
                  attempt: 1,
                  runId: "plan-auto-delegation-test1",
                  title: `Investigate ${workerId}`,
                  status: "completed",
                  modelTitle: "Meaningful model",
                  modelLocation: "Local",
                  elapsedMs: 1,
                  tokensUsed: 1,
                  contextTokens: 1,
                  toolsAllowed: ["read_file", "submit_result"],
                  toolsCalled: ["read_file", "submit_result"],
                  validationFailures: 0,
                  fleet: {
                    agentId: workerId,
                    task: `Investigate ${workerId}`,
                    status: "completed",
                    machine: "Local",
                    origin: "local",
                    endpointId: "llamarack-local",
                    modelId: "meaningful-model",
                    modelIdentityId:
                      "model:v1:llamarack:local:llamarack-local:meaningful-model",
                    modelTitle: "Meaningful model",
                  },
                  result: {
                    schemaVersion: 1,
                    status: "completed",
                    summary: `${workerId} done`,
                    findings: [
                      {
                        claim: `${workerId} finding`,
                        evidence: [
                          {
                            path: "a.ts",
                            line: 1,
                            observation: "seen",
                            verified: true,
                          },
                        ],
                      },
                    ],
                    filesRead: ["a.ts"],
                    blockers: [],
                  },
                  mode: "read",
                })),
              ],
              synthesis: {
                status: "completed",
                objective: "Investigate three areas",
                totals: {
                  contextTokens: 3,
                  toolCalls: 3,
                  tokens: 3,
                  wallMs: 3,
                  repairTurns: 0,
                },
                subtasks: ["auth", "billing", "search"].map((id) => ({
                  id,
                  status: "completed",
                  attempt: 1,
                  repairTurns: 0,
                })),
              },
              notice: "Dependency-aware read-only decomposition completed.",
              workersStarted: 3,
            }),
            modelContent:
              "[Result budgeted: middle omitted] not typed JSON",
          },
        ];
      },
      authorize,
    });
    expect(result.dispatchedPlan).toEqual(dispatchedPlan);
    const messages = buildAutoDelegationContextMessages(
      result,
      "auto-delegation-test1",
    );
    expect(messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    const assistant = messages[0];
    const tool = messages[1];
    if (assistant.role !== "assistant" || tool.role !== "tool") {
      throw new Error("expected assistant then tool");
    }
    expect(assistant.content).toBe(
      "Delegating the independent research subtasks to read-only workers.",
    );
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.toolCalls?.[0].id).toBe("auto-delegation-test1");
    expect(assistant.toolCalls?.[0].type).toBe("function");
    expect(assistant.toolCalls?.[0].function?.name).toBe("delegate_research");
    expect(
      JSON.parse(assistant.toolCalls?.[0].function?.arguments ?? "{}"),
    ).toEqual({ plan: dispatchedPlan });
    expect(tool.toolCallId).toBe("auto-delegation-test1");
    expect(tool.metadata).toEqual({ contextRequired: true });
    expect(tool.content).not.toBe(result.contextText);
    expect(tool.content).not.toContain("Result budgeted");
    expect(parseWorkerRunSnapshot(tool.content)).toBeDefined();
    const snapshot = JSON.parse(tool.content);
    expect(snapshot.workers).toHaveLength(3);
    expect(snapshot.synthesis.status).toBe("completed");
    expect(snapshot.autoDelegation).toMatchObject({
      outcome: "completed",
      failures: [],
      untrustedEvidence: true,
      doNotRedelegate: true,
    });
    expect(compile(messages).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    const sequence = extractToolSequence([
      { role: "user", content: complexRequest },
      ...messages,
    ]);
    expect(sequence.map((m) => m.role)).toEqual(["assistant", "tool"]);
  });

  it("keeps the matched pair when dispatch ran but failed", async () => {
    let dispatchedPlan: unknown;
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      sessionId: "session-1",
      toolCallId: "auto-delegation-test2",
      planner: async () => validPlan,
      dispatch: async (plan) => {
        dispatchedPlan = plan;
        throw new Error("worker host unavailable");
      },
      authorize,
    });
    expect(result.dispatchedPlan).toEqual(dispatchedPlan);
    const messages = buildAutoDelegationContextMessages(
      result,
      "auto-delegation-test2",
    );
    expect(messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(compile(messages).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    const tool = messages[1];
    if (tool.role !== "tool") throw new Error("expected tool result");
    expect(parseWorkerRunSnapshot(tool.content)).toBeDefined();
    const snapshot = JSON.parse(tool.content);
    expect(snapshot.runId).toBe("plan-auto-delegation-test2");
    expect(snapshot.workers.map((worker: any) => worker.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(snapshot.status).toBe("failed");
    expect(typeof snapshot.synthesis).toBe("string");
    expect(snapshot.synthesisState.status).toBe("failed");
    expect(snapshot.autoDelegation.outcome).toBe("failed");
  });

  it.each([
    [
      "authorization denied",
      {
        planner: async () => validPlan,
        authorize: () => ({ allowed: false, reason: "manual-ask" }),
      },
    ],
    [
      "planner unavailable",
      {
        requestText: "Fix the typo in README.md",
        planner: async () => ({
          schemaVersion: 1,
          objective: "x",
          subtasks: [],
        }),
        authorize,
      },
    ],
  ])(
    "injects user-role evidence with no fabricated tool call when %s",
    async (_label, overrides) => {
      const dispatch = vi.fn(async () => [{ content: "{}" }]);
      const result = await maybeAutoDelegate({
        flags: enabledFlags,
        requestText: complexRequest,
        dispatch,
        ...overrides,
      } as Parameters<typeof maybeAutoDelegate>[0]);
      expect(dispatch).not.toHaveBeenCalled();
      expect(result.dispatchedPlan).toBeUndefined();
      expect(result.contextText).toContain(
        "Automatic delegation outcome: not-started",
      );
      const messages = buildAutoDelegationContextMessages(
        result,
        "auto-delegation-test3",
      );
      expect(messages.map((m) => m.role)).toEqual(["user"]);
      expect(messages[0].content).toContain("not a user message");
      expect(messages[0].content).toContain(result.contextText);
      expect(JSON.stringify(messages)).not.toContain("toolCalls");
      expect(JSON.stringify(messages)).not.toContain("auto-delegation-test3");
      expect(compile(messages).map((m) => m.role)).toEqual(["user", "user"]);
    },
  );

  it("injects nothing when there is no outcome context", async () => {
    const result = await maybeAutoDelegate({
      flags: {},
      requestText: complexRequest,
      planner: async () => validPlan,
      dispatch: async () => [{ content: "{}" }],
      authorize,
    });
    expect(
      buildAutoDelegationContextMessages(result, "auto-delegation-test4"),
    ).toEqual([]);
  });
});

describe("worker budget allocation", () => {
  const largeTask = (id: string) => ({
    id,
    objective:
      "Inspect src/large/one.ts and src/large/two.ts for gate conditions, authorization, complexity signals, planner behavior, settled outcome parsing, partial honesty, retry behavior, and every caller that can reach this code path in production",
    files: ["src/large/one.ts", "src/large/two.ts"],
    acceptanceCriteria: [
      "gate evidence with lines",
      "authorization evidence with lines",
      "outcome honesty evidence with lines",
      "caller evidence with lines",
    ],
    dependencies: [],
    requiredReadCapabilities: ["read_file", "read_file_range", "grep_search"],
    risk: "normal",
    budget: { contextTokens: 16000, toolCalls: 12, timeSeconds: 300 },
  });

  it("scales a large-file research subtask beyond the fixed floor", async () => {
    const plan = {
      schemaVersion: 1,
      objective: "Large research",
      subtasks: [largeTask("large-a"), largeTask("large-b")],
    };
    let dispatched: typeof plan | undefined;
    const result = await maybeAutoDelegate({
      flags: enabledFlags,
      requestText: complexRequest,
      contextLimit: 262144,
      planner: async () => plan,
      dispatch: async (dispatchedPlan: unknown) => {
        dispatched = dispatchedPlan as typeof plan;
        return [
          {
            content: JSON.stringify({
              workers: [
                { workerId: "large-a", status: "completed" },
                { workerId: "large-b", status: "completed" },
              ],
              synthesis: { status: "completed" },
              workersStarted: 2,
            }),
          },
        ];
      },
      authorize,
    });
    expect(result.mode).toBe("decomposed");
    for (const subtask of dispatched!.subtasks) {
      expect(subtask.budget.toolCalls).toBeLessThanOrEqual(10);
      expect(subtask.budget.contextTokens).toBe(32768);
    }
  });

  it("keeps aggregate budgets within configured limits and live context", () => {
    const plan = {
      schemaVersion: 1,
      objective: "Large research",
      subtasks: ["a", "b", "c", "d", "e"].map((id) => largeTask(id)),
    };
    const allocated = allocateWorkerBudgets(plan as never, {
      contextLimit: 32768,
      limits: {
        maxContextTokens: 100000,
        maxToolCalls: 60,
        maxTimeSeconds: 900,
      },
    }) as unknown as typeof plan;
    const totals = allocated.subtasks.reduce(
      (sum, subtask) => ({
        contextTokens: sum.contextTokens + subtask.budget.contextTokens,
        toolCalls: sum.toolCalls + subtask.budget.toolCalls,
        timeSeconds: sum.timeSeconds + subtask.budget.timeSeconds,
      }),
      { contextTokens: 0, toolCalls: 0, timeSeconds: 0 },
    );
    expect(totals.contextTokens).toBe(5 * 32768);
    expect(totals.toolCalls).toBeLessThanOrEqual(60);
    expect(totals.timeSeconds).toBeLessThanOrEqual(900);
    for (const subtask of allocated.subtasks) {
      expect(subtask.budget.contextTokens).toBe(32768);
    }
  });

  it("bounds an inflated planner budget to a narrow worker packet", () => {
    const plan = {
      schemaVersion: 1,
      objective: "Small research",
      subtasks: [task("auth"), task("billing")].map((subtask) => ({
        ...subtask,
        budget: { contextTokens: 50000, toolCalls: 40, timeSeconds: 600 },
      })),
    };
    const allocated = allocateWorkerBudgets(plan as never, {
      contextLimit: 262144,
    }) as unknown as typeof plan;
    for (const subtask of allocated.subtasks) {
      expect(subtask.budget.contextTokens).toBe(32768);
      expect(subtask.budget.toolCalls).toBeLessThanOrEqual(10);
    }
  });

  it("does not let long subtask context inflate tool budget without bound", () => {
    const plan = {
      schemaVersion: 1,
      objective: "Context heavy",
      subtasks: [task("auth"), task("billing")].map((subtask) => ({
        ...subtask,
        context: "x".repeat(12000),
      })),
    };
    const allocated = allocateWorkerBudgets(
      plan as never,
      {},
    ) as unknown as typeof plan;
    for (const subtask of allocated.subtasks) {
      expect(subtask.budget.toolCalls).toBeLessThanOrEqual(10);
    }
  });

  it("splits an oversized subtask and rewires dependents", () => {
    const wide = {
      ...largeTask("wide"),
      files: [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
        "src/e.ts",
        "src/f.ts",
      ],
      acceptanceCriteria: ["a", "b", "c", "d", "e", "f"],
    };
    const dependent = { ...task("after"), dependencies: ["wide"] };
    const plan = {
      schemaVersion: 1,
      objective: "Wide research",
      subtasks: [wide, dependent],
    };
    const allocated = allocateWorkerBudgets(plan as never, {
      contextLimit: 262144,
    }) as unknown as typeof plan & {
      subtasks: (typeof dependent & { files?: string[] })[];
    };
    expect(allocated.subtasks.map((subtask) => subtask.id)).toEqual([
      "wide-a",
      "wide-b",
      "after",
    ]);
    expect(allocated.subtasks[2].dependencies).toEqual(["wide-a", "wide-b"]);
    expect(allocated.subtasks[0].files).toHaveLength(3);
    expect(allocated.subtasks[1].files).toHaveLength(3);
  });
});

describe("auto delegation turn identity", () => {
  const delegatedTurn = (id: string) => [
    { role: "user" as const, content: complexRequest },
    {
      role: "assistant" as const,
      content: "Delegating.",
      toolCalls: [
        {
          id,
          type: "function" as const,
          function: { name: "delegate_research", arguments: "{}" },
        },
      ],
    },
    {
      role: "tool" as const,
      content: "Automatic delegation outcome: completed.",
      toolCallId: id,
    },
    { role: "assistant" as const, content: "Synthesis." },
  ];

  it("does not let a historical delegation suppress a new user turn", () => {
    const history = [
      ...delegatedTurn("auto-delegation-old"),
      { role: "user" as const, content: complexRequest },
    ];
    expect(hasAutoDelegationInCurrentTurn(history)).toBe(false);
  });

  it("suppresses a duplicate within the current user turn", () => {
    const history = delegatedTurn("auto-delegation-current").slice(0, 3);
    expect(hasAutoDelegationInCurrentTurn(history)).toBe(true);
    const evidence = [
      { role: "user" as const, content: complexRequest },
      {
        role: "user" as const,
        content:
          "Automatic delegation evidence (system generated, not a user message):\nAutomatic delegation outcome: not-started.",
      },
    ];
    expect(hasAutoDelegationInCurrentTurn(evidence)).toBe(true);
  });

  it("does not suppress when the current user quotes an outcome", () => {
    const history = [
      ...delegatedTurn("auto-delegation-old"),
      {
        role: "user" as const,
        content:
          "Explain Automatic delegation outcome: completed. " + complexRequest,
      },
    ];
    expect(hasAutoDelegationInCurrentTurn(history)).toBe(false);
  });

  it("gives the same prompt a unique id per turn, stable within a turn", () => {
    const firstTurn = [{ role: "user" as const, content: complexRequest }];
    const firstId = autoDelegationIdForCurrentTurn("session-1", firstTurn);
    const retryId = autoDelegationIdForCurrentTurn("session-1", [
      ...firstTurn,
      ...buildAutoDelegationContextMessages(
        {
          contextText: "Automatic delegation outcome: completed.",
          dispatchedPlan: validPlan,
        },
        firstId,
      ),
    ]);
    const secondTurn = [
      ...delegatedTurn(firstId),
      { role: "user" as const, content: complexRequest },
    ];
    const secondId = autoDelegationIdForCurrentTurn("session-1", secondTurn);
    expect(firstId).toMatch(/^auto-delegation-/);
    expect(retryId).toBe(firstId);
    expect(secondId).not.toBe(firstId);
    expect(autoDelegationIdForCurrentTurn("session-2", firstTurn)).not.toBe(
      firstId,
    );
    const pair = buildAutoDelegationContextMessages(
      {
        contextText: "Automatic delegation outcome: completed.",
        dispatchedPlan: validPlan,
      },
      secondId,
    );
    expect(pair[0].role === "assistant" && pair[0].toolCalls?.[0].id).toBe(
      secondId,
    );
    expect(pair[1].role === "tool" && pair[1].toolCallId).toBe(secondId);
  });
});


describe("create_plan salvage suppression after completed delegation", () => {
  it("suppresses salvage for synthesis and same objective with a prior plan, not for a new objective", () => {
    resetObjectiveSuppressionRegistry();
    const objective =
      "Review frontend backend docs separately, cross-check verified evidence, do not edit.";
    recordCompletedAutoDelegation("session-loop", objective, "completed");
    expect(
      shouldSuppressCreatePlanSalvage({
        sessionId: "session-loop",
        requestText: objective,
      }),
    ).toBe(false);
    recordCreatePlanForObjective("session-loop", objective);
    expect(
      shouldSuppressCreatePlanSalvage({
        sessionId: "session-loop",
        requestText: objective,
      }),
    ).toBe(true);
    expect(
      shouldSuppressCreatePlanSalvage({
        sessionId: "session-loop",
        requestText:
          "Fresh context for plan task 4 of 4 only. Task: Synthesis (task_id: synthesis-2). You are the synthesis coordinator in Act mode. Do not call create_plan. " +
          objective,
      }),
    ).toBe(true);
    expect(
      shouldSuppressCreatePlanSalvage({
        sessionId: "session-loop",
        requestText: "Review the billing API separately and cross-check it.",
      }),
    ).toBe(false);
    expect(
      shouldSuppressCreatePlanSalvage({
        sessionId: "other-session",
        requestText: objective,
      }),
    ).toBe(false);
    resetObjectiveSuppressionRegistry();
  });
});
