import { describe, expect, it, vi } from "vitest";
import { LLMConfigurationStatuses } from "../internal/llm/constants";
import { RoutingRequirements } from "../internal/llm/modelRouter";

import { ContinueConfig, ILLM } from "..";
import { modelSelectionKey } from "../internal/llm/modelSelection";
import { snapshotProviderModels } from "../internal/subagents/multiMachineInference";

import {
  cloudApprovalPrompt,
  reportRoutingSelection,
  routingRequirementsForChat,
  selectRoutedChatConfig,
  selectPlannerExecutorRouting,
  selectRoutedChatConfigWithApproval,
  toRoutableModel,
} from "./chatModelRouting";

function fakeModel(overrides: Record<string, unknown> = {}): ILLM {
  return {
    title: "Local A",
    model: "model-a",
    providerName: "openai",
    apiBase: "http://127.0.0.1:11434/",
    contextLength: 32768,
    capabilities: { tools: true, uploadImage: true },
    getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
    ...overrides,
  } as unknown as ILLM;
}

function fakeConfig(
  models: ILLM[],
  options: {
    routing?: boolean;
    trace?: boolean;
    selected?: ILLM | null;
    policy?: Record<string, unknown>;
  } = {},
): ContinueConfig {
  return {
    modelsByRole: { chat: models },
    selectedModelByRole: {
      chat: options.selected === undefined ? models[0] : options.selected,
    },
    experimental: options.routing
      ? {
          enableModelRouting: true,
          enableModelRoutingTrace: options.trace,
          modelRouting: options.policy,
        }
      : {},
  } as unknown as ContinueConfig;
}

const plainRequirements: RoutingRequirements = {
  estimatedInputTokens: 100,
  outputReserveTokens: 100,
};
const toolRequirements: RoutingRequirements = {
  ...plainRequirements,
  requiresTools: true,
};

describe("toRoutableModel", () => {
  it("maps identity, origin, context, capabilities and health from metadata", () => {
    expect(toRoutableModel(fakeModel())).toEqual({
      id: "Local A",
      origin: "local",
      contextLength: 32768,
      capabilities: { toolUse: true, imageInput: true },
      healthy: true,
      providerRank: 1,
    });
    expect(
      toRoutableModel(
        fakeModel({ origin: "ssh", originName: "gpu-box", model: "m" }),
      ).id,
    ).toBe("ssh:gpu-box:m");
    expect(
      toRoutableModel(fakeModel({ origin: "ssh", originName: "gpu-box" }))
        .origin,
    ).toBe("ssh");
    expect(
      toRoutableModel(fakeModel({ apiBase: "https://api.openai.com/v1" }))
        .origin,
    ).toBe("cloud");
    expect(
      toRoutableModel(
        fakeModel({
          providerName: "custom-openai-compatible",
          apiBase: "https://self-hosted.example.test/v1",
        }),
      ).origin,
    ).toBe("remote");
    expect(
      toRoutableModel(
        fakeModel({
          providerName: "openai",
          apiBase: "https://api.openai.com/v1",
        }),
      ).origin,
    ).toBe("cloud");
    expect(
      toRoutableModel(
        fakeModel({
          providerName: "custom-provider",
          apiBase: undefined,
        }),
      ).origin,
    ).toBe("unknown");
    expect(
      toRoutableModel(
        fakeModel({
          providerName: "custom-provider",
          apiBase: "not a url",
        }),
      ).origin,
    ).toBe("unknown");
  });

  it("treats SSH without a live registry endpoint as ineligible", () => {
    const ssh = fakeModel({
      title: "Remote",
      model: "remote-live",
      origin: "ssh",
      originName: "gpu-box",
    });
    snapshotProviderModels([]);
    expect(toRoutableModel(ssh).healthy).toBe(false);
    snapshotProviderModels([ssh] as never[], undefined, Date.now(), (model) =>
      modelSelectionKey(model as never),
    );
    expect(toRoutableModel(ssh).healthy).toBe(true);
    snapshotProviderModels(
      [ssh] as never[],
      undefined,
      Date.now() - 120_000,
      (model) => modelSelectionKey(model as never),
    );
    expect(toRoutableModel(ssh).healthy).toBe(true);
    snapshotProviderModels([]);
    expect(toRoutableModel(ssh).healthy).toBe(false);
  });

  it("treats missing or failed configuration health checks as ineligible", () => {
    const missingStatus = fakeModel({
      getConfigurationStatus: undefined,
    });
    const throwingStatus = fakeModel({
      getConfigurationStatus: () => {
        throw new Error("status unavailable");
      },
    });

    expect(toRoutableModel(missingStatus).healthy).toBe(false);
    expect(toRoutableModel(throwingStatus).healthy).toBe(false);
  });

  it("keeps unknown capability and context metadata unknown", () => {
    const routable = toRoutableModel(
      fakeModel({
        title: "Vision Tool Model",
        capabilities: {},
        _contextLength: undefined,
        contextLength: 32768,
        getConfigurationStatus: () => LLMConfigurationStatuses.MISSING_API_KEY,
      }),
    );
    expect(routable.capabilities).toEqual({
      toolUse: undefined,
      imageInput: undefined,
    });
    expect(routable.contextLength).toBeUndefined();
    expect(routable.healthy).toBe(false);
  });
});

