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
