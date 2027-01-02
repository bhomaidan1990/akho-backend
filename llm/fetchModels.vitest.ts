import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchModels } from "./fetchModels";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("fetchModels Ollama legacy explicit only", () => {
  it("does not scrape a catalog or probe without an explicit endpoint", async () => {
    vi.stubEnv("OLLAMA_URL", "");
    vi.stubEnv("OLLAMA_HOST", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchModels("ollama")).rejects.toThrow(/legacy explicit only/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists live models from an explicitly configured endpoint", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          req.url === "/api/tags"
            ? { models: [{ name: "legacy-model" }] }
            : { capabilities: ["completion"] },
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      await expect(
        fetchModels("ollama", undefined, `http://127.0.0.1:${port}`),
      ).resolves.toEqual([{ name: "legacy-model" }]);
      expect(paths).toEqual(["/api/tags", "/api/show"]);
    } finally {
      server.close();
    }
  });
});