describe("selectRoutedChatConfig flag off", () => {
  it("preserves existing selection exactly, even for ineligible models", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false },
    });
    const config = fakeConfig([textOnly]);
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config).toBe(config);
    expect(result.decision).toBeUndefined();
  });

  it("keeps pinned precedence and the legacy missing model error", () => {
    const a = fakeModel();
    const b = fakeModel({ title: "Local B", model: "model-b" });
    const config = fakeConfig([a, b]);
    expect(
      selectRoutedChatConfig(config, "Local B", plainRequirements).config
        .selectedModelByRole.chat,
    ).toBe(b);
    expect(() =>
      selectRoutedChatConfig(config, "Removed", plainRequirements),
    ).toThrow('The model "Removed" is no longer configured.');
  });
});

describe("selectRoutedChatConfig flag on", () => {
  it("automatic routing changes the model that actually executes", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false, uploadImage: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "model-b" });
    const config = fakeConfig([textOnly, toolModel], { routing: true });
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(toolModel);
    expect(result.decision?.source).toBe("automatic");
    expect(result.decision?.excluded).toEqual([
      { id: "Text Only", reasons: ["tool-use capability missing or unknown"] },
    ]);
    expect(config.selectedModelByRole.chat).toBe(textOnly);
  });

  it("pinned selection retains precedence over automatic routing", () => {
    const a = fakeModel();
    const b = fakeModel({ title: "Local B", model: "model-b" });
    const config = fakeConfig([a, b], { routing: true });
    const result = selectRoutedChatConfig(config, "Local B", toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(b);
    expect(result.decision?.source).toBe("pinned");
  });

  it("pinned ineligible model fails closed instead of substituting", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "model-b" });
    const config = fakeConfig([textOnly, toolModel], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, "Text Only", toolRequirements),
    ).toThrow(/pinned model Text Only cannot meet requirements/);
  });

  it("missing pinned model fails instead of substituting", () => {
    const config = fakeConfig([fakeModel()], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, "Removed", plainRequirements),
    ).toThrow(/pinned model Removed is unavailable/);
  });

  it("one-model configuration is selected when eligible", () => {
    const only = fakeModel();
    const config = fakeConfig([only], { routing: true });
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(only);
  });

  it("missing context metadata fails closed in a one-model configuration", () => {
    const only = fakeModel({ _contextLength: undefined });
    const config = fakeConfig([only], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/context length missing or malformed/);
  });

  it("unknown vision metadata fails closed when images are required", () => {
    const unknownVision = fakeModel({ capabilities: { tools: true } });
    const config = fakeConfig([unknownVision], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, {
        ...plainRequirements,
        requiresVision: true,
      }),
    ).toThrow(/image-input capability missing or unknown/);
  });

  it("cloud automatic selection requires approval before use", () => {
    const cloud = fakeModel({ apiBase: "https://api.openai.com/v1" });
    const config = fakeConfig([cloud], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/approval required before use/);
  });

  it("no configured models is an actionable error", () => {
    const config = fakeConfig([], { routing: true, selected: null });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/no eligible model/);
  });
});

