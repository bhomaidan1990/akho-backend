import { expect, test, vi } from "vitest";

import { callTool } from "./callTool";

test("search_web reports active then rate-limited web activity with bytes", async () => {
  const updates: any[] = [];
  const fetch = vi.fn(async () => new Response("slow down", { status: 429 }));
  const result = await callTool(
    { function: { name: "search_web" }, readonly: true } as any,
    {
      id: "web-1",
      type: "function",
      function: {
        name: "search_web",
        arguments: JSON.stringify({ query: "akho" }),
      },
    },
    {
      fetch,
      config: {
        experimental: {
          webSearchPreset: "exa",
          webSearchOrder: ["exa"],
        },
        tools: [],
      },
      ide: { showToast: async () => undefined },
      llm: { model: "test" },
      onWebActivity: (params: any) => updates.push(params),
    } as any,
  );
  expect(result.errorMessage).toMatch(/rate limit/i);
  expect(result.webActivity?.state).toBe("rate-limited");
  expect(result.webActivity?.bytesIn).toBeGreaterThan(0);
  expect(result.webActivity?.bytesOut).toBeGreaterThan(0);
  expect(updates[0]).toMatchObject({
    toolCallId: "web-1",
    webActivity: { state: "active" },
  });
  expect(updates[updates.length - 1]).toMatchObject({
    toolCallId: "web-1",
    webActivity: { state: "rate-limited" },
  });
});
