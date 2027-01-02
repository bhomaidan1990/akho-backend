import { afterEach, describe, expect, it, vi } from "vitest";

import LlamaRack, { llamarackApiBaseFromEnv } from "./LlamaRack";
import { inferenceRequestContext } from "../../internal/llm/localInference";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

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
  it("does not publish placeholder aliases without live model metadata", async () => {
    const llm = new LlamaRack({ model: "AUTODETECT", apiBase: "http://rack:8000/v1/" });
    vi.spyOn(llm, "fetch").mockResolvedValue(new Response(JSON.stringify({ data: [{ id: "fleet-a", owned_by: "llamarack" }, { id: "fleet-b", owned_by: "llamarack" }] }), { status: 200 }));
    await expect(llm.listModels()).resolves.toEqual([]);
    expect((llm as any).detectedIdentities["fleet-a"].publishable).toBe(false);
  });

  it("derives meaningful distinct display identity from live metadata", async () => {
    const llm = new LlamaRack({ model: "AUTODETECT", apiBase: "http://rack:8000/v1/", origin: "ssh", originName: "gpu-box" } as any);
    const meta = { name: "Example 1.2B Instruct Q4_K_M", gguf_path: "Example-1.2B-Instruct-Q4_K_M.gguf", architecture: "example", quantization: "Q4_K_M", context_length: 32768, gpu_devices: "CUDA0", parallel: 1 };
    vi.spyOn(llm, "fetch").mockResolvedValue(new Response(JSON.stringify({ data: [
      { id: "fleet-a", ...meta, instance_id: "11111111-1111-1111-1111-111111111111" },
      { id: "fleet-b", ...meta, instance_id: "22222222-2222-2222-2222-222222222222" },
    ] }), { status: 200 }));
    await expect(llm.listModels()).resolves.toEqual(["fleet-a", "fleet-b"]);
    const a=(llm as any).detectedIdentities["fleet-a"], b=(llm as any).detectedIdentities["fleet-b"];
    expect(a.displayName).toContain("Example 1.2B Instruct Q4_K_M");
    expect(a.displayName).not.toContain("fleet-a");
    expect(a.displayName).not.toBe(b.displayName);
    expect(a.id).not.toBe(b.id);
    expect(a.upstreamId).toBe("fleet-a");
    expect(a.legacyAliases).toContain("ssh:gpu-box:fleet-a");
  });
  it("derives replica display from renamed meaningful slugs", async () => {
    const llm = new LlamaRack({ model: "AUTODETECT", apiBase: "http://rack:8000/v1/", origin: "ssh", originName: "gpu-box" } as any);
    vi.spyOn(llm, "fetch").mockResolvedValue(new Response(JSON.stringify({ data: [
      { id: "lfm2-5-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r1", owned_by: "llamarack" },
      { id: "lfm2-5-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r2", owned_by: "llamarack" },
    ] }), { status: 200 }));
    await expect(llm.listModels()).resolves.toHaveLength(2);
    const identities = Object.values((llm as any).detectedIdentities) as any[];
    expect(identities.map((i) => i.displayName)).toEqual([
      "LFM2.5 1.2B Instruct Q4_K_M CUDA0 32K parallel 1 replica 1",
      "LFM2.5 1.2B Instruct Q4_K_M CUDA0 32K parallel 1 replica 2",
    ]);
    expect(identities[0].metadata).toMatchObject({ contextLength: 32768, device: "CUDA0", slot: "replica 1", quantization: "Q4_K_M" });
  });

  it("non-adapter streamChat journals header and chunk request ids gap-I", async () => {
    const { createServer } = await import("node:http");
    const sse = [
      `data: ${JSON.stringify({ id: "chatcmpl-1", choices: [{ delta: { role: "assistant", content: "hi" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: "chatcmpl-1", choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req-header-1" });
      res.end(sse);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const llm = new LlamaRack({ model: "slug", apiBase: `http://127.0.0.1:${port}/v1/`, apiKey: "k" });
      const seen: string[] = [];
      await inferenceRequestContext.run({ onRequestId: (id) => seen.push(id) }, async () => {
        for await (const _chunk of llm.streamChat([{ role: "user", content: "hi" }], new AbortController().signal, {} as never)) {
          // consume
        }
      });
      expect(seen).toEqual(["req-header-1", "chatcmpl-1"]);
    } finally {
      server.close();
    }
  });
});