describe("routingRequirementsForChat", () => {
  it("derives tool, vision and token requirements from the request", () => {
    const requirements = routingRequirementsForChat({
      messages: [
        { role: "user", content: "hello" },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "imageUrl", imageUrl: { url: "data:image/png;base64,x" } },
          ],
        },
      ] as never,
      tools: [{ type: "function", function: { name: "read_file" } }],
      maxTokens: 512,
    });
    expect(requirements.requiresTools).toBe(true);
    expect(requirements.requiresVision).toBe(true);
    expect(requirements.outputReserveTokens).toBe(512);
    expect(requirements.estimatedInputTokens).toBeGreaterThan(1024);
  });
});

describe("routing policy, budgets and cloud approval", () => {
  const cloudModel = () =>
    fakeModel({
      title: "Cloud Strong",
      model: "cloud-model",
      apiBase: "https://api.openai.com/v1",
      contextLength: 200000,
      routing: {
        tier: "strong",
        pricing: {
          inputPerMillion: 3,
          outputPerMillion: 15,
          source: "config",
          asOf: "2026-12-01",
        },
      },
    });

  it("maps tier and pricing only from explicit routing metadata", () => {
    const routable = toRoutableModel(cloudModel());
    expect(routable.tier).toBe("strong");
    expect(routable.pricing?.source).toBe("config");
    expect(toRoutableModel(fakeModel()).tier).toBeUndefined();
    expect(toRoutableModel(fakeModel()).pricing).toBeUndefined();
  });

  it("configured budget cap excludes cloud model over cap", () => {
    const config = fakeConfig([cloudModel(), fakeModel()], {
      routing: true,
      policy: { preferredTier: "strong", maxCost: 0.0001 },
    });
    const result = selectRoutedChatConfig(config, undefined, plainRequirements);
    expect(result.config.selectedModelByRole.chat?.title).toBe("Local A");
    expect(result.decision?.excluded[0].reasons).toContain(
      "estimated cost exceeds cap",
    );
  });

  it("approval handler receives request and approval selects same model", async () => {
    const cloud = cloudModel();
    const config = fakeConfig([cloud], { routing: true });
    const seen: string[] = [];
    const result = await selectRoutedChatConfigWithApproval(
      config,
      undefined,
      plainRequirements,
      async (request) => {
        seen.push(cloudApprovalPrompt(request));
        return true;
      },
    );
    expect(result.config.selectedModelByRole.chat).toBe(cloud);
    expect(seen[0]).toContain("Cloud Strong");
    expect(seen[0]).toContain("origin cloud");
    expect(seen[0]).toContain("cost class paid-cloud");
    expect(seen[0]).toContain("from config as of 2026-12-01");
  });

  it("denial falls back to local, handler failure counts as denial", async () => {
    const local = fakeModel();
    const config = fakeConfig([cloudModel(), local], {
      routing: true,
      policy: { preferredTier: "strong" },
    });
    for (const handler of [
      async () => false,
      async () => {
        throw new Error("timeout");
      },
    ]) {
      const result = await selectRoutedChatConfigWithApproval(
        config,
        undefined,
        plainRequirements,
        handler,
      );
      expect(result.config.selectedModelByRole.chat).toBe(local);
    }
  });

  it("remote self-hosted OpenAI-compatible models require explicit approval and deny safely", async () => {
    const remote = fakeModel({
      title: "Self-hosted server",
      model: "remote-model",
      providerName: "openai",
      apiBase: "https://models.gpu-host.example/v1",
      contextLength: 65536,
      routing: { tier: "strong" },
    });
    const local = fakeModel({
      title: "Local fallback",
      model: "local-model",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      routing: { tier: "fast" },
    });
    const config = fakeConfig([remote, local], {
      routing: true,
      policy: { preferredTier: "strong" },
    });
    const requests: string[] = [];
    const result = await selectRoutedChatConfigWithApproval(
      config,
      undefined,
      plainRequirements,
      async (request) => {
        requests.push(cloudApprovalPrompt(request));
        expect(request.modelId).toBe("Self-hosted server");
        expect(request.origin).toBe("remote");
        expect(request.costClass).toBe("unknown");
        return false;
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("origin remote");
    expect(requests[0]).toContain("cost class unknown");
    expect(requests[0]).toContain("Cost is unknown");
    expect(result.config.selectedModelByRole.chat).toBe(local);
    expect(result.decision?.trace.approvalState).toBe("denied");
    expect(result.decision?.excluded).toEqual([
      {
        id: "Self-hosted server",
        reasons: ["cloud approval denied"],
      },
    ]);
  });

  it("denial with no local fallback blocks with reason", async () => {
    const config = fakeConfig([cloudModel()], { routing: true });
    await expect(
      selectRoutedChatConfigWithApproval(
        config,
        undefined,
        plainRequirements,
        async () => false,
      ),
    ).rejects.toThrow(/cloud approval denied/);
  });

  it("invalid output reserve fails closed", () => {
    const requirements = routingRequirementsForChat({
      messages: [{ role: "user", content: "hi" }] as never,
      maxTokens: Number.NaN,
    });
    const config = fakeConfig([fakeModel()], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, requirements),
    ).toThrow(/token estimate invalid/);
  });
});

describe("routing trace and explanation (issue #14)", () => {
  it("flag off: no trace, no explanation, selection unchanged", () => {
    const a = fakeModel();
    const result = selectRoutedChatConfig(
      fakeConfig([a]),
      undefined,
      plainRequirements,
    );
    expect(result.trace).toBeUndefined();
    expect(result.explanation).toBeUndefined();
    expect(result.showExplanation).toBeUndefined();
  });

  it("routing on: trace and explanation present, shown when model changes", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      model: "text-only",
      capabilities: { tools: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "tool" });
    const result = selectRoutedChatConfig(
      fakeConfig([textOnly, toolModel], { routing: true }),
      undefined,
      toolRequirements,
    );
    expect(result.config.selectedModelByRole.chat).toBe(toolModel);
    expect(result.trace?.final).toMatchObject({
      status: "selected",
      source: "automatic",
      modelId: "Tool Model",
    });
    expect(result.trace?.modelSetVersion).toMatch(/^v1-/);
    expect(result.explanation).toContain("selected Tool Model");
    expect(result.explanation).toContain("Text Only");
    expect(result.showExplanation).toBe(true);
  });

  it("pinned selection keeps explanation quiet", () => {
    const a = fakeModel();
    const b = fakeModel({ title: "Local B", model: "model-b" });
    const result = selectRoutedChatConfig(
      fakeConfig([a, b], { routing: true }),
      "Local B",
      plainRequirements,
    );
    expect(result.explanation).toContain("kept pinned Local B");
    expect(result.showExplanation).toBe(false);
  });

  it("trace flag off suppresses trace and explanation, selection same", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      model: "text-only",
      capabilities: { tools: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "tool" });
    const withTrace = selectRoutedChatConfig(
      fakeConfig([textOnly, toolModel], { routing: true }),
      undefined,
      toolRequirements,
    );
    const withoutTrace = selectRoutedChatConfig(
      fakeConfig([textOnly, toolModel], { routing: true, trace: false }),
      undefined,
      toolRequirements,
    );
    expect(withoutTrace.config.selectedModelByRole.chat).toBe(
      withTrace.config.selectedModelByRole.chat,
    );
    expect(withoutTrace.trace).toBeUndefined();
    expect(withoutTrace.explanation).toBeUndefined();
    expect(withoutTrace.showExplanation).toBe(false);
  });

  it("no eligible model error explains exclusions", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false },
    });
    expect(() =>
      selectRoutedChatConfig(
        fakeConfig([textOnly], { routing: true }),
        undefined,
        toolRequirements,
      ),
    ).toThrow(/Text Only.*tool-use capability/);
  });

  it("report logs bounded trace and toasts only when explanation shown", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      model: "text-only",
      capabilities: { tools: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "tool" });
    const selection = selectRoutedChatConfig(
      fakeConfig([textOnly, toolModel], { routing: true }),
      undefined,
      toolRequirements,
    );
    const showToast = vi.fn(async () => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      reportRoutingSelection(selection, { showToast } as never);
      expect(info).toHaveBeenCalledOnce();
      expect(String(info.mock.calls[0][0])).toContain("[model-routing]");
      expect(String(info.mock.calls[0][0])).not.toContain("apiKey");
      expect(showToast).toHaveBeenCalledWith(
        "info",
        expect.stringContaining("selected Tool Model"),
      );
      showToast.mockClear();
      info.mockClear();
      const quiet = selectRoutedChatConfig(
        fakeConfig([toolModel], { routing: true }),
        "Tool Model",
        plainRequirements,
      );
      reportRoutingSelection(quiet, { showToast } as never);
      expect(info).toHaveBeenCalledOnce();
      expect(showToast).not.toHaveBeenCalled();
      info.mockClear();
      reportRoutingSelection(
        selectRoutedChatConfig(
          fakeConfig([toolModel]),
          undefined,
          plainRequirements,
        ),
        { showToast } as never,
      );
      expect(info).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });
});

