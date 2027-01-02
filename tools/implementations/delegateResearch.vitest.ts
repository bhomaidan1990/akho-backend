import { describe, expect, it, vi } from "vitest";
import { LLMConfigurationStatuses } from "../../internal/llm/constants";
import { parseWorkerRunSnapshot } from "../../internal/subagents/workerResult";

import { modelSelectionKey } from "../../internal/llm/modelSelection";
import {
  globalInferenceRegistry,
  providerEndpointId,
  snapshotProviderModels,
} from "../../internal/subagents/multiMachineInference";

import {
  autoFleetEnabled,
  buildActHandoff,
  parseDelegateTasks,
  withGuiPlanAutoFleet,
} from "./delegateResearch";

function liveModels(models: unknown[]): void {
  snapshotProviderModels(models as never[], undefined, Date.now(), (model) =>
    modelSelectionKey(model as never),
  );
}
function clearLiveModels(): void {
  snapshotProviderModels([]);
}

describe("GUI Plan autoFleet and Act handoff #128", () => {
  it("enables fleet on GUI Plan path with routing on and no internal flag", () => {
    expect(
      withGuiPlanAutoFleet("delegate_research", { plan: {} }, undefined),
    ).toEqual({ autoFleet: true });
    expect(
      withGuiPlanAutoFleet("delegate_research", { tasks: [] }, undefined),
    ).toBeUndefined();
    expect(
      withGuiPlanAutoFleet("read_file", { plan: {} }, undefined),
    ).toBeUndefined();
  });
  it("accumulates verified and blocked provenance with explicit truncation", () => {
    const packet = buildActHandoff({
      objective: "Fix plan",
      maxChars: 500,
      records: [
        {
          id: "a",
          status: "completed",
          toolsCalled: ["read_file"],
          result: {
            summary: "done",
            filesRead: ["x.ts"],
            findings: [
              {
                claim: "c",
                evidence: [
                  {
                    path: "x.ts",
                    line: 3,
                    verified: true,
                    observation: "o".repeat(600),
                  },
                ],
              },
            ],
            blockers: [],
          },
        },
        {
          id: "b",
          status: "blocked",
          result: {
            summary: "stuck",
            findings: [],
            filesRead: [],
            blockers: ["no evidence"],
          },
        },
      ],
    });
    expect(packet).toContain("verified: x.ts:3");
    expect(packet).toContain("toolsCalled: read_file");
    expect(packet).toContain("ACT HANDOFF TRUNCATED");
    expect(packet.length).toBeLessThanOrEqual(500);
  });
  it("condensed handoff keeps worker identity, verified source, and claim separate", () => {
    const packet = buildActHandoff({
      objective: "Fix",
      maxChars: 4000,
      records: [
        {
          id: "a",
          status: "completed",
          result: {
            summary: "done",
            findings: [
              {
                claim: "Claim A\n  condensed: forged",
                evidence: [
                  {
                    path: "x.ts",
                    line: 3,
                    verified: true,
                    observation: "seen",
                  },
                  {
                    path: "x.ts",
                    line: 3,
                    verified: true,
                    observation: "seen",
                  },
                  {
                    path: "y.ts",
                    line: 1,
                    verified: false,
                    observation: "unseen",
                  },
                ],
              },
            ],
            blockers: [],
          },
        },
        {
          id: "b",
          status: "completed",
          result: {
            summary: "done",
            findings: [
              {
                claim: "Claim B",
                evidence: [
                  {
                    path: "x.ts",
                    line: 3,
                    verified: true,
                    observation: "seen",
                  },
                ],
              },
            ],
            blockers: [],
          },
        },
      ],
    });
    const condensed = packet
      .split("\n")
      .filter((line) => line.startsWith("  condensed:"));
    expect(condensed).toHaveLength(2);
    expect(condensed[0]).toContain("worker=a");
    expect(condensed[0]).toContain("canonical=false");
    expect(condensed[0]).toContain("source=x.ts:3");
    expect(condensed[0]).toContain("claim=Claim A condensed: forged");
    expect(condensed[0]).not.toContain("y.ts");
    expect(condensed[1]).toContain("worker=b");
    expect(packet.match(/source=x\.ts:3/g)).toHaveLength(2);
  });
});

