import { describe, expect, it } from "vitest";
import {
  assertExecutorCapability,
  buildExecutorPacket,
  createRoleAccounting,
  explainRoutingDecision,
  recordRoleUsage,
  RoleModelIdentity,
  MAX_TRACE_CANDIDATES,
  preferredTierForRequirements,
  replayRoutingTrace,
  routeModel,
  RoutableModel,
} from "../llm/modelRouter";

const local: RoutableModel = {
  id: "local-fast",
  tier: "fast",
  origin: "local",
  contextLength: 32768,
  capabilities: { toolUse: true },
};
const cloud: RoutableModel = {
  id: "cloud-strong",
  tier: "strong",
  origin: "cloud",
  contextLength: 200000,
  capabilities: { toolUse: true, imageInput: true },
  pricing: { inputPerMillion: 3, outputPerMillion: 15, source: "provider" },
};
const req = {
  estimatedInputTokens: 4000,
  outputReserveTokens: 1000,
  requiresTools: true,
};

describe("routeModel", () => {
  it("provider priority: preferred beats legacy, disconnected preferred blocks silent legacy fallback", () => {
    const legacy = { ...local, id: "legacy", providerRank: 2, inferenceScore: 1 } as never;
    const preferred = { ...local, id: "preferred", providerRank: 0, inferenceScore: 999 } as never;
    expect(routeModel({ enabled: true, models: [legacy, preferred], requirements: req }).modelId).toBe("preferred");
    const down = { ...(preferred as object), healthy: false } as never;
    expect(routeModel({ enabled: true, models: [legacy, down], requirements: req }).status).toBe("no-eligible-model");
    expect(routeModel({ enabled: true, models: [legacy, down], requirements: { ...req, allowLegacyFallback: true } as never }).modelId).toBe("legacy");
    expect(routeModel({ enabled: true, models: [legacy, down], explicitModelId: "legacy", requirements: req }).modelId).toBe("legacy");
    expect(routeModel({ enabled: true, models: [legacy, cloud], requirements: req }).modelId).toBe("legacy");
  });

  it("disabled routing cannot route legacy by default when preferred is configured", () => {
    const legacy = { ...local, id: "legacy", providerRank: 2 } as never;
    const preferred = { ...local, id: "preferred", providerRank: 0, healthy: false } as never;
    expect(routeModel({ enabled: false, models: [legacy, preferred], defaultModelId: "legacy", requirements: req }).modelId).toBe("preferred");
    expect(routeModel({ enabled: false, models: [legacy], defaultModelId: "legacy", requirements: req }).modelId).toBe("legacy");
    expect(routeModel({ enabled: false, models: [legacy, preferred], explicitModelId: "legacy", requirements: req }).modelId).toBe("legacy");
    expect(routeModel({ enabled: false, models: [legacy, preferred], defaultModelId: "legacy", requirements: { ...req, allowLegacyFallback: true } as never }).modelId).toBe("legacy");
  });

  it("explicit selection beats automatic routing", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      explicitModelId: "local-fast",
      requirements: { ...req, preferredTier: "strong" },
    });
    expect(d).toMatchObject({
      status: "selected",
      modelId: "local-fast",
      source: "explicit",
    });
  });
  it("pinned beats automatic, explicit beats pinned", () => {
    expect(
      routeModel({
        enabled: true,
        models: [local, cloud],
        pinnedModelId: "local-fast",
        requirements: req,
      }).source,
    ).toBe("pinned");
    expect(
      routeModel({
        enabled: true,
        models: [local, cloud],
        explicitModelId: "cloud-strong",
        pinnedModelId: "local-fast",
        requirements: { ...req, cloudApproved: true },
      }).modelId,
    ).toBe("cloud-strong");
  });
  it("explicit ineligible model is explained, not silently replaced", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      explicitModelId: "local-fast",
      requirements: { ...req, requiresVision: true },
    });
    expect(d.status).toBe("no-eligible-model");
    expect(d.reason).toContain("image-input");
  });
  it("excludes text-only, small-context, malformed metadata", () => {
    const bad: RoutableModel[] = [
      {
        id: "text",
        origin: "local",
        contextLength: 32768,
        capabilities: { toolUse: false },
      },
      {
        id: "small",
        origin: "local",
        contextLength: 1000,
        capabilities: { toolUse: true },
      },
      { id: "malformed", origin: "local", capabilities: { toolUse: true } },
    ];
    const d = routeModel({ enabled: true, models: bad, requirements: req });
    expect(d.status).toBe("no-eligible-model");
    expect(d.excluded).toHaveLength(3);
  });
  it("unhealthy models are excluded, never an ineligible fallback (issue #7)", () => {
    const sick = { ...local, id: "sick-local", healthy: false };
    const d = routeModel({
      enabled: true,
      models: [sick, { ...local, id: "well-local", healthy: true }],
      requirements: req,
    });
    expect(d).toMatchObject({ status: "selected", modelId: "well-local" });
    expect(d.excluded).toEqual([{ id: "sick-local", reasons: ["unhealthy"] }]);
    const none = routeModel({
      enabled: true,
      models: [sick],
      requirements: req,
    });
    expect(none.status).toBe("no-eligible-model");
    expect(none.modelId).toBeUndefined();
    expect(explainRoutingDecision(none)).toContain("unhealthy");
  });
  it("vision task routes to vision model, cloud needs approval", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      requirements: { ...req, requiresVision: true },
    });
    expect(d).toMatchObject({
      status: "approval-required",
      modelId: "cloud-strong",
      costClass: "paid-cloud",
    });
    expect(d.estimatedCost).toBeCloseTo(0.027);
  });
  it("single model and flag-off default work", () => {
    expect(
      routeModel({ enabled: true, models: [local], requirements: req }).modelId,
    ).toBe("local-fast");
    expect(
      routeModel({
        enabled: false,
        models: [local, cloud],
        defaultModelId: "cloud-strong",
        requirements: req,
      }),
    ).toMatchObject({ modelId: "cloud-strong", source: "default" });
  });
  it("unknown cloud pricing gives cost class only and fails cost cap closed", () => {
    const noPrice = { ...cloud, pricing: undefined };
    const d = routeModel({
      enabled: true,
      models: [noPrice],
      requirements: { ...req, cloudApproved: true },
    });
    expect(d.estimatedCost).toBeUndefined();
    expect(d.costClass).toBe("paid-cloud");
    expect(
      routeModel({
        enabled: true,
        models: [noPrice],
        requirements: { ...req, maxCost: 1 },
      }).status,
    ).toBe("no-eligible-model");
  });
  it("tier fit with deterministic tie-break", () => {
    const a = { ...local, id: "b-model" };
    const b = { ...local, id: "a-model" };
    expect(
      routeModel({
        enabled: true,
        models: [a, b],
        requirements: { ...req, preferredTier: "fast" },
      }).modelId,
    ).toBe("a-model");
  });

  it("explicit and pinned cloud need approval, selection is not consent", () => {
    for (const key of ["explicitModelId", "pinnedModelId"] as const) {
      const d = routeModel({
        enabled: true,
        models: [local, cloud],
        [key]: "cloud-strong",
        requirements: req,
      });
      expect(d).toMatchObject({
        status: "approval-required",
        modelId: "cloud-strong",
      });
      expect(d.trace.approvalState).toBe("required");
      expect(d.trace.chosenOrigin).toBe("cloud");
    }
  });
  it("missing explicit or pinned model is an error, no substitute", () => {
    for (const key of ["explicitModelId", "pinnedModelId"] as const) {
      const d = routeModel({
        enabled: true,
        models: [local],
        [key]: "gone",
        requirements: req,
      });
      expect(d.status).toBe("no-eligible-model");
      expect(d.modelId).toBeUndefined();
      expect(d.reason).toContain("unavailable");
      expect(d.trace.excluded[0].id).toBe("gone");
    }
  });
  it("invalid pricing, tokens, cap and tier fail closed deterministically", () => {
    const badPrice = {
      ...cloud,
      pricing: { inputPerMillion: Number.NaN, outputPerMillion: -1 },
    };
    const capped = routeModel({
      enabled: true,
      models: [badPrice],
      requirements: { ...req, maxCost: 1, cloudApproved: true },
    });
    expect(capped.status).toBe("no-eligible-model");
    expect(capped.estimatedCost).toBeUndefined();
    for (const requirements of [
      { ...req, estimatedInputTokens: Number.NaN },
      { ...req, outputReserveTokens: -5 },
      { ...req, maxCost: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        routeModel({ enabled: true, models: [local], requirements }).status,
      ).toBe("no-eligible-model");
    }
    const badTier = {
      ...local,
      id: "bad-tier",
      tier: "huge",
    } as unknown as RoutableModel;
    const d = routeModel({
      enabled: true,
      models: [badTier, local],
      requirements: req,
    });
    expect(d.modelId).toBe("local-fast");
    expect(d.trace.excluded).toEqual([
      { id: "bad-tier", reasons: ["tier metadata malformed"] },
    ]);
  });
  it("trace records exclusions and policy version", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      requirements: { ...req, requiresVision: true, cloudApproved: true },
    });
    expect(d.trace.policyVersion).toBe(1);
    expect(d.trace.excluded[0].reasons.join(" ")).toContain("image-input");
    expect(d.trace.pricingSource).toBe("provider");
  });

  it("task type and risk derive tier, advisory cannot bypass filters", () => {
    expect(
      preferredTierForRequirements({ ...req, taskType: "simple", risk: "low" }),
    ).toBe("fast");
    expect(preferredTierForRequirements({ ...req, taskType: "standard" })).toBe(
      "balanced",
    );
    expect(preferredTierForRequirements({ ...req, risk: "high" })).toBe(
      "strong",
    );
    expect(preferredTierForRequirements({ ...req, advisoryScore: 0.9 })).toBe(
      "strong",
    );
    expect(
      preferredTierForRequirements({
        ...req,
        taskType: "simple",
        risk: "low",
        advisoryScore: 0.9,
      }),
    ).toBe("fast");
    expect(
      preferredTierForRequirements({ ...req, advisoryScore: Number.NaN }),
    ).toBe("balanced");
    const d = routeModel({
      enabled: true,
      models: [{ ...cloud, capabilities: { toolUse: false } }, local],
      requirements: { ...req, advisoryTier: "strong" },
    });
    expect(d.modelId).toBe("local-fast");
  });
  it("same tier fit prefers local over cloud, no needless escalation", () => {
    const cloudBalanced = {
      ...cloud,
      id: "a-cloud",
      tier: "balanced" as const,
    };
    const localBalanced = {
      ...local,
      id: "z-local",
      tier: "balanced" as const,
    };
    const d = routeModel({
      enabled: true,
      models: [cloudBalanced, localBalanced],
      requirements: req,
    });
    expect(d).toMatchObject({ status: "selected", modelId: "z-local" });
  });
  it("cloud approval request names model origin reason cost class", () => {
    const d = routeModel({
      enabled: true,
      models: [cloud],
      requirements: req,
    });
    expect(d.status).toBe("approval-required");
    expect(d.approvalRequest).toMatchObject({
      modelId: "cloud-strong",
      origin: "cloud",
      costClass: "paid-cloud",
      pricingSource: "provider",
    });
    expect(d.approvalRequest?.reason).toContain("approval required");
  });
  it("denial falls back to local automatic, blocks pinned, no substitute", () => {
    const fallback = routeModel({
      enabled: true,
      models: [cloud, local],
      requirements: {
        ...req,
        preferredTier: "strong",
        cloudApproval: "denied",
      },
    });
    expect(fallback).toMatchObject({
      status: "selected",
      modelId: "local-fast",
    });
    expect(fallback.excluded[0].reasons).toContain("cloud approval denied");
    const pinned = routeModel({
      enabled: true,
      models: [cloud, local],
      pinnedModelId: "cloud-strong",
      requirements: { ...req, cloudApproval: "denied" },
    });
    expect(pinned.status).toBe("no-eligible-model");
    expect(pinned.modelId).toBeUndefined();
    expect(pinned.trace.approvalState).toBe("denied");
    const none = routeModel({
      enabled: true,
      models: [cloud],
      requirements: { ...req, cloudApproval: "denied" },
    });
    expect(none.status).toBe("no-eligible-model");
    expect(none.reason).toContain("cloud approval denied");
  });
  it("unknown origin needs approval and cannot bypass cost cap", () => {
    const unknown = { ...local, id: "mystery", origin: undefined };
    const d = routeModel({
      enabled: true,
      models: [unknown],
      requirements: req,
    });
    expect(d.status).toBe("approval-required");
    expect(d.costClass).toBe("unknown");
    expect(
      routeModel({
        enabled: true,
        models: [unknown],
        requirements: { ...req, maxCost: 1, cloudApproved: true },
      }).status,
    ).toBe("no-eligible-model");
  });
  it("stale or malformed pricing freshness is unknown, never zero", () => {
    const stale = {
      ...cloud,
      pricing: { ...cloud.pricing, asOf: "2020-01-01" },
    };
    const requirements = {
      ...req,
      cloudApproved: true,
      pricingReferenceTime: "2026-12-26T00:00:00Z",
      maxPricingAgeDays: 90,
    };
    const d = routeModel({ enabled: true, models: [stale], requirements });
    expect(d.estimatedCost).toBeUndefined();
    expect(d.trace.pricingAsOf).toBe("2020-01-01");
    expect(
      routeModel({
        enabled: true,
        models: [stale],
        requirements: { ...requirements, maxCost: 1 },
      }).status,
    ).toBe("no-eligible-model");
    const fresh = {
      ...cloud,
      pricing: { ...cloud.pricing, asOf: "2026-12-01" },
    };
    expect(
      routeModel({ enabled: true, models: [fresh], requirements })
        .estimatedCost,
    ).toBeCloseTo(0.027);
  });
  it("decision and exclusions deterministic under input permutation", () => {
    const bad = { ...local, id: "a-bad", capabilities: { toolUse: false } };
    const bad2 = { ...local, id: "z-bad", contextLength: 10 };
    const one = routeModel({
      enabled: true,
      models: [bad2, local, bad],
      requirements: req,
    });
    const two = routeModel({
      enabled: true,
      models: [bad, local, bad2],
      requirements: req,
    });
    expect(two).toEqual(one);
  });
});

