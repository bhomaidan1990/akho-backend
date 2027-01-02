import { expect, it, vi } from "vitest";
import { callTool } from "./callTool";

async function run(response: Response, extras: Record<string, unknown> = {}) {
  const fetch = vi.fn(async () => response);
  const result = await callTool(
    { uri: "http://localhost:9000/tool", function: { name: "custom" } } as any,
    {
      id: "1",
      type: "function",
      function: { name: "custom", arguments: "{}" },
    },
    { fetch, config: {}, ...extras } as any,
  );
  return { ...result, fetch };
}

it("returns the items of a config-defined HTTP tool", async () => {
  const output = [{ name: "a", description: "b", content: "c" }];
  const result = await run(Response.json({ output }));
  expect(result.contextItems[0]).toMatchObject({ content: "c" });
});

it("keeps the status of an HTTP tool error that is not JSON", async () => {
  const result = await run(new Response("upstream down", { status: 503 }));
  expect(result.errorMessage).toMatch(/HTTP 503.*upstream down/);
});

it.each([{}, { output: "text" }, { output: [{ name: "no content" }] }])(
  "rejects a malformed HTTP tool reply %j",
  async (data) => {
    const result = await run(Response.json(data));
    expect(result.errorMessage).toMatch(/must return/);
  },
);

it("sends a stable Idempotency-Key for the same tool call", async () => {
  const ok = () => Response.json({ output: [{ name: "a", description: "b", content: "c" }] });
  const first = await run(ok(), { sessionId: "s1", toolCallId: "t1" });
  const retry = await run(ok(), { sessionId: "s1", toolCallId: "t1" });
  const other = await run(ok(), { sessionId: "s1", toolCallId: "t2" });
  const key = (r: any) => r.fetch.mock.calls[0][1].headers["Idempotency-Key"];
  expect(typeof key(first)).toBe("string");
  expect(key(first).length).toBeGreaterThan(8);
  expect(key(retry)).toBe(key(first));
  expect(key(other)).not.toBe(key(first));
});