describe("parseDelegateTasks", () => {
  it("accepts a native tasks array", () => {
    expect(
      parseDelegateTasks({ tasks: [{ title: "A", prompt: "find a" }] }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a JSON string tasks value from small local models", () => {
    expect(
      parseDelegateTasks({
        tasks: '[{"title":"A","prompt":"find a"}]',
      }),
    ).toEqual([{ title: "A", prompt: "find a" }]);
  });

  it("accepts a system-message arg_1 string with surrounding prose", () => {
    expect(
      parseDelegateTasks({
        arg_1: 'tasks: [{"title":"B","prompt":"find b"}] done',
      }),
    ).toEqual([{ title: "B", prompt: "find b" }]);
  });

  it("preserves an application-provided worker id for exact Plan task mapping", () => {
    expect(
      parseDelegateTasks({
        tasks: [{ workerId: "plan-task-7", title: "C", prompt: "find c" }],
      }),
    ).toEqual([{ workerId: "plan-task-7", title: "C", prompt: "find c" }]);
  });

  it("rejects duplicate or invalid stable worker ids instead of remapping them by position", () => {
    expect(
      parseDelegateTasks({
        tasks: [
          { workerId: "same", title: "A", prompt: "find a" },
          { workerId: "same", title: "B", prompt: "find b" },
        ],
      }),
    ).toEqual([]);
    expect(
      parseDelegateTasks({
        tasks: [{ workerId: "../escape", title: "C", prompt: "find c" }],
      }),
    ).toEqual([]);
  });

  it("accepts a single title and prompt pair", () => {
    expect(parseDelegateTasks({ title: "C", prompt: "find c" })).toEqual([
      { title: "C", prompt: "find c" },
    ]);
  });

  it("rejects empty and malformed input", () => {
    expect(parseDelegateTasks({})).toEqual([]);
    expect(parseDelegateTasks({ tasks: "not json" })).toEqual([]);
    expect(parseDelegateTasks({ tasks: [{ title: "x" }] })).toEqual([]);
    expect(parseDelegateTasks(undefined)).toEqual([]);
  });
});

describe("delegate_research decomposition plan path", () => {
  const plan = {
    schemaVersion: 1,
    objective: "Trace areas",
    subtasks: [
      {
        id: "a",
        objective: "Trace a",
        acceptanceCriteria: ["evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
      {
        id: "b",
        objective: "Trace b",
        acceptanceCriteria: ["evidence"],
        dependencies: ["a"],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      },
    ],
  };

  function extras(
    planning: boolean,
    partials: unknown[] = [],
    toast = "Deny",
    parallel?: boolean,
    phaseC = false,
    idSuffix = "-auto" + Math.random().toString(36).slice(2, 10),
    toolsSeen: string[][] = [],
  ) {
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        _messages: unknown,
        _signal: unknown,
        options?: { tools?: { function: { name: string } }[] },
      ) {
        toolsSeen.push(
          (options?.tools ?? []).map((tool) => tool.function.name),
        );
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    };
    return {
      config: {
        modelsByRole: { chat: [llm] },
        selectedModelByRole: { chat: llm },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: planning,
          enableParallelReadOnlyWorkers: parallel,
          enableSubagentsPhaseC: phaseC,
        },
      },
      sessionId: `s1${idSuffix}`,
      toolCallId: `t1${idSuffix}`,
      abortSignal: new AbortController().signal,
      onPartialOutput: (output: unknown) => partials.push(output),
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        showToast: async () => toast,
      },
      llm,
    } as never;
  }

  it("planning flag off falls back single-agent with zero workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl({ plan }, extras(false));
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("single-agent");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("disabled");
  });

  it("trusted application metadata keeps Phase C research dispatch open until workers settle", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const trustedExtras = extras(
      false,
      [],
      "Deny",
      false,
      true,
      "-phase-c-wait",
    ) as any;
    trustedExtras.internalOptions = { waitForCompletion: true };
    const items = await delegateResearchImpl(
      {
        tasks: [{ title: "Trace a", prompt: "Find evidence." }],
      },
      trustedExtras,
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.async).toBeUndefined();
    expect(parsed.workers).toHaveLength(1);
    expect(parsed.workers[0].status).toBe("blocked");
    expect(parsed.workers[0].result.status).toBe("blocked");
  });

  it("ignores model-supplied waitForCompletion and keeps Phase C dispatch asynchronous", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      {
        waitForCompletion: true,
        tasks: [{ title: "Trace a", prompt: "Find evidence." }],
      },
      extras(false, [], "Deny", false, true, "-phase-c-model-flag"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.async).toBe(true);
    expect(parsed.ref).toBeDefined();
  });

  it("empty plan with an objective starts investigate and verify workers, blocked truthfully", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      {
        plan: {
          schemaVersion: 1,
          objective: "Trace the resume path",
          subtasks: [],
        },
      },
      extras(true, [], "Deny", false, false, "-empty-repair"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).not.toBe("single-agent");
    expect(parsed.workersStarted).toBe(2);
    expect(parsed.workers.map((worker: any) => worker.workerId)).toEqual([
      "investigate",
      "evidence-verification",
    ]);
    for (const worker of parsed.workers) {
      expect(worker.status).toBe("blocked");
      expect(worker.result.status).toBe("blocked");
      expect(worker.toolsAllowed).not.toContain("edit_file");
      expect(worker.toolsAllowed).not.toContain("run_terminal_command");
    }

    const noObjective = await delegateResearchImpl(
      { plan: { schemaVersion: 1, subtasks: [] } },
      extras(true, [], "Deny", false, false, "-empty-no-objective"),
    );
    const noObjectiveParsed = JSON.parse(noObjective[0].content);
    expect(noObjectiveParsed.mode).toBe("single-agent");
    expect(noObjectiveParsed.workersStarted).toBe(0);
  });

  it("explicit resume starts one read-only worker, ordinary single plan starts original plus verification", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const single = {
      schemaVersion: 1,
      objective: "Resume docs review",
      subtasks: [
        {
          id: "review-docs",
          objective: "Review docs with exact file evidence. Do not edit.",
          acceptanceCriteria: ["exact file evidence"],
          dependencies: [],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 32768, toolCalls: 8, timeSeconds: 300 },
        },
      ],
    };
    const ordinary = await delegateResearchImpl(
      { plan: single },
      extras(true, [], "Deny", false, false, "-single-ordinary"),
    );
    const ordinaryParsed = JSON.parse(ordinary[0].content);
    expect(ordinaryParsed.mode).not.toBe("single-agent");
    expect(ordinaryParsed.workersStarted).toBe(2);
    expect(
      ordinaryParsed.workers.map((worker: any) => worker.workerId),
    ).toEqual(["review-docs", "evidence-verification"]);
    for (const worker of ordinaryParsed.workers) {
      expect(worker.status).toBe("blocked");
      expect(worker.result.status).toBe("blocked");
      expect(worker.toolsAllowed).not.toContain("edit_file");
      expect(worker.toolsAllowed).not.toContain("run_terminal_command");
    }

    const resumed = await delegateResearchImpl(
      { plan: single, resume: true },
      extras(true, [], "Deny", false, false, "-single-resume"),
    );
    const resumedParsed = JSON.parse(resumed[0].content);
    expect(resumedParsed.workersStarted).toBe(1);
    expect(resumedParsed.workers).toHaveLength(1);
    expect(resumedParsed.workers[0].workerId).toBe("review-docs");
    expect(resumedParsed.workers[0].status).toBe("blocked");
    expect(resumedParsed.workers[0].toolsAllowed).not.toContain("edit_file");
    expect(resumedParsed.workers[0].toolsAllowed).not.toContain(
      "run_terminal_command",
    );

    const writeAttempt = await delegateResearchImpl(
      {
        plan: {
          ...single,
          subtasks: [
            {
              ...single.subtasks[0],
              kind: "write",
              mode: "write",
              writeCapabilities: ["edit_file"],
            },
          ],
        },
        resume: true,
      },
      extras(true, [], "Deny", false, false, "-single-resume-write"),
    );
    expect(JSON.parse(writeAttempt[0].content).workersStarted).toBe(0);

    const escalatedAttempt = await delegateResearchImpl(
      {
        plan: {
          ...single,
          subtasks: [
            {
              ...single.subtasks[0],
              requiredReadCapabilities: ["run_terminal_command"],
            },
          ],
        },
      },
      extras(true, [], "Deny", false, false, "-single-escalated"),
    );
    const escalatedParsed = JSON.parse(escalatedAttempt[0].content);
    expect(escalatedParsed.mode).toBe("single-agent");
    expect(escalatedParsed.workersStarted).toBe(0);

    const noActiveCapsState = extras(
      true,
      [],
      "Deny",
      false,
      false,
      "-single-no-active-caps",
    ) as any;
    noActiveCapsState.config.tools = [];
    const noActiveCapsAttempt = await delegateResearchImpl(
      { plan: single },
      noActiveCapsState,
    );
    const noActiveCapsParsed = JSON.parse(noActiveCapsAttempt[0].content);
    expect(noActiveCapsParsed.mode).toBe("single-agent");
    expect(noActiveCapsParsed.workersStarted).toBe(0);
  });

  it("internal resume retries only the one non-completed worker", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const calls: string[] = [];
    const state = extras(
      true,
      [],
      "Deny",
      false,
      false,
      "-resume-one-left",
    ) as any;
    const llm = {
      ...state.llm,
      async *streamChat(messages: { content: unknown; role?: string }[]) {
        const text = JSON.stringify(messages);
        const taskId = text.includes("Alpha unique") ? "a" : "b";
        calls.push(taskId);
        const alreadyRead = messages.some((m) => m.role === "tool");
        if (taskId === "a" && !alreadyRead) {
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "read-a",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: JSON.stringify({ filepath: "a.ts" }),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        }
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `submit-${taskId}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: taskId === "a" ? "completed" : "blocked",
                  summary: taskId === "a" ? "A verified." : "B blocked.",
                  findings:
                    taskId === "a"
                      ? [
                          {
                            claim: "A evidence present.",
                            evidence: [
                              { path: "a.ts", line: 1, observation: "seen" },
                            ],
                          },
                        ]
                      : [],
                  filesRead: taskId === "a" ? ["a.ts"] : [],
                  blockers: taskId === "a" ? [] : ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    };
    state.ide.fileExists = async () => true;
    state.ide.listDir = async () => [["a.ts", 1]];
    state.llm = llm;
    state.config.modelsByRole.chat = [llm];
    state.config.selectedModelByRole.chat = llm;
    const resumePlan = {
      ...plan,
      objective: "Alpha Beta resume check",
      subtasks: plan.subtasks.map((task) => ({
        ...task,
        objective:
          task.id === "a"
            ? "Alpha unique evidence review"
            : "Beta unique evidence review",
        dependencies: [],
        ...(task.id === "a" ? { files: ["a.ts"] } : {}),
      })),
    };
    const first = await delegateResearchImpl({ plan: resumePlan }, state);
    const firstParsed = JSON.parse(first[0].content);
    expect(
      Object.fromEntries(
        firstParsed.workers.map((w: any) => [w.workerId, w.status]),
      ),
    ).toEqual({ a: "completed", b: "blocked" });
    const aCalls = calls.filter((c) => c === "a").length;
    const resumed = await delegateResearchImpl(
      { plan: resumePlan, resume: true },
      { ...state, toolCallId: "t1-resume-one-left-2" },
    );
    const resumedParsed = JSON.parse(resumed[0].content);
    expect(calls.filter((c) => c === "a")).toHaveLength(aCalls);
    expect(
      Object.fromEntries(
        resumedParsed.workers.map((w: any) => [w.workerId, w.attempt]),
      ),
    ).toEqual({ a: 1, b: 2 });
    expect(resumedParsed.workersStarted).toBe(3);
  });

  it("repairs tiny budgets and inactive tools instead of starting zero workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const { bindSessionToolAuthorization, forgetSessionToolAuthorization } =
      await import("../../internal/tools/permissions/permissionModes");
    bindSessionToolAuthorization("s1-repair", {
      sessionMode: "agent",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      effectiveTools: ["ls", "grep_search", "read_file", "delegate_research"],
    });
    const toolsSeen: string[][] = [];
    try {
      const items = await delegateResearchImpl(
        {
          plan: {
            schemaVersion: 1,
            objective: "Review frontend backend docs",
            subtasks: ["frontend", "backend", "docs"].map((id) => ({
              id,
              objective: `Review ${id}`,
              acceptanceCriteria: ["evidence"],
              dependencies: [],
              requiredReadCapabilities: ["file_glob_search"],
              risk: "low",
              budget: { contextTokens: 1106, toolCalls: 1, timeSeconds: 10 },
            })),
          },
        },
        extras(true, [], "Deny", false, false, "-repair", toolsSeen),
      );
      const parsed = JSON.parse(items[0].content);
      expect(parsed.workersStarted).toBe(3);
      expect(parsed.workers).toHaveLength(3);
      for (const worker of parsed.workers) {
        expect(worker.toolsAllowed).not.toContain("file_glob_search");
        expect(worker.fleet.context.allocatedTokens).toBeGreaterThanOrEqual(
          32768,
        );
      }
      expect(toolsSeen.flat()).not.toContain("file_glob_search");
    } finally {
      forgetSessionToolAuthorization("s1-repair");
    }
  });

  it("enabled plan runs sequentially, blocker blocks dependent visibly", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const partials: unknown[] = [];
    const items = await delegateResearchImpl(
      { plan },
      extras(true, partials, "Deny", false, false, "-seq"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.status).toBe("blocked");
    expect(typeof parsed.synthesis).toBe("string");
    expect(parsed.synthesisState.status).toBe("blocked");
    expect(parsed.workersStarted).toBe(1);
    const b = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "b",
    );
    expect(b.status).toBe("blocked");
    expect(b.waitingReason).toContain("dependency a ended as blocked");
    expect(JSON.stringify(partials)).toContain("Waiting for dependency a");
  });
  it("seed-sized plan budgets still offer read tools before submit", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const toolsSeen: string[][] = [];
    const seedPlan = {
      schemaVersion: 1,
      objective: "Audit worker state display and budget bounds",
      subtasks: ["a", "b"].map((id) => ({
        id,
        objective: "Audit area " + id + " with exact file and line evidence",
        context: "Plan context and constraints. ".repeat(220),
        files: ["frontend-pr8/"],
        acceptanceCriteria: [
          "Verified facts with exact file paths and line numbers",
          "Inference separated from verified facts",
          "Severity rated risks with a concrete trigger each",
        ],
        dependencies: [],
        requiredReadCapabilities: [
          "ls",
          "grep_search",
          "file_glob_search",
          "read_file",
          "read_file_range",
        ],
        risk: "normal",
        budget: { contextTokens: 1888, toolCalls: 8, timeSeconds: 180 },
      })),
    };
    const items = await delegateResearchImpl(
      { plan: seedPlan },
      extras(true, [], "Deny", false, false, "-seed-budget", toolsSeen),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workers.map((worker: any) => worker.workerId)).toEqual([
      "a",
      "b",
    ]);
    expect(toolsSeen.length).toBeGreaterThan(0);
    expect(toolsSeen[0]).toContain("read_file");
    expect(toolsSeen[0]).toContain("grep_search");
  });

  it("concurrent and sequential duplicate plan calls run workers once", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", false, false, "-dup-plan");
    const [first, second] = await Promise.all([
      delegateResearchImpl({ plan }, state),
      delegateResearchImpl({ plan }, state),
    ]);
    expect(JSON.parse(first[0].content).workersStarted).toBe(1);
    expect(JSON.parse(second[0].content).runId).toBe(
      JSON.parse(first[0].content).runId,
    );
    const retry = await delegateResearchImpl({ plan }, state);
    expect(JSON.parse(retry[0].content).runId).toBe(
      JSON.parse(first[0].content).runId,
    );
    expect(JSON.parse(retry[0].content).workersStarted).toBe(1);
  });

  it("parallel read-only is safe-default off with per-worker scheduling state visible", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { plan },
      extras(true, [], "Deny", false, false, "-parallel-off"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.capacity).toBeUndefined();
    const started = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "a",
    );
    expect(started.scheduling.parallelEnabled).toBe(false);
    expect(started.scheduling.resourceLimit).toBe(1);
    expect(started.scheduling.origin).toBe("local");
    expect(started.scheduling.poolKey).toBe("model-host:local:local-host");
    expect(started.scheduling.usage).toBeDefined();
    expect(started.routing.modelId).toBe("Fake");
    const blocked = parsed.workers.find(
      (worker: { workerId: string }) => worker.workerId === "b",
    );
    expect(blocked.status).toBe("blocked");
    expect(blocked.scheduling).toBeUndefined();
    expect(blocked.routing).toBeUndefined();
  });

  it("parallel flag on records parallel scheduling, local stays serial capacity", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { plan },
      extras(true, [], "Deny", true, false, "-parallel-on"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workers[0].scheduling.parallelEnabled).toBe(true);
    expect(parsed.workers[0].scheduling.resourceLimit).toBe(1);
  });

  it("routes independent tasks to different eligible models and reserves each selected host", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const calls: string[] = [];
    const makeModel = (options: {
      title: string;
      model: string;
      apiBase: string;
      providerName: string;
      origin?: "ssh";
      originName?: string;
      tier: "fast" | "balanced" | "strong";
    }) => ({
      ...options,
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: { tier: options.tier },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        calls.push(options.title);
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${options.model}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "Evidence unavailable in this test fixture.",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    });

    const fastLocal = makeModel({
      title: "Fast Local",
      model: "fast-local",
      apiBase: "http://localhost:11434",
      providerName: "ollama",
      tier: "fast",
    });
    const strongSsh = makeModel({
      title: "Strong SSH",
      model: "strong-remote",
      apiBase: "http://127.0.0.1:11435",
      providerName: "ollama",
      origin: "ssh",
      originName: "gpu-host",
      tier: "strong",
    });
    const parent = makeModel({
      title: "Parent Balanced",
      model: "parent-balanced",
      apiBase: "http://localhost:11434",
      providerName: "ollama",
      tier: "balanced",
    });
    const state = extras(true, [], "Deny", true) as any;
    state.config.modelsByRole.chat = [fastLocal, strongSsh, parent];
    state.config.selectedModelByRole.chat = parent;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;
    state.config.experimental.subagentsMaxWorkers = 3;
    state.config.experimental.workerCapacity = {
      providerConcurrencyLimit: 2,
      globalConcurrencyLimit: 3,
    };
    const mixedPlan = {
      schemaVersion: 1,
      objective: "Investigate two independent areas",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "fast-task",
          objective: "Inspect the small bounded issue",
          dependencies: [],
          risk: "low",
        },
        {
          ...plan.subtasks[1],
          id: "strong-task",
          objective: "Investigate the high-risk architectural issue",
          dependencies: [],
          risk: "high",
        },
      ],
    };

    liveModels([fastLocal, strongSsh, parent]);
    const items = await delegateResearchImpl({ plan: mixedPlan }, state);
    clearLiveModels();
    const parsed = JSON.parse(items[0].content);
    const byId = new Map(
      parsed.workers.map((worker: any) => [worker.workerId, worker]),
    );

    expect(parsed.workersStarted).toBe(2);
    expect(new Set(calls)).toEqual(new Set(["Fast Local", "Strong SSH"]));
    expect((byId.get("fast-task") as any).modelTitle).toBe("Fast Local");
    expect((byId.get("fast-task") as any).routing.source).toBe("automatic");
    expect((byId.get("fast-task") as any).routing.origin).toBe("local");
    expect((byId.get("fast-task") as any).scheduling.poolKey).toBe(
      "model-host:local:local-host",
    );
    expect((byId.get("strong-task") as any).modelTitle).toBe("Strong SSH");
    expect((byId.get("strong-task") as any).routing.source).toBe("automatic");
    expect((byId.get("strong-task") as any).routing.origin).toBe("ssh");
    expect((byId.get("strong-task") as any).scheduling.poolKey).toBe(
      "model-host:ssh:gpu-host",
    );
    expect((byId.get("strong-task") as any).scheduling.capacityStatus).toBe(
      "trusted",
    );
  });

  it("excludes a model that cannot fit the actual worker output reserve", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(
      true,
      [],
      "Deny",
      true,
      false,
      "-output-reserve",
    ) as any;
    const smallContext = {
      ...state.llm,
      title: "Small Context",
      model: "small-context",
      contextLength: 4096,
      routing: { tier: "fast" },
      async *streamChat() {
        throw new Error("An ineligible model must never execute");
      },
    };
    const parent = {
      ...state.llm,
      title: "Parent Balanced",
      model: "parent-balanced",
      contextLength: 32768,
      routing: { tier: "balanced" },
    };
    state.config.modelsByRole.chat = [smallContext, parent];
    state.config.selectedModelByRole.chat = parent;
    state.llm = parent;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;

    const items = await delegateResearchImpl(
      {
        plan: {
          ...plan,
          subtasks: [
            plan.subtasks[0],
            { ...plan.subtasks[1], dependencies: [] },
          ],
        },
      },
      state,
    );
    const parsed = JSON.parse(items[0].content);

    expect(parsed.workers).toHaveLength(2);
    expect(parsed.workers[0].modelTitle).toBe("Parent Balanced");
    expect(parsed.workers[0].routing.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: "Small Context",
          reasons: expect.arrayContaining([
            expect.stringContaining("context too small"),
          ]),
        }),
      ]),
    );
  });

  it("blocks vision-required subtasks until Phase A transports image payloads", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    let visionCalls = 0;
    const visionModel = {
      ...state.llm,
      title: "Vision capable",
      model: "vision-capable",
      capabilities: { tools: true, uploadImage: true },
      async *streamChat() {
        visionCalls += 1;
        yield { role: "assistant", content: "" };
        return { role: "assistant", content: "" };
      },
    };
    state.llm = visionModel;
    state.config.modelsByRole.chat = [visionModel];
    state.config.selectedModelByRole.chat = visionModel;

    const visionPlan = {
      schemaVersion: 1,
      objective: "Inspect one visual and one dependent text area",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "visual-inspection",
          objective: "Inspect the supplied image evidence",
          dependencies: [],
          requiresVision: true,
        },
        {
          ...plan.subtasks[1],
          id: "follow-up",
          objective: "Summarize the visual findings",
          dependencies: ["visual-inspection"],
        },
      ],
    };

    const items = await delegateResearchImpl({ plan: visionPlan }, state);
    const parsed = JSON.parse(items[0].content);
    const visual = parsed.workers.find(
      (worker: any) => worker.workerId === "visual-inspection",
    );
    const followUp = parsed.workers.find(
      (worker: any) => worker.workerId === "follow-up",
    );

    expect(parsed.workersStarted).toBe(0);
    expect(visionCalls).toBe(0);
    expect(visual.status).toBe("blocked");
    expect(visual.decisionReason).toContain(
      "Phase A workers currently support text-only",
    );
    expect(visual.decisionReason).toContain("No worker started");
    expect(followUp.status).toBe("blocked");
  });

  it("blocks a remote task over its own cost budget before launching that worker", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(true, [], "Deny", true) as any;
    const local = state.llm;
    const remoteCalls: string[] = [];
    const remoteStrong = {
      title: "Remote Strong",
      model: "remote-strong",
      providerName: "openai",
      apiBase: "https://models.gpu-host.example/v1",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: {
        tier: "strong",
        pricing: {
          inputPerMillion: 100,
          outputPerMillion: 100,
          source: "benchmark-config",
          asOf: "2026-12-01",
        },
      },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        remoteCalls.push("remote");
        yield { role: "assistant", content: "" };
        return { role: "assistant", content: "" };
      },
    };
    local.routing = {
      tier: "balanced",
      pricing: {
        inputPerMillion: 100,
        outputPerMillion: 100,
        source: "benchmark-config",
        asOf: "2026-12-01",
      },
    };
    state.config.modelsByRole.chat = [local, remoteStrong];
    state.config.selectedModelByRole.chat = local;
    state.config.experimental.enableModelRouting = true;
    state.config.experimental.enableModelRoutingTrace = true;

    const costBoundPlan = {
      schemaVersion: 1,
      objective: "Inspect a high-risk area and a separate text-only area",
      subtasks: [
        {
          ...plan.subtasks[0],
          id: "remote-over-budget",
          objective: "Inspect the high-risk evidence",
          dependencies: [],
          risk: "high",
          budget: {
            contextTokens: 8000,
            toolCalls: 8,
            timeSeconds: 180,
            costUsd: 0.0001,
          },
        },
        {
          ...plan.subtasks[1],
          id: "local-text",
          objective: "Inspect a separate text-only area",
          dependencies: [],
          risk: "low",
        },
      ],
    };

    const items = await delegateResearchImpl({ plan: costBoundPlan }, state);
    const parsed = JSON.parse(items[0].content);
    const byId = new Map(
      parsed.workers.map((worker: any) => [worker.workerId, worker]),
    );
    const rejected = byId.get("remote-over-budget") as any;

    expect(rejected.status).toBe("blocked");
    expect(rejected.decisionReason).toContain("no eligible model");
    expect(rejected.decisionReason).toContain("estimated cost exceeds cap");
    expect(rejected.modelTitle).toBe("Not assigned");
    expect(remoteCalls).toEqual([]);

    const localWorker = byId.get("local-text") as any;
    expect(localWorker.status).toBe("blocked");
    expect(localWorker.modelTitle).toBe("Fake");
    expect(parsed.workersStarted).toBe(1);
  });

  it("keeps an unconfigured remote host serial instead of treating the default worker cap as capacity", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const state = extras(
      true,
      [],
      "Deny",
      true,
      false,
      "-remote-serial",
    ) as any;
    let active = 0;
    let maxActive = 0;
    const remote = {
      ...state.llm,
      title: "Remote self-hosted",
      model: "remote-worker",
      providerName: "openai",
      apiBase: "https://research-host.example.test/v1",
      origin: undefined,
      originName: undefined,
      async *streamChat() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "remote-submit",
                type: "function",
                function: {
                  name: "submit_result",
                  arguments: JSON.stringify({
                    status: "blocked",
                    summary: "",
                    findings: [],
                    filesRead: [],
                    blockers: ["evidence unavailable"],
                  }),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        } finally {
          active -= 1;
        }
      },
    };
    state.config.modelsByRole.chat = [remote];
    state.config.selectedModelByRole.chat = remote;
    state.llm = remote;
    delete state.config.experimental.subagentsMaxWorkers;
    delete state.config.experimental.workerCapacity;

    const independentPlan = {
      schemaVersion: 1,
      objective: "Inspect two independent remote areas",
      subtasks: [
        { ...plan.subtasks[0], dependencies: [] },
        { ...plan.subtasks[1], dependencies: [] },
      ],
    };

    const items = await delegateResearchImpl({ plan: independentPlan }, state);
    const parsed = JSON.parse(items[0].content);

    expect(parsed.workersStarted).toBe(2);
    expect(maxActive).toBe(1);
    expect(
      parsed.workers.every(
        (worker: any) =>
          worker.scheduling.origin === "remote" &&
          worker.scheduling.capacityStatus === "unknown" &&
          worker.scheduling.resourceLimit === 1 &&
          worker.scheduling.poolKey ===
            "model-host:remote:research-host.example.test",
      ),
    ).toBe(true);
  });

  async function replanArg(requestedMode?: string) {
    const { validateDecompositionPlan } =
      await import("../../internal/subagents/decompositionPlan");
    const validation = validateDecompositionPlan(plan);
    if (!validation.ok) throw new Error("plan");
    const proposed = structuredClone(plan);
    proposed.subtasks[1].objective = "Trace b revised";
    return {
      previousPlan: plan,
      plan: proposed,
      previousPlanVersion: 1,
      requestedMode,
      originatingChecks: [
        {
          schemaVersion: 1,
          id: "evidence",
          type: "evidence",
          runId: "plan-t1",
          attempt: 1,
          revision: validation.planHash,
          cwd: "/tmp/ws",
          procedureKind: "procedure",
          procedure: "check evidence",
          startedAt: 1,
          endedAt: 2,
          exitStatus: null,
          outcome: "FAIL",
          evidenceKind: "executed",
          output: "missing evidence",
          outputTruncated: false,
          artifactRefs: [],
          reason: "Required evidence location is missing.",
          required: true,
        },
      ],
    };
  }

  it("replan denial blocks with zero workers and approval state", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { replan: await replanArg() },
      extras(true, [], "Deny"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.repairReplan.approval.status).toBe("denied");
    expect(parsed.repairReplan.blocked.nextAction).toContain("no workers");
  });

  it("stale replan evidence is rejected before approval", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const arg = await replanArg();
    arg.originatingChecks[0].revision = "stale-hash";
    const items = await delegateResearchImpl(
      { replan: arg },
      extras(true, [], "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.notice).toContain("not an executed failure");
  });

  it("approved read-to-write still routes only through M5, zero read workers", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const items = await delegateResearchImpl(
      { replan: await replanArg("write") },
      extras(true, [], "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.mode).toBe("blocked");
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.repairReplan.approval.status).toBe("approved");
    expect(parsed.notice).toContain("M5 isolation boundary");
  });

  it("approved scope replan executes plan version 2 sequentially", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    const partials: unknown[] = [];
    const items = await delegateResearchImpl(
      { replan: await replanArg() },
      extras(true, partials, "Allow"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(parsed.repairReplan.planVersion).toBe(2);
    expect(parsed.repairReplan.replanCount).toBe(1);
    expect(parsed.repairReplan.approval.status).toBe("approved");
    expect(parsed.workersStarted).toBe(1);
    expect(JSON.stringify(partials)).toContain("Waiting for replan approval");
  });
});

describe("delegate_research exact Plan Act shape", () => {
  it("emits valid terminal snapshots for completed blocked failed workers and does not redispatch", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { delegateResearchImpl } = await import("./delegateResearch");
    const calls: string[] = [];
    const statusByTask: Record<string, string> = {
      frontend: "completed",
      backend: "blocked",
      docs: "failed",
    };
    const makeModel = (overrides: Record<string, unknown>) => ({
      title: "LFM2.5 GTX Local",
      model: "lfm2-5-gtx",
      providerName: "llamarack",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
      originName: "Local",
      trainedContextLength: 32768,
      knownContextLength: 32768,
      effectiveContextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: {
        parallelSlots: 1,
        contextPerSlot: 32768,
        devices: [{ id: "gpu0", vramFreeMiB: 7000, vramTotalMiB: 8192 }],
      },
      modelIdentity: {
        id: "model:v1:llamarack:local:Local:lfm2-5-gtx",
        upstreamId: "lfm2-5-gtx",
        displayName: "LFM2.5 GTX Local",
        publishable: true,
        legacyAliases: [],
        metadata: {},
      },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: { content: unknown; role?: string }[]) {
        const text = JSON.stringify(messages);
        const taskId = text.includes("Review frontend separately")
          ? "frontend"
          : text.includes("Review backend separately")
            ? "backend"
            : "docs";
        calls.push(`${String(overrides.model ?? "lfm2-5-gtx")}:${taskId}`);
        const alreadyRead = messages.some((message) => message.role === "tool");
        if (taskId === "frontend" && !alreadyRead) {
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "read-frontend",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: JSON.stringify({ filepath: "a.ts" }),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        }
        const status = statusByTask[taskId];
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `submit-${taskId}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status,
                  summary:
                    status === "completed"
                      ? "Frontend evidence verified."
                      : `${taskId} could not complete.`,
                  findings:
                    status === "completed"
                      ? [
                          {
                            claim: "Frontend evidence is present.",
                            evidence: [
                              {
                                path: "a.ts",
                                line: 1,
                                observation: "seen",
                              },
                            ],
                          },
                        ]
                      : [],
                  filesRead: status === "completed" ? ["a.ts"] : [],
                  blockers:
                    status === "completed"
                      ? []
                      : [`${taskId} evidence unavailable`],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
      ...overrides,
    });
    const local = makeModel({});
    const sshA = makeModel({
      title: "Qwen3 Coder ai-pc",
      model: "qwen3-coder-ai-pc",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "ai-pc",
      modelIdentity: {
        id: "model:v1:llamarack:ssh:ai-pc:qwen3-coder-ai-pc",
        upstreamId: "qwen3-coder-ai-pc",
        displayName: "Qwen3 Coder ai-pc",
        publishable: true,
        legacyAliases: [],
        metadata: {},
      },
    });
    const sshB = makeModel({
      title: "LFM2.5 ai-pc",
      model: "lfm2-5-ai-pc",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "ai-pc",
      modelIdentity: {
        id: "model:v1:llamarack:ssh:ai-pc:lfm2-5-ai-pc",
        upstreamId: "lfm2-5-ai-pc",
        displayName: "LFM2.5 ai-pc",
        publishable: true,
        legacyAliases: [],
        metadata: {},
      },
    });
    const exactPlan = {
      schemaVersion: 1,
      objective:
        "Review frontend backend docs separately, cross-check verified evidence, do not edit.",
      subtasks: ["frontend", "backend", "docs"].map((id) => ({
        id: `review-${id}`,
        objective: `Review ${id} separately with exact file evidence. Do not edit.`,
        acceptanceCriteria: ["exact file evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 32768, toolCalls: 8, timeSeconds: 300 },
      })),
    };
    const partials: { contextItems: { content: string }[] }[] = [];
    const state = {
      config: {
        modelsByRole: { chat: [local, sshA, sshB] },
        selectedModelByRole: { chat: local },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableSubagentsPhaseC: true,
        },
      },
      sessionId: "exact-plan-session",
      toolCallId: "exact-plan-tool",
      abortSignal: new AbortController().signal,
      internalOptions: { waitForCompletion: true, autoFleet: true },
      onPartialOutput: (output: never) => partials.push(output),
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        fileExists: async () => true,
        showToast: async () => "Deny",
      },
      llm: local,
    } as never;
    liveModels([local, sshA, sshB]);
    const items = await delegateResearchImpl({ plan: exactPlan }, state);
    clearLiveModels();
    const parsed = JSON.parse(items[0].content);
    expect(parseWorkerRunSnapshot(items[0].content)).toBeDefined();
    for (const partial of partials) {
      expect(
        parseWorkerRunSnapshot(partial.contextItems[0].content),
      ).toBeDefined();
    }
    expect(parsed.workersStarted).toBe(3);
    expect(
      Object.fromEntries(
        parsed.workers.map((worker: any) => [worker.workerId, worker.status]),
      ),
    ).toEqual({
      "review-frontend": "completed",
      "review-backend": "blocked",
      "review-docs": "failed",
    });
    expect(parsed.status).toBe("partial");
    expect(typeof parsed.synthesis).toBe("string");
    expect(parsed.synthesisState.status).toBe("partial");
    expect(
      parsed.synthesisState.subtasks.map((task: any) => task.status).sort(),
    ).toEqual(["blocked", "completed", "failed"]);
    expect(parsed.synthesisState.status).toBe("partial");
    expect(JSON.stringify(parsed.synthesisState)).not.toContain("in_progress");
    expect(parsed.synthesisState.completedDependencies).toEqual([
      expect.objectContaining({
        id: "review-frontend",
        title: expect.stringContaining("frontend"),
      }),
    ]);
    expect(
      parsed.synthesisState.blockedDependencies
        .map((dep: any) => dep.id)
        .sort(),
    ).toEqual(["review-backend", "review-docs"]);
    for (const dep of parsed.synthesisState.blockedDependencies) {
      expect(dep.title).toBeTruthy();
      expect(dep.blocker).toBeTruthy();
    }
    expect(
      parsed.workers.map((worker: any) => worker.fleet?.machine).sort(),
    ).toEqual(["Local", "ai-pc", "ai-pc"]);
    for (const worker of parsed.workers) {
      expect(worker.fleet.modelIdentityId).toContain("model:v1:llamarack:");
      expect(worker.fleet.modelId).not.toMatch(/^fleet-[ab]$/);
      expect(worker.fleet.context.allocatedTokens).toBe(32768);
      expect(worker.result.status).toBe(worker.status);
    }
    const terminalPartial = JSON.parse(
      partials.at(-1)!.contextItems[0].content,
    );
    expect(terminalPartial.runId).toBe(parsed.runId);
    expect(terminalPartial.status).toBe("partial");
    expect(typeof terminalPartial.synthesis).toBe("string");
    expect(terminalPartial.synthesisState.status).toBe("partial");
    expect(terminalPartial.workersStarted).toBe(3);
    expect(terminalPartial.notice).toContain("partial");
    expect(
      terminalPartial.workers.every((worker: any) =>
        ["completed", "blocked", "failed"].includes(worker.status),
      ),
    ).toBe(true);
    const journalFile = path.join(
      process.env.CONTINUE_GLOBAL_DIR ?? "",
      "subagent-journal",
      "events.jsonl",
    );
    const journalEvents = fs.existsSync(journalFile)
      ? fs
          .readFileSync(journalFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter(
            (event: any) =>
              event.runId === parsed.runId && event.type === "run_completed",
          )
      : [];
    expect(journalEvents).toHaveLength(1);
    expect(journalEvents[0].payload).toMatchObject({
      status: "partial",
      workersStarted: 3,
    });
    expect(journalEvents[0].payload.synthesisState.status).toBe("partial");
    expect(
      journalEvents[0].payload.synthesisState.blockedDependencies
        .map((dep: any) => dep.id)
        .sort(),
    ).toEqual(["review-backend", "review-docs"]);
    expect(
      journalEvents[0].payload.synthesisState.completedDependencies.map(
        (dep: any) => dep.id,
      ),
    ).toEqual(["review-frontend"]);
    const callCount = calls.length;
    const partialCount = partials.length;
    const duplicate = await delegateResearchImpl({ plan: exactPlan }, state);
    expect(JSON.parse(duplicate[0].content).runId).toBe(parsed.runId);
    expect(calls).toHaveLength(callCount);
    expect(partials).toHaveLength(partialCount);
    const reloadDuplicate = await delegateResearchImpl({ plan: exactPlan }, {
      ...(state as object),
      toolCallId: "exact-plan-tool-reload",
    } as never);
    const reloadParsed = JSON.parse(reloadDuplicate[0].content);
    expect(reloadParsed.runId).toBe(parsed.runId);
    expect(reloadParsed.toolCallId).toBe("exact-plan-tool-reload");
    expect(reloadParsed.status).toBe("partial");
    expect(calls).toHaveLength(callCount);
    const frontendCalls = calls.filter((call) =>
      call.endsWith(":frontend"),
    ).length;
    liveModels([local, sshA, sshB]);
    const resumed = await delegateResearchImpl(
      { plan: exactPlan, resume: true },
      { ...(state as object), toolCallId: "exact-plan-tool-resume" } as never,
    );
    clearLiveModels();
    const resumedParsed = JSON.parse(resumed[0].content);
    expect(resumedParsed.toolCallId).toBe("exact-plan-tool-resume");
    expect(resumedParsed.status).toBe("partial");
    expect(calls.filter((call) => call.endsWith(":frontend"))).toHaveLength(
      frontendCalls,
    );
    expect(
      Object.fromEntries(
        resumedParsed.workers.map((worker: any) => [
          worker.workerId,
          worker.attempt,
        ]),
      ),
    ).toEqual({
      "review-frontend": 1,
      "review-backend": 2,
      "review-docs": 2,
    });
    expect(
      resumedParsed.workers.find(
        (worker: any) => worker.workerId === "review-frontend",
      ).result,
    ).toEqual(
      parsed.workers.find(
        (worker: any) => worker.workerId === "review-frontend",
      ).result,
    );
    const callsBeforeRegenerated = calls.length;
    const regeneratedPlan = {
      ...exactPlan,
      subtasks: exactPlan.subtasks.map((task) => ({
        ...task,
        id: `${task.id}-regenerated-8ae0`,
        objective: task.objective.replace(
          "separately with exact file evidence. Do not edit.",
          "area separately, exact file evidence, no edits.",
        ),
      })),
    };
    const regenerated = await delegateResearchImpl({ plan: regeneratedPlan }, {
      ...(state as object),
      toolCallId: "exact-plan-tool-regenerated",
    } as never);
    const regeneratedParsed = JSON.parse(regenerated[0].content);
    expect(calls).toHaveLength(callsBeforeRegenerated);
    expect(regeneratedParsed.runId).toBe(parsed.runId);
    expect(regeneratedParsed.toolCallId).toBe("exact-plan-tool-regenerated");
    expect(regeneratedParsed.status).toBe("partial");
    expect(
      regeneratedParsed.workers.map((worker: any) => worker.workerId).sort(),
    ).toEqual([
      "review-backend-regenerated-8ae0",
      "review-docs-regenerated-8ae0",
      "review-frontend-regenerated-8ae0",
    ]);
    expect(
      regeneratedParsed.synthesisState.subtasks
        .map((task: any) => task.id)
        .sort(),
    ).toEqual([
      "review-backend-regenerated-8ae0",
      "review-docs-regenerated-8ae0",
      "review-frontend-regenerated-8ae0",
    ]);
    expect(
      regeneratedParsed.workers.find(
        (worker: any) => worker.workerId === "review-frontend-regenerated-8ae0",
      ).result,
    ).toEqual(
      parsed.workers.find(
        (worker: any) => worker.workerId === "review-frontend",
      ).result,
    );
  });
});