describe("planner executor routing", () => {
  const plannerModel = () =>
    fakeModel({
      title: "Planner Model",
      model: "planner",
      contextLength: 65536,
      routing: {
        tier: "strong",
        pricing: { inputPerMillion: 1, outputPerMillion: 2 },
      },
    });
  const executorModel = () =>
    fakeModel({
      title: "Executor Model",
      model: "executor",
      contextLength: 65536,
      routing: { tier: "fast" },
    });
  const roleInput = (overrides: Record<string, unknown> = {}) => ({
    plannerSessionId: "planner-session",
    executorSessionId: "executor-session",
    plannerPinnedModelKey: "Planner Model",
    executorPinnedModelKey: "Executor Model",
    plannerRequirements: plainRequirements,
    executorRequirements: toolRequirements,
    plannerUsage: { inputTokens: 1000000, outputTokens: 0 },
    ...overrides,
  });

  it("selects separate planner and executor identities through existing routing", () => {
    const routing = selectPlannerExecutorRouting(
      fakeConfig([plannerModel(), executorModel()], { routing: true }),
      roleInput(),
    );
    expect(routing.planner).toMatchObject({
      role: "planner",
      sessionId: "planner-session",
      modelId: "Planner Model",
      source: "pinned",
    });
    expect(routing.executor).toMatchObject({
      role: "executor",
      sessionId: "executor-session",
      modelId: "Executor Model",
      source: "pinned",
    });
    expect(routing.accounting.planner.usage.costUsd).toBe(1);
    expect(routing.accounting.executor.usage.inputTokens).toBe(0);
    expect(routing.plannerConfig.selectedModelByRole.chat?.title).toBe(
      "Planner Model",
    );
    expect(routing.executorConfig.selectedModelByRole.chat?.title).toBe(
      "Executor Model",
    );
  });

  it("user pinned executor wins, automatic fallback is explicit only", () => {
    const config = fakeConfig([plannerModel(), executorModel()], {
      routing: true,
    });
    expect(() =>
      selectPlannerExecutorRouting(
        config,
        roleInput({ executorPinnedModelKey: "Missing Model" }),
      ),
    ).toThrow(/unavailable|no substitute/);
    const fallback = selectPlannerExecutorRouting(
      config,
      roleInput({
        executorPinnedModelKey: "Missing Model",
        fallback: "automatic",
      }),
    );
    expect(fallback.executor.fallbackFromModelId).toBe("Missing Model");
    expect(fallback.executor.modelId).not.toBe("Missing Model");
    expect(fallback.executor.source).toBe("automatic");
  });

  it("executor capability and measured capacity fail closed before dispatch", () => {
    const small = fakeModel({
      title: "Small Executor",
      model: "small",
      contextLength: 8192,
    });
    expect(() =>
      selectPlannerExecutorRouting(
        fakeConfig([plannerModel(), small], { routing: true }),
        roleInput({ executorPinnedModelKey: "Small Executor" }),
      ),
    ).toThrow(/context|capability|requirements/);
    expect(() =>
      selectPlannerExecutorRouting(
        fakeConfig([plannerModel(), executorModel()], { routing: true }),
        roleInput({ measuredCapacityTokens: { executor: 16384 } }),
      ),
    ).toThrow(/measured capacity.*below required 32768/);
    const textOnly = fakeModel({
      title: "Text Executor",
      model: "text",
      contextLength: 65536,
      capabilities: { tools: false },
    });
    expect(() =>
      selectPlannerExecutorRouting(
        fakeConfig([plannerModel(), textOnly], { routing: true }),
        roleInput({ executorPinnedModelKey: "Text Executor" }),
      ),
    ).toThrow(/tool-use/);
  });

  it("same session for both roles is rejected", () => {
    expect(() =>
      selectPlannerExecutorRouting(
        fakeConfig([plannerModel(), executorModel()], { routing: true }),
        roleInput({ executorSessionId: "planner-session" }),
      ),
    ).toThrow(/distinct/);
  });
});

