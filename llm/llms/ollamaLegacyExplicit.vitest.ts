import { afterEach, describe, expect, it, vi } from "vitest";

import Ollama, { ollamaApiBaseFromEnv } from "./Ollama";

afterEach(() => vi.unstubAllEnvs());

describe("Ollama legacy explicit endpoint", () => {
  it("has no implicit localhost default when env is absent", async () => {
    vi.stubEnv("OLLAMA_URL", "");
    vi.stubEnv("OLLAMA_HOST", "");
    expect(ollamaApiBaseFromEnv({})).toBeUndefined();
    const llm = new Ollama({ model: "m" });
    expect(llm.apiBase).toBeUndefined();
    await expect(llm.listModels()).rejects.toThrow(/legacy explicit only/);
  });

  it("env endpoint ignored unless AKHO_LEGACY_OLLAMA=1, config endpoint explicit", async () => {
    expect(ollamaApiBaseFromEnv({ OLLAMA_URL: "host:1234" })).toBeUndefined();
    expect(
      ollamaApiBaseFromEnv({ OLLAMA_HOST: "host:1234" }),
    ).toBeUndefined();
    expect(
      ollamaApiBaseFromEnv({ AKHO_LEGACY_OLLAMA: "0", OLLAMA_URL: "host:1234" }),
    ).toBeUndefined();
    expect(
      ollamaApiBaseFromEnv({ AKHO_LEGACY_OLLAMA: "1", OLLAMA_URL: "host:1234" }),
    ).toBe("http://host:1234/");
    vi.stubEnv("OLLAMA_URL", "http://legacy:9999");
    vi.stubEnv("AKHO_LEGACY_OLLAMA", "");
    expect(new Ollama({ model: "m" }).apiBase).toBeUndefined();
    await expect(new Ollama({ model: "m" }).listModels()).rejects.toThrow(
      /legacy explicit only/,
    );
    vi.stubEnv("AKHO_LEGACY_OLLAMA", "1");
    expect(new Ollama({ model: "m" }).apiBase).toBe("http://legacy:9999/");
    expect(
      new Ollama({ model: "m", apiBase: "http://explicit:7777" }).apiBase,
    ).toBe("http://explicit:7777/");
  });
});