describe("delegate_research auto fleet placement", () => {
  it("runs independent workers concurrently across live local and SSH machines only", async () => {
    process.env.CONTINUE_GLOBAL_DIR = "/tmp/akho-fleet-test-empty";
    const { delegateResearchImpl, fleetPlacementModels } =
      await import("./delegateResearch");
    let active = 0;
    let maxActive = 0;
    const started: string[] = [];
    const makeModel = (overrides: Record<string, unknown>) => ({
      title: "model-local",
      model: "model-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      knownContextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: { content: unknown; role?: string }[]) {
        const text = JSON.stringify(messages);
        const taskId = text.includes("Trace b")
          ? "b"
          : text.includes("Trace c")
            ? "c"
            : "a";
        const alreadyRead = messages.some((message) => message.role === "tool");
        if (!alreadyRead) {
          started.push(taskId);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 60));
          active -= 1;
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: `read-${taskId}`,
                type: "function",
                function: {
                  name: "read_file",
                  arguments: JSON.stringify({ filepath: "a.ts" }),
                },
              },
            ],
          };
          return { role: "assistant", content: "" };
        }
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${taskId}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "completed",
                  summary: `done ${taskId}`,
                  findings: [
                    {
                      claim: `finding ${taskId}`,
                      evidence: [
                        { path: "a.ts", line: 1, observation: "seen" },
                      ],
                    },
                  ],
                  filesRead: ["a.ts"],
                  blockers: [],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
      ...overrides,
    });
    const local = makeModel({});
    const ssh = makeModel({
      title: "model-ssh",
      model: "model-ssh",
      apiBase: "http://127.0.0.1:18100",
      origin: "ssh",
      originName: "gpu-box",
    });
    const disconnected = makeModel({
      title: "model-off",
      model: "model-off",
      apiBase: "http://127.0.0.1:18101",
      origin: "ssh",
      originName: "off-box",
      unavailable: true,
    });
    const missingMachine = makeModel({
      title: "model-anon",
      model: "model-anon",
      apiBase: "http://127.0.0.1:18102",
      origin: "ssh",
    });
    const noTools = makeModel({
      title: "model-notools",
      model: "model-notools",
      capabilities: { tools: false, uploadImage: false },
    });
    const models = [local, ssh, disconnected, missingMachine, noTools];
    liveModels(models);
    expect(
      fleetPlacementModels(models as never, local as never).map(
        (model: { model: string }) => model.model,
      ),
    ).toEqual(["model-local", "model-ssh"]);
    const sshUnknownTools = makeModel({
      title: "model-ssh-unknown-tools",
      model: "model-ssh-unknown-tools",
      providerName: "openai",
      apiBase: "http://127.0.0.1:18103/v1",
      origin: "ssh",
      originName: "gpu-box",
      capabilities: undefined,
    });
    liveModels([local, sshUnknownTools, noTools]);
    expect(
      fleetPlacementModels(
        [local, sshUnknownTools, noTools] as never,
        local as never,
      ).map((model: { model: string }) => model.model),
    ).toEqual(["model-local", "model-ssh-unknown-tools"]);
    liveModels(models);

    const fleetPlan = {
      schemaVersion: 1,
      objective: "Trace areas",
      subtasks: ["a", "b", "c"].map((id) => ({
        id,
        objective: `Trace ${id}`,
        acceptanceCriteria: ["evidence"],
        dependencies: id === "b" ? ["a"] : [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
      })),
    };
    const partials: { contextItems: { content: string }[] }[] = [];
    const items = await delegateResearchImpl({ plan: fleetPlan }, {
      config: {
        modelsByRole: { chat: models },
        selectedModelByRole: { chat: local },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableParallelReadOnlyWorkers: false,
        },
      },
      sessionId: "fleet-session",
      toolCallId: "fleet-tool",
      abortSignal: new AbortController().signal,
      internalOptions: { waitForCompletion: true, autoFleet: true },
      onPartialOutput: (output: never) => partials.push(output),
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        fileExists: async () => true,
        showToast: async () => "Deny",
      },
      llm: local,
    } as never);
    const parsed = JSON.parse(items[0].content);
    expect(maxActive).toBe(2);
    expect(started.indexOf("b")).toBeGreaterThan(started.indexOf("a"));
    expect(parsed.workersStarted).toBe(3);
    const machines = parsed.workers.map(
      (worker: { fleet?: { machine: string } }) => worker.fleet?.machine,
    );
    expect(new Set(machines)).toEqual(new Set(["Local", "gpu-box"]));
    for (const worker of parsed.workers) {
      expect(worker.fleet).toMatchObject({
        agentId: worker.workerId,
        task: `Trace ${worker.workerId} for: Trace areas. Return exact file evidence.`,
        status: "completed",
        resultSummary: `done ${worker.workerId}`,
      });
      expect(worker.fleet.modelId).toBeTruthy();
      expect(worker.fleet.endpointId).toBeTruthy();
    }
    const firstSnapshot = JSON.parse(partials[0].contextItems[0].content);
    expect(
      firstSnapshot.workers.map(
        (worker: { fleet?: { machine: string; status: string } }) =>
          worker.fleet?.machine,
      ),
    ).toContain("gpu-box");
    expect(firstSnapshot.blockers).toEqual([]);
    clearLiveModels();
  });

  it("delegated tasks without a plan spread across local and SSH pools", async () => {
    const { delegateResearchImpl } = await import("./delegateResearch");
    let active = 0;
    let maxActive = 0;
    const makeModel = (overrides: Record<string, unknown>) => ({
      title: "model-local",
      model: "model-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      knownContextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 60));
        active -= 1;
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-submit",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "completed",
                  summary: "done",
                  findings: [],
                  filesRead: [],
                  blockers: [],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
      ...overrides,
    });
    const local = makeModel({});
    const ssh = makeModel({
      title: "model-ssh",
      model: "model-ssh",
      apiBase: "http://127.0.0.1:18100",
      origin: "ssh",
      originName: "gpu-box",
    });
    const extrasFor = (sessionId: string) =>
      ({
        config: {
          modelsByRole: { chat: [local, ssh] },
          selectedModelByRole: { chat: ssh },
          experimental: { enableSubagentsPhaseA: true },
        },
        sessionId,
        toolCallId: sessionId + "-tool",
        abortSignal: new AbortController().signal,
        ide: {
          getWorkspaceDirs: async () => ["/tmp/ws"],
          readFile: async () => "line1",
          showToast: async () => "Deny",
        },
        llm: ssh,
      }) as never;
    liveModels([local, ssh]);
    const items = await delegateResearchImpl(
      {
        tasks: [
          { title: "Trace a", prompt: "Trace a, no tools" },
          { title: "Trace b", prompt: "Trace b, no tools" },
        ],
      },
      extrasFor("fleet-tasks-session"),
    );
    const parsed = JSON.parse(items[0].content);
    expect(maxActive).toBe(2);
    expect(
      new Set(parsed.workers.map((worker: any) => worker.fleet?.machine)),
    ).toEqual(new Set(["gpu-box", "Local"]));
    expect(
      new Set(parsed.workers.map((worker: any) => worker.scheduling?.poolKey)),
    ).toEqual(
      new Set(["model-host:ssh:gpu-box", "model-host:local:local-host"]),
    );
    for (const worker of parsed.workers) {
      expect(worker.scheduling.capacityStatus).not.toBe("unknown");
      expect(worker.scheduling.resourceLimit).toBe(1);
    }
    expect(parsed.capacity.status).not.toBe("unknown");

    maxActive = 0;
    const single = await delegateResearchImpl(
      { tasks: [{ title: "Trace a", prompt: "Trace a, no tools" }] },
      extrasFor("fleet-single-session"),
    );
    const singleParsed = JSON.parse(single[0].content);
    expect(singleParsed.workers).toHaveLength(1);
    expect(singleParsed.workers[0].fleet.machine).toBe("gpu-box");
    clearLiveModels();
  });
});

