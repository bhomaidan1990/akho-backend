import { describe, expect, it } from "vitest";
import { isLoopbackApiBase, resolveLocalInferenceRoute } from "./localInference";

describe("Docker local origin", () => {
  const env = { AKHO_LLAMARACK_URL: "http://llamarack:8000/v1" };
  it("classifies host.docker.internal as local", () => {
    expect(isLoopbackApiBase("http://host.docker.internal:8888/v1")).toBe(true);
    const route = resolveLocalInferenceRoute(
      { provider: "openai", apiBase: "http://host.docker.internal:8888/v1" },
      env,
    );
    expect(route.localDefault).toBe(true);
    expect(route.origin).toBe("local");
    expect(route.apiBase).toBe("http://llamarack:8000/v1");
  });
  it("classifies gateway.docker.internal as local", () => {
    expect(isLoopbackApiBase("http://gateway.docker.internal:8080/v1")).toBe(true);
  });
  it("does not classify a remote host as local", () => {
    expect(isLoopbackApiBase("http://gpu-box.example:8888/v1")).toBe(false);
    const route = resolveLocalInferenceRoute(
      { provider: "openai", apiBase: "http://gpu-box.example:8888/v1" },
      env,
    );
    expect(route.localDefault).toBe(false);
  });
});