describe("review fixes stage4 fallback classification", () => {
  it("does not fall back on malformed pinned model metadata", () => {
    const planner = fakeModel({ title: "Planner Model", model: "planner", contextLength: 65536, routing: { tier: "strong" } });
    const malformed = fakeModel({ title: "Malformed Executor", model: "bad", contextLength: 65536, routing: { tier: "bogus" } });
    const good = fakeModel({ title: "Executor Model", model: "executor", contextLength: 65536, routing: { tier: "fast" } });
    expect(() => selectPlannerExecutorRouting(
      fakeConfig([planner, malformed, good], { routing: true }),
      {
        plannerSessionId: "planner-session", executorSessionId: "executor-session",
        plannerPinnedModelKey: "Planner Model", executorPinnedModelKey: "Malformed Executor",
        plannerRequirements: plainRequirements, executorRequirements: toolRequirements,
        fallback: "automatic",
      },
    )).toThrow(/malformed/);
  });
});

describe("review2 production planner invocation", () => {
  it("invokes planner config in its own session and keeps executor config separate", async () => {
    const plannerCalls: unknown[] = [];
    const executorCalls: unknown[] = [];
    const planner = fakeModel({
      title: "Planner Model", model: "planner", contextLength: 65536,
      routing: { tier: "strong" },
      streamChat: async function* (messages: unknown, _signal: unknown, options: unknown) {
        plannerCalls.push({ messages, options });
        yield { role: "assistant", content: '{"architectureDecisions":["keep scope"],"constraints":["read only"]}', usage: { promptTokens: 10, completionTokens: 5 } };
      },
    });
    const executor = fakeModel({
      title: "Executor Model", model: "executor", contextLength: 65536,
      routing: { tier: "fast" },
      streamChat: async function* () { executorCalls.push(1); yield { role: "assistant", content: "no" }; },
    });
    const { invokePlannerConfig, selectPlannerExecutorRoutingWithApproval } = await import("./chatModelRouting");
    const routing = await selectPlannerExecutorRoutingWithApproval(
      fakeConfig([planner, executor], { routing: true }),
      {
        plannerSessionId: "planner-session", executorSessionId: "executor-session",
        plannerPinnedModelKey: "Planner Model", executorPinnedModelKey: "Executor Model",
        plannerRequirements: plainRequirements, executorRequirements: toolRequirements,
      },
      async () => false,
    );
    expect(routing.plannerConfig).not.toBe(routing.executorConfig);
    expect(routing.plannerConfig.selectedModelByRole.chat).toBe(planner);
    expect(routing.executorConfig.selectedModelByRole.chat).toBe(executor);
    const invoked = await invokePlannerConfig(routing, { prompt: "plan" });
    expect(invoked.architectureDecisions).toEqual(["keep scope"]);
    expect(invoked.constraints).toEqual(["read only"]);
    expect(invoked.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(plannerCalls).toHaveLength(1);
    expect((plannerCalls[0] as { options: { affinitySessionId: string } }).options.affinitySessionId).toBe("planner-session");
    expect(executorCalls).toHaveLength(0);
  });
});