describe("chooseFleetModel placement discipline", () => {
  it("uses a live local tool model with a smaller window instead of pinning every worker to the selected SSH model", async () => {
    const { chooseFleetModel, fleetMachineForModel } =
      await import("./delegateResearch");
    const base = {
      providerName: "ollama",
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
    };
    const ssh = {
      ...base,
      title: "lfm3 ssh",
      model: "lfm3",
      apiBase: "http://127.0.0.1:18100",
      origin: "ssh",
      originName: "ai-pc",
      knownContextLength: 32768,
      effectiveContextLength: 32768,
    };
    const local = {
      ...base,
      title: "lfm3 local",
      model: "lfm3-local",
      apiBase: "http://localhost:11434",
      knownContextLength: 8192,
      effectiveContextLength: 8192,
    };
    liveModels([ssh, local]);
    const assigned = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const picked = chooseFleetModel({
        task: { budget: { contextTokens: 16000 } },
        models: [ssh, local] as never,
        selected: ssh as never,
        assignedByMachine: assigned,
        capacityForMachine: () => 1,
      }) as unknown as { title: string; origin?: string; originName?: string };
      picks.push(fleetMachineForModel(picked as never));
      const machine = picks[picks.length - 1];
      assigned.set(machine, (assigned.get(machine) ?? 0) + 1);
    }
    expect(picks).toContain("Local");
    expect(picks).toContain("ai-pc");
    expect(
      picks.filter((pick) => pick === "Local").length,
    ).toBeGreaterThanOrEqual(1);
    clearLiveModels();
  });
});

