import { describe, expect, it } from "vitest";

import { setupLocalConfig } from "./onboarding";

const base = { name: "x", version: "1.0.0", schema: "v1", models: [] } as never;

describe("setupLocalConfig", () => {
  it("defaults to LlamaRack AUTODETECT with no stored model name", () => {
    const models = setupLocalConfig(base).models ?? [];
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      name: "LlamaRack",
      provider: "llamarack",
      model: "AUTODETECT",
    });
  });

  it("selected discovered models use llamarack by default", () => {
    const models =
      setupLocalConfig(base, { chat: "discovered-a", embed: "discovered-b" })
        .models ?? [];
    expect(models.map((m) => "provider" in m && m.provider)).toEqual([
      "llamarack",
      "llamarack",
    ]);
  });

  it("explicit legacy flag or provider preserves Ollama", () => {
    for (const input of [
      { chat: "m", legacy: true },
      { chat: "m", provider: "ollama" },
    ]) {
      const models = setupLocalConfig(base, input).models ?? [];
      expect(models[0]).toMatchObject({ provider: "ollama", model: "m" });
    }
    const autodetect =
      setupLocalConfig(base, { legacy: true }).models ?? [];
    expect(autodetect[0]).toMatchObject({
      name: "Ollama",
      provider: "ollama",
      model: "AUTODETECT",
    });
    const viaPayload = setupLocalConfig(base, undefined, "ollama").models ?? [];
    expect(viaPayload[0]).toMatchObject({ provider: "ollama" });
  });

  it("explicit llama.cpp provider is preserved", () => {
    const models =
      setupLocalConfig(base, { chat: "m", provider: "llama.cpp" }).models ??
      [];
    expect(models[0]).toMatchObject({ provider: "llama.cpp" });
  });
});
