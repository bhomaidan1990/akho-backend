import { afterEach, describe, expect, it, vi } from "vitest";

import LlamaRack, { llamarackApiBaseFromEnv } from "./LlamaRack";

afterEach(() => vi.unstubAllEnvs());

describe("LlamaRack provider", () => {
  it("registers as llamarack with the private-network default apiBase", () => {
    expect(LlamaRack.providerName).toBe("llamarack");
    expect(LlamaRack.defaultOptions.apiBase).toBe("http://llamarack:8000/v1/");
    expect(new LlamaRack({ model: "slug" }).supportsFim()).toBe(false);
  });

  it("consumes AKHO_LLAMARACK_URL and scopes the secret-env key to it", () => {
    expect(llamarackApiBaseFromEnv({})).toBe("http://llamarack:8000/v1/");
    expect(
      llamarackApiBaseFromEnv({ AKHO_LLAMARACK_URL: "http://rack:9000" }),
    ).toBe("http://rack:9000/v1/");
    expect(
      llamarackApiBaseFromEnv({ AKHO_LLAMARACK_URL: "rack:9000/v1" }),
    ).toBe("http://rack:9000/v1/");
    vi.stubEnv("AKHO_LLAMARACK_URL", "http://rack:9000");
    vi.stubEnv("LLAMARACK_INFERENCE_API_KEY", "env-secret");
    const llm = new LlamaRack({ model: "slug" });
    expect(llm.apiBase).toBe("http://rack:9000/v1/");
    expect(llm.apiKey).toBe("env-secret");
    const other = new LlamaRack({
      model: "slug",
      apiBase: "http://elsewhere:8000/v1/",
    });
    expect(other.apiKey).toBeUndefined();
  });

  it("local loopback form resolves to backend endpoint and env secret, SSH tunnel does not", () => {
    vi.stubEnv("AKHO_LLAMARACK_URL", "http://llamarack:8000/v1");
    vi.stubEnv("LLAMARACK_INFERENCE_API_KEY", "env-secret");
    const local = new LlamaRack({
      model: "slug",
      apiBase: "http://127.0.0.1:8888/v1",
      origin: "local",
    } as any);
    expect(local.apiBase).toBe("http://llamarack:8000/v1/");
    expect(local.apiKey).toBe("env-secret");
    const ssh = new LlamaRack({
      model: "slug",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
    } as any);
    expect(ssh.apiBase).toBe("http://127.0.0.1:18250/v1/");
    expect(ssh.apiKey).toBeUndefined();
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

  it("reads context metadata from /v1/models when the server reports it", async () => {
    const llm = new LlamaRack({
      model: "placeholder-not-used",
      apiBase: "http://llamarack:8000/v1/",
      apiKey: "test-key",
    });
    vi.spyOn(llm, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: "slug-a", context_length: 32768, capabilities: ["tools"] },
            { id: "slug-b", supported_parameters: ["tools", "temperature"] },
          ],
        }),
        { status: 200 },
      ),
    );
    await expect(llm.listModels()).resolves.toEqual(["slug-a", "slug-b"]);
    expect(llm.detectedContextLengths).toEqual({ "slug-a": 32768 });
    expect((llm as any).detectedCapabilities).toEqual({
      "slug-a": ["tools"],
      "slug-b": ["tools"],
    });
    const discovered = new LlamaRack({
      model: "slug-a",
      detectedContextLength: 32768,
    });
    expect(discovered.loadedContextLength).toBe(32768);
    expect(discovered.effectiveContextLength).toBe(32768);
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