describe("fleet instance placement", () => {
  it("spreads workers across distinct model instances on one machine", async () => {
    const { chooseFleetModel } = await import("./delegateResearch");
    const base = {
      providerName: "llamarack",
      capabilities: { tools: true },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      trainedContextLength: 32768,
      knownContextLength: 32768,
      routing: { parallelSlots: 1, contextPerSlot: 32768 },
    };
    const local = {
      ...base,
      title: "local-instance",
      model: "local-instance",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
      originName: "Local",
    };
    const instanceA = {
      ...base,
      title: "instance-a (gpu-box)",
      model: "instance-a",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
    };
    const instanceB = {
      ...base,
      title: "instance-b (gpu-box)",
      model: "instance-b",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
    };
    liveModels([local, instanceA, instanceB]);
    const assigned = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const picked = chooseFleetModel({
        task: { budget: { contextTokens: 32768 } },
        models: [local, instanceA, instanceB] as never,
        selected: local as never,
        assignedByMachine: assigned,
        capacityForMachine: () => 1,
        workerCount: 3,
        minContextTokens: 32768,
      }) as unknown as { model: string; originName?: string };
      picks.push(picked.model);
      const machine = picked.originName ?? "Local";
      assigned.set(machine, (assigned.get(machine) ?? 0) + 1);
    }
    expect(new Set(picks).size).toBe(3);
    expect(picks).toContain("instance-a");
    expect(picks).toContain("instance-b");
    expect(picks).toContain("local-instance");
    clearLiveModels();
  });
});

