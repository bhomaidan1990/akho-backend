import { expect, test } from "vitest";

import MockLLM from "./llms/Mock";
import {
  compactSmallContextPlanMessages,
  drainAbortedStream,
  ensureCreatePlanTool,
  salvageCreatePlanArgs,
  toolChoiceForPlanTurn,
  toolsForSmallContext,
  validCreatePlanArgs,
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
  expect(sent.map((t) => t.function.name)).toEqual(["create_plan"]);
  expect(
    (sent[0].function.parameters as { properties: { tasks: { minItems: number } } })
      .properties.tasks.minItems,
  ).toBe(3);
  expect(toolChoiceForPlanTurn(sent, "plan", [], true)).toBe("required");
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


test("small-context Plan compacts system text and re-forces after empty create_plan", () => {
  const messages = [
    { role: "system", content: "huge tool definitions ".repeat(200) },
    { role: "user", content: "Plan the fleet" },
    {
      role: "assistant",
      content: "prose plan",
      toolCalls: [
        {
          id: "1",
          type: "function",
          function: { name: "create_plan", arguments: "" },
        },
      ],
    },
    { role: "tool", content: "create_plan failed", toolCallId: "1" },
  ] as never[];
  const compacted = compactSmallContextPlanMessages(messages, "plan", 4096);
  expect(compacted[0].role).toBe("system");
  expect(String(compacted[0].content).length).toBeLessThan(600);
  expect(compacted).toHaveLength(4);
  expect(compactSmallContextPlanMessages(messages, "plan", 32768)).toBe(messages);
  const sent = toolsForSmallContext(
    [{ type: "function", function: { name: "create_plan", parameters: {} } }] as never,
    "plan",
    4096,
    messages,
  );
  expect(toolChoiceForPlanTurn(sent, "plan", messages, true)).toBe("required");
  const valid = [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "2",
          type: "function",
          function: {
            name: "create_plan",
            arguments: JSON.stringify({
              title: "Fleet",
              objective: "Plan",
              summary: "Steps",
              tasks: [{ title: "Admission", description: "Gate by capacity" }],
            }),
          },
        },
      ],
    },
  ] as never[];
  expect(toolChoiceForPlanTurn(sent, "plan", valid, true)).toBeUndefined();
  expect(validCreatePlanArgs("")).toBe(false);
  expect(validCreatePlanArgs('{"tasks":[]}')).toBe(false);
});

test("salvageCreatePlanArgs builds tasks from a prose plan with empty tool args", () => {
  const prose = [
    "# Operating Design Plan",
    "This plan covers admission, affinity, restart recovery, observability, and explicit NOT RUN items for the offline machine in a three-machine fleet.",
    "## Implementation Steps",
    "1. **Admission Control**: Pre-approve model sizes per machine.",
    "2. **Affinity Migration**: Move work only with lightweight scripts.",
    "3. **Restart Recovery**: Validate outputs before restart.",
    "4. **Observability**: Collect GPU, memory, and latency metrics.",
    "5. **Explicit NOT RUN Check**: Confirm offline machine capacity first.",
  ].join("\n");
  const args = JSON.parse(salvageCreatePlanArgs(prose, "Plan the fleet")!);
  expect(args.title).toContain("Operating Design");
  expect(args.tasks).toHaveLength(5);
  expect(args.tasks[0].title).toBe("Admission Control");
  expect(args.tasks[4].title).toContain("NOT RUN");
  expect(validCreatePlanArgs(JSON.stringify(args))).toBe(true);
  expect(salvageCreatePlanArgs("short", "Plan")).toBeUndefined();
});

test("Plan at 32768 with no advertised tools gets native create_plan and forced tool choice", () => {
  const active = ["ls", "grep_search", "read_file", "create_plan", "delegate_research"];
  const ensured = ensureCreatePlanTool([], "plan", 32768, active);
  expect(ensured.injected).toBe(true);
  expect(ensured.tools?.map((tool) => tool.function.name)).toEqual(["create_plan"]);
  expect(toolChoiceForPlanTurn(ensured.tools, "plan", [], ensured.injected)).toBe("required");
  const prior = [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "plan-1",
          type: "function",
          function: {
            name: "create_plan",
            arguments: JSON.stringify({
              title: "Review",
              objective: "Review areas",
              summary: "Fleet research",
              tasks: [{ title: "Frontend", description: "Review frontend" }],
            }),
          },
        },
      ],
    },
  ] as never[];
  expect(toolChoiceForPlanTurn(ensured.tools, "plan", prior, true)).toBeUndefined();
  const readOnly = [{ type: "function", function: { name: "read_file", parameters: {} } }] as never[];
  const appended = ensureCreatePlanTool(readOnly, "plan", 32768, active);
  expect(appended.tools?.map((tool) => tool.function.name)).toEqual([
    "read_file",
    "create_plan",
  ]);
  const again = ensureCreatePlanTool(appended.tools, "plan", 32768, active);
  expect(again.injected).toBe(false);
  expect(again.tools?.filter((tool) => tool.function.name === "create_plan")).toHaveLength(1);
  expect(ensureCreatePlanTool([], "plan", 32768, ["ls"]).injected).toBe(false);
  expect(ensureCreatePlanTool([], "plan", 32768, []).tools).toEqual([]);
  expect(ensureCreatePlanTool([], "chat", 32768, active).injected).toBe(false);
  expect(ensureCreatePlanTool([], "agent", 32768, active).injected).toBe(false);
  expect(toolChoiceForPlanTurn(ensured.tools, "chat", [], true)).toBeUndefined();
  expect(toolChoiceForPlanTurn(ensured.tools, "plan", [], false)).toBeUndefined();
  const duplicated = ensureCreatePlanTool(
    [...(appended.tools ?? []), ...(appended.tools ?? [])],
    "plan",
    32768,
    active,
  );
  expect(
    duplicated.tools?.filter((tool) => tool.function.name === "create_plan"),
  ).toHaveLength(1);
  const unknownContext = ensureCreatePlanTool([], "plan", undefined, active);
  expect(unknownContext.injected).toBe(true);
  expect(
    JSON.stringify(unknownContext.tools?.[0].function.parameters).length,
  ).toBeLessThan(JSON.stringify(ensured.tools?.[0].function.parameters).length);
});
