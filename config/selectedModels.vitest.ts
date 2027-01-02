import { expect, it, vi } from "vitest";
import { ContinueConfig } from "..";
import {
  rectifySelectedModelsFromGlobalContext,
  withChatModel,
} from "./selectedModels";

const selections = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock("../util/GlobalContext", () => ({
  GlobalContext: class {
    get = selections.get;
    update = selections.update;
  },
}));

const local = { title: "Same name", model: "qwen" };
const remote = { ...local, origin: "ssh", originName: "gpu-box" };
const config = {
  modelsByRole: { chat: [local, remote] },
  selectedModelByRole: { chat: local, embed: "embedder" },
} as unknown as ContinueConfig;

it("uses the requested model without changing the user's selection", () => {
  const pinned = withChatModel(config, "ssh:gpu-box:qwen");
  expect(pinned.selectedModelByRole).toEqual({
    chat: remote,
    embed: "embedder",
  });
  expect(config.selectedModelByRole.chat).toBe(local);
});

it("keeps the selection when no model is requested", () => {
  expect(withChatModel(config, undefined)).toBe(config);
});

it("fails instead of switching when the model is gone", () => {
  expect(() => withChatModel(config, "Removed")).toThrow(
    'The model "Removed" is no longer configured.',
  );
});

it("does not bind an ambiguous legacy title to an unavailable SSH copy", () => {
  const sshDown = { ...remote, unavailable: true };
  selections.get.mockReturnValue({ desktop: { chat: "Same name" } });
  const result = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [sshDown, local],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBe(local);
});

it("keeps explicit SSH identity and uses the connected instance after activation", () => {
  const sshDown = { ...remote, unavailable: true };
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:qwen" } });
  const down = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local, sshDown],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(down.selectedModelByRole.chat).toBe(sshDown);
  const sshUp = { ...remote, apiBase: "http://127.0.0.1:23456/" };
  const up = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local, sshUp],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(up.selectedModelByRole.chat).toBe(sshUp);
  expect(up.selectedModelByRole.chat?.unavailable).toBeUndefined();
});

it("stale explicit SSH selection creates no placeholder when machine publishes zero models", () => {
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:qwen" } });
  selections.update.mockClear();
  const result = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBeNull();
  // Preference identity is preserved by not rewriting it to a local
  // fallback or a placeholder while the machine is disconnected.
  expect(selections.update).not.toHaveBeenCalled();
});

it("default selection prefers llama.cpp/LlamaRack over legacy Ollama, explicit stored wins", () => {
  const legacy = { title: "Legacy", model: "m1", providerName: "ollama", apiBase: "http://127.0.0.1:11434" };
  const preferred = { title: "Preferred", model: "m2", providerName: "llamarack", apiBase: "http://llamarack:8000/v1/" };
  const cfg = { modelsByRole: { chat: [legacy, preferred], autocomplete: [], apply: [], edit: [], embed: [], rerank: [] }, selectedModelByRole: {} } as unknown as ContinueConfig;
  selections.get.mockReturnValue({});
  expect(rectifySelectedModelsFromGlobalContext(cfg, "desktop").selectedModelByRole.chat).toBe(preferred);
  selections.get.mockReturnValue({ desktop: { chat: "Legacy" } });
  expect(rectifySelectedModelsFromGlobalContext(cfg, "desktop").selectedModelByRole.chat).toBe(legacy);
});

it("non-chat roles block silent legacy fallback when preferred is present but unavailable", () => {
  const legacy = { title: "Legacy embed", model: "e1", providerName: "ollama", apiBase: "http://127.0.0.1:11434" };
  const preferredDown = { title: "Preferred embed", model: "e2", providerName: "llamarack", apiBase: "http://llamarack:8000/v1/", unavailable: true };
  const roles = { chat: [], autocomplete: [legacy, preferredDown], apply: [], edit: [], embed: [legacy, preferredDown], rerank: [] };
  selections.get.mockReturnValue({});
  const result = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: roles, selectedModelByRole: {} } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.embed).toBe(preferredDown);
  expect(result.selectedModelByRole.autocomplete).toBe(preferredDown);
  selections.get.mockReturnValue({ desktop: { embed: "Legacy embed" } });
  const explicit = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: roles, selectedModelByRole: {} } as unknown as ContinueConfig,
    "desktop",
  );
  expect(explicit.selectedModelByRole.embed).toBe(legacy);
  selections.get.mockReturnValue({});
  const allowed = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: roles, selectedModelByRole: {}, experimental: { modelRouting: { allowLegacyProviderFallback: true } } } as unknown as ContinueConfig,
    "desktop",
  );
  expect(allowed.selectedModelByRole.embed).toBe(legacy);
});