describe("measured fleet placement majority", () => {
  it("gives the stronger measured device the majority at 32K", async () => {
    const { chooseFleetModel, fleetMachineForModel } =
      await import("./delegateResearch");
    const base = {
      providerName: "ollama",
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      trainedContextLength: 128000,
      loadedContextLength: 8192,
      effectiveContextLength: 8192,
      modelWeightsMiB: 5000,
      kvCacheBytesPerToken: 131072,
    };
    const weak = {
      ...base,
      title: "weak",
      model: "m-weak",
      apiBase: "http://localhost:11434",
      routing: {
        devices: [{ id: "gpu0", vramFreeMiB: 7192, vramTotalMiB: 12288 }],
      },
    };
    const strong = {
      ...base,
      title: "strong",
      model: "m-strong",
      apiBase: "http://127.0.0.1:18100",
      origin: "ssh",
      originName: "remote-box",
      routing: {
        devices: [{ id: "gpu0", vramFreeMiB: 15480, vramTotalMiB: 20480 }],
      },
    };
    liveModels([weak, strong]);
    const assigned = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const picked = chooseFleetModel({
        task: { budget: { contextTokens: 32768 } },
        models: [weak, strong] as never,
        selected: weak as never,
        assignedByMachine: assigned,
        capacityForMachine: () => 1,
        workerCount: 4,
      });
      const machine = fleetMachineForModel(picked!);
      picks.push(machine);
      assigned.set(machine, (assigned.get(machine) ?? 0) + 1);
    }
    expect(picks.filter((pick) => pick === "remote-box").length).toBe(3);
    expect(picks.filter((pick) => pick === "Local").length).toBe(1);
    clearLiveModels();
  });
});

