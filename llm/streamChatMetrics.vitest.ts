import { expect, test } from "vitest";

import MockLLM from "./llms/Mock";

test("streamChat attaches metrics to the usage chunk, no empty final chunk, returns PromptLog metrics", async () => {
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
  expect(chunks).toHaveLength(2);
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
  expect(metricsChunk.usage).toMatchObject({ completionTokens: 50 });
  expect(next.value.metrics).toMatchObject({
    inputTokens: 100,
    outputTokens: 50,
    throughputBasis: "decode",
  });
});

test("interrupted stream returns metrics and usage in PromptLog, no empty chunk", async () => {
  const controller = new AbortController();
  class AbortingLLM extends MockLLM {
    protected async *_streamChat(): AsyncGenerator<any> {
      yield {
        role: "assistant",
        content: "partial",
        usage: { promptTokens: 10, completionTokens: 5, decodeMs: 100 },
      };
      controller.abort();
      throw new DOMException("The operation was aborted", "AbortError");
    }
  }
  const llm = new AbortingLLM({ model: "mock" } as any);
  const gen = llm.streamChat(
    [{ role: "user", content: "hi" }],
    controller.signal,
    {},
  );
  const chunks: any[] = [];
  let next = await gen.next();
  while (!next.done) {
    chunks.push(next.value);
    next = await gen.next();
  }
  expect(chunks).toHaveLength(1);
  expect(chunks[0].content).toBe("partial");
  expect(chunks[0].metrics).toMatchObject({
    inputTokens: 10,
    outputTokens: 5,
    throughputTokensPerSecond: 50,
    throughputBasis: "decode",
  });
  expect(next.value.completion).toContain("partial");
  expect(next.value.usage).toMatchObject({ completionTokens: 5 });
  expect(next.value.metrics).toMatchObject({
    inputTokens: 10,
    outputTokens: 5,
    throughputBasis: "decode",
  });
});