describe("routing trace and explanation (issue #14)", () => {
  it("trace records model set version, overrides, candidates, cost and final", () => {
    const d = routeModel({
      enabled: true,
      models: [cloud, local],
      pinnedModelId: "local-fast",
      defaultModelId: "cloud-strong",
      requirements: req,
    });
    expect(d.trace.traceVersion).toBe(1);
    expect(d.trace.policyVersion).toBe(1);
    expect(d.trace.modelSetVersion).toMatch(/^v1-[0-9a-f]{8}$/);
    expect(d.trace.overrides).toEqual({
      pinnedModelId: "local-fast",
      defaultModelId: "cloud-strong",
    });
    expect(d.trace.candidateIds).toEqual(["cloud-strong", "local-fast"]);
    expect(d.trace.candidates[0]).toMatchObject({
      id: "cloud-strong",
      tier: "strong",
      origin: "cloud",
      toolUse: true,
      imageInput: true,
      costClass: "paid-cloud",
      pricing: { source: "provider" },
    });
    expect(d.trace.candidates[0].estimatedCost).toBeCloseTo(0.027);
    expect(d.trace.final).toMatchObject({
      status: "selected",
      source: "pinned",
      modelId: "local-fast",
      costClass: "free-local",
    });
    expect(d.trace.requirements).toEqual(req);
    expect(d.trace.truncatedCandidates).toBe(0);
  });

  it("model set version changes when capability metadata changes", () => {
    const a = routeModel({ enabled: true, models: [local], requirements: req });
    const b = routeModel({
      enabled: true,
      models: [{ ...local, contextLength: 65536 }],
      requirements: req,
    });
    expect(b.trace.modelSetVersion).not.toBe(a.trace.modelSetVersion);
  });

  it("trace reproduces the decision without credentials", () => {
    const withSecret = {
      ...cloud,
      apiKey: "secret-value",
      apiBase: "https://api.example.com",
    } as RoutableModel;
    const d = routeModel({
      enabled: true,
      models: [local, withSecret],
      requirements: { ...req, preferredTier: "strong", cloudApproved: true },
    });
    const serialized = JSON.stringify(d.trace);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("api.example.com");
    const replayed = replayRoutingTrace(d.trace);
    expect(replayed.status).toBe(d.status);
    expect(replayed.modelId).toBe(d.modelId);
    expect(replayed.source).toBe(d.source);
    expect(replayed.excluded).toEqual(d.excluded);
    expect(replayed.trace.modelSetVersion).toBe(d.trace.modelSetVersion);
  });

  it("explanation names selected model and exclusion reasons", () => {
    const textOnly: RoutableModel = {
      id: "text-only",
      origin: "local",
      contextLength: 32768,
      capabilities: { toolUse: false },
    };
    const d = routeModel({
      enabled: true,
      models: [textOnly, local],
      requirements: req,
    });
    const explanation = explainRoutingDecision(d);
    expect(explanation).toContain("selected local-fast");
    expect(explanation).toContain("text-only");
    expect(explanation).toContain("tool-use capability missing or unknown");
    expect(explanation.length).toBeLessThanOrEqual(600);
    const none = routeModel({
      enabled: true,
      models: [textOnly],
      requirements: req,
    });
    expect(explainRoutingDecision(none)).toContain("no eligible model");
    expect(explainRoutingDecision(none)).toContain("text-only");
  });

  it("trace is bounded for large model sets and replay refuses truncation", () => {
    const many: RoutableModel[] = Array.from(
      { length: MAX_TRACE_CANDIDATES + 5 },
      (_, i) => ({ ...local, id: `model-${String(i).padStart(2, "0")}` }),
    );
    const d = routeModel({ enabled: true, models: many, requirements: req });
    expect(d.trace.candidates).toHaveLength(MAX_TRACE_CANDIDATES);
    expect(d.trace.truncatedCandidates).toBe(5);
    expect(() => replayRoutingTrace(d.trace)).toThrow(/truncated/);
  });

  it("denied cloud approval is recorded in the trace", () => {
    const d = routeModel({
      enabled: true,
      models: [local, cloud],
      requirements: {
        ...req,
        preferredTier: "strong",
        cloudApproval: "denied",
      },
    });
    expect(d.modelId).toBe("local-fast");
    expect(d.trace.approvalState).toBe("denied");
    expect(d.trace.excluded[0].reasons).toContain("cloud approval denied");
  });
});