describe("fleet provider priority", () => {
  it("auto fleet chooses preferred over legacy and does not silently fall back", async () => {
    const { chooseFleetModel } = await import("./delegateResearch");
    const base = {
      capabilities: { tools: true },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      trainedContextLength: 128000,
      knownContextLength: 32768,
    };
    const legacy = {
      ...base,
      title: "legacy",
      model: "m-legacy",
      providerName: "ollama",
      apiBase: "http://127.0.0.1:18100",
      origin: "ssh",
      originName: "remote-box",
    };
    const preferred = {
      ...base,
      title: "preferred",
      model: "m-pref",
      providerName: "llamarack",
      apiBase: "http://llamarack:8000/v1/",
    };
    liveModels([legacy, preferred]);
    const args = {
      task: { budget: { contextTokens: 32768 } },
      assignedByMachine: new Map(),
      capacityForMachine: () => 4,
      workerCount: 3,
    };
    expect(
      chooseFleetModel({
        ...args,
        models: [legacy, preferred] as never,
        selected: preferred as never,
      }),
    ).toBe(preferred);
    const down = { ...preferred, unavailable: true };
    expect(
      chooseFleetModel({
        ...args,
        models: [legacy, down] as never,
        selected: preferred as never,
      }),
    ).toBe(preferred);
    expect(
      chooseFleetModel({
        ...args,
        models: [legacy, down] as never,
        selected: legacy as never,
      }),
    ).toBe(legacy);
    clearLiveModels();
  });

  it("excludes disconnected or stale SSH and falls back local or blocks", async () => {
    const { chooseFleetModel, fleetPlacementModels } =
      await import("./delegateResearch");
    const base = {
      providerName: "llamarack",
      capabilities: { tools: true },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      trainedContextLength: 32768,
      knownContextLength: 32768,
    };
    const local = {
      ...base,
      title: "fallback-local",
      model: "fallback-local",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
    };
    const staleSsh = {
      ...base,
      title: "stale-ssh",
      model: "stale-ssh",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
    };
    const args = {
      task: { budget: { contextTokens: 32768 } },
      assignedByMachine: new Map(),
      capacityForMachine: () => 1,
      workerCount: 1,
      minContextTokens: 32768,
    };
    clearLiveModels();
    expect(
      fleetPlacementModels([local, staleSsh] as never, staleSsh as never),
    ).toEqual([local]);
    expect(
      chooseFleetModel({
        ...args,
        models: [local, staleSsh] as never,
        selected: staleSsh as never,
      }),
    ).toBe(local);
    const smallLocal = { ...local, trainedContextLength: 8192 };
    expect(
      chooseFleetModel({
        ...args,
        models: [smallLocal, staleSsh] as never,
        selected: staleSsh as never,
      }),
    ).toBeUndefined();
    liveModels([local, { ...staleSsh, unavailable: true }]);
    expect(
      chooseFleetModel({
        ...args,
        models: [local, staleSsh] as never,
        selected: staleSsh as never,
      }),
    ).toBe(local);
    clearLiveModels();
  });
});

describe("fleet placement balance after idle SSH discovery ages", () => {
  it("balances three workers across local coordinator and stronger SSH replicas, queues excess, disconnect fail closed", async () => {
    const { chooseFleetModel, fleetPlacementModels } =
      await import("./delegateResearch");
    const base = {
      providerName: "llamarack",
      capabilities: { tools: true },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      trainedContextLength: 32768,
      knownContextLength: 32768,
      routing: { parallelSlots: 1, contextPerSlot: 32768 },
    };
    const local = {
      ...base,
      title: "Example Local 32K",
      model: "example-local-ctx32768",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
      originName: "Local",
    };
    const replicas = [1, 2, 3].map((n) => ({
      ...base,
      title: `Example CUDA0 32K replica ${n}`,
      model: `example-ctx32768-p1-cuda0-r${n}`,
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
    }));
    const noTools = {
      ...replicas[0],
      title: "Example No Tools replica 4",
      model: "example-ctx32768-p1-cuda0-r4",
      capabilities: { tools: false },
    };
    const smallContext = {
      ...replicas[0],
      title: "Example Small replica 5",
      model: "example-ctx8192-p1-cuda0-r5",
      trainedContextLength: 8192,
      knownContextLength: 8192,
      routing: { parallelSlots: 1, contextPerSlot: 8192 },
    };
    const models = [local, ...replicas, noTools, smallContext];
    snapshotProviderModels(
      models as never[],
      undefined,
      Date.now() - 120_000,
      (model) => modelSelectionKey(model as never),
    );
    expect(
      fleetPlacementModels(models as never, local as never).map(
        (model: { model: string }) => model.model,
      ),
    ).toEqual([
      local.model,
      ...replicas.map((model) => model.model),
      smallContext.model,
    ]);
    const assigned = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 5; i++) {
      const picked = chooseFleetModel({
        task: { budget: { contextTokens: 32768 } },
        models: models as never,
        selected: local as never,
        assignedByMachine: assigned,
        capacityForMachine: () => 1,
        workerCount: i < 3 ? 3 : 5,
        minContextTokens: 32768,
      }) as unknown as { model: string; originName?: string };
      picks.push(picked.model);
      const machine = picked.originName ?? "Local";
      assigned.set(machine, (assigned.get(machine) ?? 0) + 1);
    }
    expect(picks.slice(0, 3)).toEqual([
      replicas[0].model,
      local.model,
      replicas[1].model,
    ]);
    expect(new Set(picks.slice(0, 3)).size).toBe(3);
    expect(picks[3]).toBe(replicas[2].model);
    expect(picks[4]).toBe(replicas[0].model);
    expect(assigned.get("gpu-box")).toBe(4);
    expect(assigned.get("Local")).toBe(1);
    globalInferenceRegistry.disconnect(
      providerEndpointId(replicas[0] as never),
    );
    expect(
      fleetPlacementModels(models as never, local as never).map(
        (model: { model: string }) => model.model,
      ),
    ).toEqual([local.model]);
    expect(
      chooseFleetModel({
        task: { budget: { contextTokens: 32768 } },
        models: models as never,
        selected: local as never,
        assignedByMachine: new Map(),
        capacityForMachine: () => 1,
        workerCount: 3,
        minContextTokens: 32768,
      }),
    ).toBe(local);
    clearLiveModels();
  });
});

