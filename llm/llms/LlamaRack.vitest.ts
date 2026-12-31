import { describe, expect, it, vi } from "vitest";

import LlamaRack from "./LlamaRack";

describe("LlamaRack provider", () => {
  it("registers as llamarack with the private-network default apiBase", () => {
    expect(LlamaRack.providerName).toBe("llamarack");
    expect(LlamaRack.defaultOptions.apiBase).toBe(
      "http://llamarack:8000/v1/",
    );
    expect(new LlamaRack({ model: "slug" }).supportsFim()).toBe(false);
  });

  it("uses routing contextPerSlot as the effective request context", () => {
    const llm = new LlamaRack({
      model: "slug",
      contextLength: 16384,
      routing: { parallelSlots: 4, contextPerSlot: 4096 },
    });
    expect(llm.configuredContextLength).toBe(16384);
    expect(llm.knownContextLength).toBe(4096);
    expect(llm.effectiveContextLength).toBe(4096);
    expect(llm.completionOptions.maxTokens).toBe(1024);
  });

  it("discovers Instance slugs from GET /v1/models with bearer auth", async () => {
    const llm = new LlamaRack({
      model: "placeholder-not-used",
      apiBase: "http://llamarack:8000/v1/",
      apiKey: "test-key",
    });
    const fetchSpy = vi
      .spyOn(llm, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({ data: [{ id: "lfm-small" }, { id: "qwen" }] }),
          { status: 200 },
        ),
      );
    await expect(llm.listModels()).resolves.toEqual(["lfm-small", "qwen"]);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe("http://llamarack:8000/v1/models");
    expect(JSON.stringify(init?.headers)).toContain("test-key");
  });
});