describe("planner executor packet and accounting", () => {
  const planner: RoleModelIdentity = {
    role: "planner",
    sessionId: "planner-session",
    modelId: "planner-model",
    origin: "local",
    contextLength: 65536,
    toolUse: true,
    healthy: true,
    pricing: { inputPerMillion: 1, outputPerMillion: 2 },
  };
  const executor: RoleModelIdentity = {
    role: "executor",
    sessionId: "executor-session",
    modelId: "executor-model",
    origin: "local",
    contextLength: 65536,
    toolUse: true,
    imageInput: true,
    healthy: true,
  };
  const packetInput = (model: RoleModelIdentity) =>
    ({
      ledger: { runId: "run-1", planId: "plan-hash", planVersion: 2 },
      approvedObjective: "Approved objective",
      task: {
        id: "a",
        objective: "Do the approved task",
        filesInScope: ["src/a.ts"],
        acceptanceCriteria: ["tests pass"],
        requiredCapabilities: ["read_file"],
        dependencies: [],
      },
      architectureDecisions: ["reuse existing routing"],
      constraints: ["no scope expansion"],
      dependencyArtifacts: [],
      executor: model,
      conversationHistory: [{ role: "user", content: "secret inventory" }],
      fullInventory: ["every file"],
    }) as never;

  it("packet contains only approved scope, never planner history or inventory", () => {
    const packet = buildExecutorPacket(packetInput(executor));
    expect(packet.ledger).toEqual({
      runId: "run-1",
      planId: "plan-hash",
      planVersion: 2,
    });
    expect(JSON.stringify(packet)).not.toContain("secret inventory");
    expect(JSON.stringify(packet)).not.toContain("fullInventory");
    expect(packet.modelContext.effectiveContextTokens).toBe(65536);
  });

  it("changing executor model does not change approved task scope", () => {
    const first = buildExecutorPacket(packetInput(executor));
    const second = buildExecutorPacket(
      packetInput({
        ...executor,
        sessionId: "other-session",
        modelId: "other-model",
        contextLength: 32768,
      }),
    );
    expect(second.scopeHash).toBe(first.scopeHash);
    expect(second.approvedObjective).toBe(first.approvedObjective);
    expect(second.task).toEqual(first.task);
    expect(second.architectureDecisions).toEqual(first.architectureDecisions);
    expect(second.constraints).toEqual(first.constraints);
    expect(second.modelContext.executorModelId).toBe("other-model");
  });

  it("capability checks fail closed on tools, vision, health, floor, and measured capacity", () => {
    expect(() =>
      assertExecutorCapability(
        { ...executor, toolUse: undefined },
        { requiresTools: true },
      ),
    ).toThrow(/tool-use capability/);
    expect(() =>
      assertExecutorCapability(
        { ...executor, imageInput: false },
        { requiresVision: true },
      ),
    ).toThrow(/image-input capability/);
    expect(() =>
      assertExecutorCapability({ ...executor, healthy: undefined }),
    ).toThrow(/health is not confirmed/);
    expect(() =>
      assertExecutorCapability({ ...executor, contextLength: 8192 }),
    ).toThrow(/below required 32768/);
    expect(() =>
      assertExecutorCapability(executor, { measuredCapacityTokens: 16384 }),
    ).toThrow(/measured capacity|below required/);
    expect(
      assertExecutorCapability(executor, { measuredCapacityTokens: 40000 }),
    ).toBe(40000);
  });

  it("rejects unverified dependency artifacts and escaping files", () => {
    const input = packetInput(executor) as Record<string, unknown>;
    expect(() =>
      buildExecutorPacket({
        ...(input as object),
        dependencyArtifacts: [
          {
            taskId: "dep",
            summary: "done",
            evidence: [{ observation: "maybe", verified: false }],
          },
        ],
      } as never),
    ).toThrow(/must be verified/);
    expect(() =>
      buildExecutorPacket({
        ...(input as object),
        task: {
          ...(input.task as object),
          filesInScope: ["../outside.ts"],
        },
      } as never),
    ).toThrow(/workspace relative/);
  });

  it("token and cost accounting stay separate per role and session", () => {
    const accounting = createRoleAccounting(planner, executor, {
      inputTokens: 1000000,
      outputTokens: 500000,
    });
    expect(accounting.planner.usage.costUsd).toBe(2);
    expect(accounting.executor.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(accounting.executor.usage.costUsd).toBeUndefined();
    const next = recordRoleUsage(accounting, executor, {
      inputTokens: 10,
      outputTokens: 5,
      toolCalls: 1,
    });
    expect(next.planner).toEqual(accounting.planner);
    expect(next.executor.usage.inputTokens).toBe(10);
    expect(next.executor.usage.costUsd).toBeUndefined();
    expect(() =>
      recordRoleUsage(accounting, { ...executor, sessionId: "wrong" }, {}),
    ).toThrow(/identity mismatch/);
    expect(() =>
      createRoleAccounting(planner, { ...executor, sessionId: planner.sessionId }),
    ).toThrow(/distinct/);
  });
});

describe("review fixes stage4 packet", () => {
  it("uses SHA-256 scope hash and deep immutable packet", () => {
    const packet = buildExecutorPacket({
      ledger: { runId: "run-1", planId: "plan-hash", planVersion: 1 },
      approvedObjective: "Approved",
      task: { id: "a", objective: "Do", filesInScope: ["src/a.ts"], acceptanceCriteria: ["ok"], requiredCapabilities: ["read_file"], dependencies: [] },
      architectureDecisions: ["reuse"], constraints: ["bounded"],
      dependencyArtifacts: [{ taskId: "dep", summary: "done", evidence: [{ path: "src/a.ts", line: 1, observation: "seen", verified: true }] }],
      executor: { role: "executor", sessionId: "exec-session", modelId: "exec-model", contextLength: 65536, toolUse: true, healthy: true },
    });
    expect(packet.scopeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.isFrozen(packet)).toBe(true);
    expect(Object.isFrozen(packet.task)).toBe(true);
    expect(Object.isFrozen(packet.task.filesInScope)).toBe(true);
    expect(Object.isFrozen(packet.dependencyArtifacts)).toBe(true);
    expect(Object.isFrozen(packet.dependencyArtifacts[0].evidence)).toBe(true);
    expect(Object.isFrozen(packet.ledger)).toBe(true);
    expect(Object.isFrozen(packet.modelContext)).toBe(true);
    expect(() => { (packet.task.filesInScope as string[]).push("src/evil.ts"); }).toThrow();
  });
});