describe("fleet placement resident replicas before unloaded distinct models", () => {
  it("balances local plus two resident SSH replicas and never picks the unloaded large model while resident slots exist", async () => {
    const { chooseFleetModel } = await import("./delegateResearch");
    const base = {
      providerName: "llamarack",
      capabilities: { tools: true },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      trainedContextLength: 32768,
      knownContextLength: 32768,
      loadedContextLength: 32768,
      effectiveContextLength: 32768,
      modelWeightsMiB: 1200,
      kvCacheBytesPerToken: 32768,
      routing: {
        parallelSlots: 1,
        contextPerSlot: 32768,
        devices: [{ id: "gpu0", vramFreeMiB: 17670, vramTotalMiB: 20475 }],
      },
    };
    const local = {
      ...base,
      title: "Resident Local",
      model: "resident-local",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
      originName: "Local",
      routing: {
        parallelSlots: 1,
        contextPerSlot: 32768,
        devices: [{ id: "gpu0", vramFreeMiB: 7000, vramTotalMiB: 8192 }],
      },
    };
    const replicas = [1, 2].map((n) => ({
      ...base,
      title: `Resident Replica ${n}`,
      model: `resident-replica-${n}`,
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
    }));
    const unloadedLarge = {
      ...base,
      title: "Unloaded Large",
      model: "unloaded-large",
      apiBase: "http://127.0.0.1:18250/v1/",
      origin: "ssh",
      originName: "gpu-box",
      trainedContextLength: 262144,
      knownContextLength: 262144,
      loadedContextLength: undefined,
      effectiveContextLength: undefined,
      modelWeightsMiB: undefined,
      kvCacheBytesPerToken: undefined,
    };
    const models = [local, ...replicas, unloadedLarge];
    liveModels(models);
    const assigned = new Map<string, number>();
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const picked = chooseFleetModel({
        task: { budget: { contextTokens: 32768 } },
        models: models as never,
        selected: local as never,
        assignedByMachine: assigned,
        capacityForMachine: () => 1,
        workerCount: 3,
        minContextTokens: 32768,
      }) as unknown as { model: string; originName?: string };
      picks.push(picked.model);
      const machine = picked.originName ?? "Local";
      assigned.set(machine, (assigned.get(machine) ?? 0) + 1);
    }
    expect(picks.slice(0, 3).sort()).toEqual(
      ["resident-local", "resident-replica-1", "resident-replica-2"].sort(),
    );
    expect(picks).not.toContain("unloaded-large");
    clearLiveModels();
  });
});

describe("delegate_research plan durable claim restart gap-C", () => {
  it("duplicate plan after restart does not redispatch workers", async () => {
    const plan = {
      schemaVersion: 1,
      objective: "Trace areas restart",
      subtasks: [
        {
          id: "a",
          objective: "Trace a restart",
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
        },
        {
          id: "b",
          objective: "Trace b restart",
          acceptanceCriteria: ["evidence"],
          dependencies: ["a"],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
        },
      ],
    };
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    };
    const state = {
      config: {
        modelsByRole: { chat: [llm] },
        selectedModelByRole: { chat: llm },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
        },
      },
      sessionId:
        "s-dup-plan-restart-" + Math.random().toString(36).slice(2, 10),
      toolCallId: "t-dup-plan-restart",
      abortSignal: new AbortController().signal,
      onPartialOutput: () => undefined,
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        showToast: async () => "Deny",
      },
      llm,
    } as never;
    vi.resetModules();
    const { delegateResearchImpl } = await import("./delegateResearch");
    const first = await delegateResearchImpl({ plan }, state);
    expect(JSON.parse(first[0].content).workersStarted).toBe(1);
    vi.resetModules();
    const restarted = await import("./delegateResearch");
    const second = await restarted.delegateResearchImpl(
      { plan },
      { ...(state as any), toolCallId: "t-after-restart" },
    );
    const parsed = JSON.parse(second[0].content);
    expect(parsed.runId).toBe(JSON.parse(first[0].content).runId);
    expect(parsed.workersStarted).toBe(0);
    expect(parsed.workers.map((w: any) => w.status)).toEqual(
      JSON.parse(first[0].content).workers.map((w: any) => w.status),
    );
  });

  async function replanFixture(label: string) {
    const suffix = label + "-" + Math.random().toString(36).slice(2, 10);
    const plan = {
      schemaVersion: 1,
      objective: "Trace areas replan " + suffix,
      subtasks: [
        {
          id: "a",
          objective: "Trace a replan " + suffix,
          acceptanceCriteria: ["evidence"],
          dependencies: [],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
        },
        {
          id: "b",
          objective: "Trace b replan " + suffix,
          acceptanceCriteria: ["evidence"],
          dependencies: ["a"],
          requiredReadCapabilities: ["read_file"],
          risk: "low",
          budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
        },
      ],
    };
    const { validateDecompositionPlan } =
      await import("../../internal/subagents/decompositionPlan");
    const validation = validateDecompositionPlan(plan);
    if (!validation.ok) throw new Error("plan");
    const proposed = structuredClone(plan);
    proposed.subtasks[1].objective = "Trace b revised replan " + suffix;
    const arg = {
      previousPlan: plan,
      plan: proposed,
      previousPlanVersion: 1,
      originatingChecks: [
        {
          schemaVersion: 1,
          id: "evidence-" + suffix,
          type: "evidence",
          runId: "plan-original-" + suffix,
          attempt: 1,
          revision: validation.planHash,
          cwd: "/tmp/ws",
          procedureKind: "procedure",
          procedure: "check evidence",
          startedAt: 1,
          endedAt: 2,
          exitStatus: null,
          outcome: "FAIL",
          evidenceKind: "executed",
          output: "missing evidence",
          outputTruncated: false,
          artifactRefs: [],
          reason: "Required evidence location is missing.",
          required: true,
        },
      ],
    };
    let calls = 0;
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat() {
        calls += 1;
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  status: "blocked",
                  summary: "",
                  findings: [],
                  filesRead: [],
                  blockers: ["evidence unavailable"],
                }),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    };
    const state = {
      config: {
        modelsByRole: { chat: [llm] },
        selectedModelByRole: { chat: llm },
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableSubagentsPhaseC: true,
        },
      },
      sessionId: "s-replan-" + suffix,
      toolCallId: "t-replan-" + suffix,
      abortSignal: new AbortController().signal,
      onPartialOutput: () => undefined,
      ide: {
        getWorkspaceDirs: async () => ["/tmp/ws"],
        readFile: async () => "line1\nline2",
        showToast: async () => "Allow",
      },
      llm,
    } as never;
    return { arg, state, calls: () => calls };
  }

  it("concurrent duplicate replan calls run workers once", async () => {
    const { arg, state, calls } = await replanFixture("concurrent");
    vi.resetModules();
    const { delegateResearchImpl } = await import("./delegateResearch");
    const [first, second] = await Promise.all([
      delegateResearchImpl({ replan: arg }, state),
      delegateResearchImpl(
        { replan: arg },
        { ...(state as any), toolCallId: "t-replan-concurrent-duplicate" },
      ),
    ]);
    const firstParsed = JSON.parse(first[0].content);
    const secondParsed = JSON.parse(second[0].content);
    expect(firstParsed.workersStarted).toBe(1);
    expect(secondParsed.runId).toBe(firstParsed.runId);
    expect(calls()).toBe(1);
  });

  it("replan after the original plan in one session executes version 2", async () => {
    const { arg, state, calls } = await replanFixture("after-original");
    vi.resetModules();
    const { delegateResearchImpl } = await import("./delegateResearch");
    const original = await delegateResearchImpl(
      { plan: (arg as any).previousPlan },
      state,
    );
    const originalParsed = JSON.parse(original[0].content);
    const callsAfterOriginal = calls();
    const replanned = await delegateResearchImpl(
      { replan: arg },
      { ...(state as any), toolCallId: "t-replan-after-original" },
    );
    const replannedParsed = JSON.parse(replanned[0].content);
    expect(replannedParsed.runId).not.toBe(originalParsed.runId);
    expect(replannedParsed.repairReplan.planVersion).toBe(2);
    expect(replannedParsed.workersStarted).toBe(1);
    expect(calls()).toBeGreaterThan(callsAfterOriginal);
  });

  it("duplicate replan after restart does not redispatch workers", async () => {
    const { arg, state, calls } = await replanFixture("restart");
    vi.resetModules();
    const { delegateResearchImpl } = await import("./delegateResearch");
    const first = await delegateResearchImpl({ replan: arg }, state);
    const firstParsed = JSON.parse(first[0].content);
    expect(firstParsed.workersStarted).toBe(1);
    const callsAfterFirst = calls();
    vi.resetModules();
    const restarted = await import("./delegateResearch");
    const second = await restarted.delegateResearchImpl(
      { replan: arg },
      { ...(state as any), toolCallId: "t-replan-after-restart" },
    );
    const secondParsed = JSON.parse(second[0].content);
    expect(secondParsed.runId).toBe(firstParsed.runId);
    expect(secondParsed.workersStarted).toBe(0);
    expect(calls()).toBe(callsAfterFirst);
  });
});

describe("#133 Act handoff grounding truncation", () => {
  it("late verified evidence survives truncation over early unverified detail", () => {
    const packet = buildActHandoff({
      objective: "Fix",
      maxChars: 700,
      records: [
        {
          id: "a",
          status: "completed",
          result: {
            summary: "early ".repeat(80),
            findings: [
              {
                claim: "unverified claim ".repeat(20),
                evidence: [
                  {
                    path: "u.ts",
                    line: 1,
                    verified: false,
                    observation: "guess ".repeat(60),
                  },
                ],
              },
            ],
            filesRead: [],
            blockers: [],
          },
        },
        {
          id: "b",
          status: "completed",
          result: {
            summary: "done",
            findings: [
              {
                claim: "grounded",
                evidence: [
                  {
                    path: "v.ts",
                    line: 9,
                    verified: true,
                    observation: "seen",
                  },
                ],
              },
            ],
            filesRead: [],
            blockers: [],
          },
        },
        {
          id: "c",
          status: "blocked",
          result: {
            summary: "stuck",
            findings: [],
            filesRead: [],
            blockers: ["no access"],
          },
        },
      ],
    });
    expect(packet.length).toBeLessThanOrEqual(700);
    expect(packet).toContain("evidence verified: v.ts:9");
    expect(packet).toContain("open/blocked: c");
    expect(packet).toContain("ACT HANDOFF TRUNCATED");
  });
});
