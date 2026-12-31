import { expect, test } from "vitest";

import MockLLM from "./llms/Mock";
import {
  drainAbortedStream,
  toolChoiceForSmallContext,
  toolsForSmallContext,
} from "./streamChat";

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

test("aborted drain is bounded when the provider ignores cancellation", async () => {
  const fallback = { completion: "partial" } as any;
  const hanging = {
    next: () => new Promise(() => {}),
    return: async (value: any) => ({ done: true, value }),
  } as any;
  await expect(
    drainAbortedStream(hanging, hanging.next(), fallback, 25),
  ).resolves.toBe(fallback);

  let yields = 0;
  const endless = {
    next: async () => ({
      done: false,
      value: { role: "assistant", content: String(yields++) },
    }),
    return: async (value: any) => ({ done: true, value }),
  } as any;
  const endlessResult = await drainAbortedStream(
    endless,
    endless.next(),
    fallback,
    25,
  );
  expect(endlessResult.completion.startsWith("partial0")).toBe(true);
  expect(endlessResult.completion.length).toBeGreaterThan(
    fallback.completion.length,
  );
  expect(fallback).toEqual({ completion: "partial" });
});

test("aborted drain timeout preserves drained partial content, usage, and metrics", async () => {
  const usage = { promptTokens: 10, completionTokens: 5, decodeMs: 100 };
  const metrics = {
    durationMs: 200,
    inputTokens: 10,
    outputTokens: 5,
    throughputTokensPerSecond: 50,
    throughputBasis: "decode",
  };
  let calls = 0;
  const hanging = {
    next: () =>
      calls++ === 0
        ? Promise.resolve({
            done: false,
            value: { role: "assistant", content: "partial", usage, metrics },
          })
        : new Promise(() => {}),
    return: async (value: any) => ({ done: true, value }),
  } as any;
  const fallback = { completion: "before-" } as any;
  const result = await drainAbortedStream(
    hanging,
    hanging.next(),
    fallback,
    25,
  );
  expect(result).toMatchObject({
    completion: "before-partial",
    usage,
    metrics,
  });
  expect(fallback).toEqual({ completion: "before-" });

  let endlessCalls = 0;
  const endless = {
    next: async () => ({
      done: false,
      value:
        endlessCalls++ === 0
          ? { role: "assistant", content: "partial", usage, metrics }
          : { role: "assistant", content: "x" },
    }),
    return: async (value: any) => ({ done: true, value }),
  } as any;
  const endlessResult = await drainAbortedStream(
    endless,
    endless.next(),
    { completion: "" } as any,
    25,
  );
  expect(endlessResult.completion.startsWith("partial")).toBe(true);
  expect(endlessResult.usage).toEqual(usage);
  expect(endlessResult.metrics).toEqual(metrics);
});

test("aborted drain returns the provider PromptLog when it settles in time", async () => {
  const log = { completion: "partial", usage: { completionTokens: 5 } };
  let calls = 0;
  const gen = {
    next: async () =>
      calls++ === 0
        ? { done: false, value: { role: "assistant", content: "x" } }
        : { done: true, value: log },
    return: async (value: any) => ({ done: true, value }),
  } as any;
  await expect(
    drainAbortedStream(gen, gen.next(), { completion: "" } as any, 1000),
  ).resolves.toBe(log);
});


test("small-context Plan defers nonessential tool schemas", () => {
  const tool = (name: string) =>
    ({ type: "function", function: { name, parameters: {} } }) as never;
  const tools = [
    tool("create_plan"),
    tool("read_file"),
    tool("browser_click"),
    tool("fleet_swarm_delegate_task"),
    tool("load_tools"),
  ];
  const sent = toolsForSmallContext(tools, "plan", 4096, [
    { role: "user", content: "plan" },
  ])!;
  expect(sent.map((t) => t.function.name)).toEqual([
    "create_plan",
    "load_tools",
  ]);
  expect(sent[1].function.description).toContain("browser_click");
  expect(
    (sent[0].function.parameters as { properties: { tasks: { minItems: number } } })
      .properties.tasks.minItems,
  ).toBe(3);
  expect(toolChoiceForSmallContext(sent, "plan", 4096, [])).toEqual({
    type: "function",
    function: { name: "create_plan" },
  });
  const loaded = toolsForSmallContext(tools, "plan", 4096, [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "1",
          type: "function",
          function: {
            name: "load_tools",
            arguments: JSON.stringify({ names: ["browser_click"] }),
          },
        },
      ],
    } as never,
  ])!;
  expect(loaded.map((t) => t.function.name)).toContain("browser_click");
  expect(toolsForSmallContext(tools, "plan", 32768, [])).toBe(tools);
});
