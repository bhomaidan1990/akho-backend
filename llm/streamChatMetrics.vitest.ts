import { expect, test } from "vitest";

import MockLLM from "./llms/Mock";

test("streamChat emits final response metrics and returns them in PromptLog", async () => {
  const llm = new MockLLM({
    model: "mock",
    requestOptions: {
      extraBodyProperties: {
        chatStream: [
          [
            { role: "assistant", content: "hello" },
            {
              role: "assistant",
              content: "",
              usage: {
                promptTokens: 100,
                completionTokens: 50,
                prefillMs: 200,
                decodeMs: 1000,
              },
            },
          ],
        ],
      },
    },
  } as any);
  const chunks: any[] = [];
  const gen = llm.streamChat(
    [{ role: "user", content: "hi" }],
    new AbortController().signal,
    {},
  );
  let next = await gen.next();
  while (!next.done) {
    chunks.push(next.value);
    next = await gen.next();
  }
  const metricsChunk = chunks[chunks.length - 1];
  expect(metricsChunk).toMatchObject({
    role: "assistant",
    content: "",
    metrics: {
      inputTokens: 100,
      outputTokens: 50,
      prefillMs: 200,
      decodeMs: 1000,
      throughputTokensPerSecond: 50,
      throughputBasis: "decode",
    },
  });
  expect(metricsChunk.metrics.durationMs).toBeGreaterThan(0);
  expect(metricsChunk).not.toHaveProperty("usage");
  expect(next.value.metrics).toMatchObject({
    inputTokens: 100,
    outputTokens: 50,
    throughputBasis: "decode",
  });
});