it("migrates a legacy placeholder selection to the stable identity", () => {
  const migrated = { title: "Example 1.2B Instruct Q4_K_M CUDA0 32K", model: "example-1-2b", origin: "ssh", originName: "gpu-box", modelIdentity: { id: "model:v1:llamarack:ssh:gpu-box:example-1-2b", upstreamId: "example-1-2b", displayName: "Example 1.2B Instruct Q4_K_M CUDA0 32K", publishable: true, legacyAliases: ["fleet-a", "fleet-a (gpu-box)", "ssh:gpu-box:fleet-a"], metadata: {} } };
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:fleet-a" } });
  selections.update.mockClear();
  const result = rectifySelectedModelsFromGlobalContext({ modelsByRole: { chat: [migrated], autocomplete: [], apply: [], edit: [], embed: [], rerank: [] }, selectedModelByRole: {} } as unknown as ContinueConfig, "desktop");
  expect(result.selectedModelByRole.chat).toBe(migrated);
  expect(selections.update).toHaveBeenCalledWith("selectedModelsByProfileId", expect.objectContaining({ desktop: expect.objectContaining({ chat: migrated.modelIdentity.id }) }));
});

it("migrates fleet-b selection to replica 2 by ordinal when no legacy ids are reported", () => {
  const r1 = { title: "Example CUDA0 32K replica 1", model: "example-ctx32768-p1-cuda0-r1", origin: "ssh", originName: "gpu-box", modelIdentity: { id: "model:v1:llamarack:ssh:gpu-box:example-r1", upstreamId: "example-ctx32768-p1-cuda0-r1", displayName: "Example CUDA0 32K replica 1", publishable: true, legacyAliases: [], metadata: { slot: "replica 1" } } };
  const r2 = { ...r1, title: "Example CUDA0 32K replica 2", model: "example-ctx32768-p1-cuda0-r2", modelIdentity: { ...r1.modelIdentity, id: "model:v1:llamarack:ssh:gpu-box:example-r2", upstreamId: "example-ctx32768-p1-cuda0-r2", displayName: "Example CUDA0 32K replica 2", metadata: { slot: "replica 2" } } };
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:fleet-b" } });
  const result = rectifySelectedModelsFromGlobalContext({ modelsByRole: { chat: [r1, r2], autocomplete: [], apply: [], edit: [], embed: [], rerank: [] }, selectedModelByRole: {} } as unknown as ContinueConfig, "desktop");
  expect(result.selectedModelByRole.chat).toBe(r2);
});

it("never routes to legacy Ollama by default, explicit fallback opt-in only", () => {
  const legacy = { title: "Legacy", model: "m1", providerName: "ollama", apiBase: "http://127.0.0.1:11434" };
  const roles = { chat: [legacy], autocomplete: [], apply: [], edit: [], embed: [legacy], rerank: [] };
  vi.stubEnv("AKHO_LEGACY_OLLAMA", "");
  selections.get.mockReturnValue({});
  selections.update.mockClear();
  const result = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: roles, selectedModelByRole: {} } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBeNull();
  expect(result.selectedModelByRole.embed).toBeNull();
  const allowed = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: roles, selectedModelByRole: {}, experimental: { modelRouting: { allowLegacyProviderFallback: true } } } as unknown as ContinueConfig,
    "desktop",
  );
  expect(allowed.selectedModelByRole.chat).toBe(legacy);
  vi.stubEnv("AKHO_LEGACY_OLLAMA", "1");
  try {
    const envAllowed = rectifySelectedModelsFromGlobalContext(
      { modelsByRole: roles, selectedModelByRole: {} } as unknown as ContinueConfig,
      "desktop",
    );
    expect(envAllowed.selectedModelByRole.chat).toBe(legacy);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("generic local alias does not route arbitrarily and persisted selection migrates to stable identity", () => {
  const legacy = { title: "Legacy", model: "m1", providerName: "ollama", apiBase: "http://127.0.0.1:11434" };
  const preferred = {
    title: "Example 1.2B Q4_K_M CUDA0 32K",
    model: "example-1-2b",
    providerName: "llamarack",
    origin: "local",
    modelIdentity: {
      id: "model:v2:local-endpoint:instance-1",
      upstreamId: "example-1-2b",
      displayName: "Example 1.2B Q4_K_M CUDA0 32K",
      publishable: true,
      legacyAliases: ["example-1-2b"],
      metadata: { instanceId: "instance-1" },
    },
  };
  expect(() => withChatModel(
    { modelsByRole: { chat: [legacy, preferred] }, selectedModelByRole: { chat: legacy } } as unknown as ContinueConfig,
    "Local-OpenAI",
  )).toThrow(/no longer configured/);
  selections.get.mockReturnValue({ desktop: { chat: "Local-OpenAI" } });
  selections.update.mockClear();
  const result = rectifySelectedModelsFromGlobalContext(
    { modelsByRole: { chat: [legacy, preferred], autocomplete: [], apply: [], edit: [], embed: [], rerank: [] }, selectedModelByRole: {} } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBe(preferred);
  expect(selections.update).toHaveBeenCalledWith(
    "selectedModelsByProfileId",
    expect.objectContaining({ desktop: expect.objectContaining({ chat: preferred.modelIdentity.id }) }),
  );
});
