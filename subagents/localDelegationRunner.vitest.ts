import { describe, expect, it, vi } from "vitest";

import type { DecompositionSubtask } from "../internal/subagents/decompositionPlan";
import { checkTypedWorkerResult } from "../internal/subagents/sequentialExecution";
import { emptyWorkerResult } from "../internal/subagents/workerResult";

import {
  createLocalDelegationSubtaskRunner,
  recoverLocalDelegations,
} from "./localDelegationRunner";

function subtask(
  overrides: Partial<DecompositionSubtask> = {},
): DecompositionSubtask {
  return {
    id: "sum",
    objective: "Summarize the supplied text",
    context: "Long supplied text",
    acceptanceCriteria: ["One sentence"],
    dependencies: [],
    requiredReadCapabilities: [],
    requiresVision: false,
    kind: "read",
    writeCapabilities: [],
    risk: "low",
    budget: { contextTokens: 4000, toolCalls: 2, timeSeconds: 30 },
    status: "pending",
    mode: "read-only",
    localDelegation: { kind: "summarization" },
    ...overrides,
  };
}

describe("local delegation plan runner", () => {
  it("dispatches eligible work, journals provenance, Akho accepts", async () => {
    const events: any[] = [];
    const nativeRunner = vi.fn(async () => {
      throw new Error("native should not run");
    });
    const callTool = vi.fn(async (tool: string) =>
      tool === "spawn_task"
        ? { task_id: "ext-1" }
        : { state: "completed", result: "Short summary" },
    );
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner,
      callTool,
      journal: { append: (event: any) => events.push(event) } as any,
      runId: "run-1",
    });
    const outcome = await runner({
      subtask: subtask(),
      prompt: "prompt",
      attempt: 1,
      signal: new AbortController().signal,
    });
    expect(outcome.result).toMatchObject({
      status: "completed",
      summary: "Short summary",
      provenance: {
        source: "local-swarm-mcp",
        externalTaskId: "ext-1",
        kind: "summarization",
      },
    });
    expect(checkTypedWorkerResult(outcome.result, subtask()).ok).toBe(true);
    expect(events.some((event) => event.type === "worker_result")).toBe(true);
    expect(nativeRunner).not.toHaveBeenCalled();
  });

  it("ineligible code review stays native, no swarm task", async () => {
    const nativeRunner = vi.fn(async () => ({
      result: emptyWorkerResult("failed", "native ran"),
      usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 },
    }));
    const callTool = vi.fn(async () => ({}));
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner,
      callTool,
      runId: "run-1",
    });
    const outcome = await runner({
      subtask: subtask({
        requiredReadCapabilities: ["read_file"],
        localDelegation: { kind: "code-review" },
      }),
      prompt: "prompt",
      attempt: 1,
      signal: new AbortController().signal,
    });
    expect(outcome.result.summary).toBe("native ran");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("malformed structured output is rejected by Akho validation", async () => {
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner: vi.fn(async () => {
        throw new Error("native should not run");
      }),
      callTool: async (tool: string) =>
        tool === "spawn_task"
          ? { task_id: "ext-2" }
          : { state: "completed", result: "not json" },
      runId: "run-1",
    });
    const outcome = await runner({
      subtask: subtask({
        localDelegation: {
          kind: "structured-extraction",
          expectedFormat: "json",
          requiredJsonKeys: ["name"],
        },
      }),
      prompt: "prompt",
      attempt: 1,
      signal: new AbortController().signal,
    });
    expect(outcome.result.status).toBe("failed");
    expect(outcome.result.summary).toContain("not valid JSON");
  });
});

describe("local delegation journal recovery", () => {
  it("lost external task becomes interrupted, never resubmitted", async () => {
    const events: any[] = [
      {
        runId: "run-old",
        workerId: "sum",
        attempt: 1,
        type: "worker_state",
        payload: {
          status: "running",
          provenance: "local-swarm-mcp",
          externalTaskId: "ext-lost",
          kind: "summarization",
          idempotent: true,
        },
      },
    ];
    const callTool = vi.fn(async () => {
      throw new Error("task not found");
    });
    const recovered = await recoverLocalDelegations({
      journal: {
        readAll: () => events,
        append: (event: any) => events.push(event),
      } as any,
      callTool,
    });
    expect(recovered).toEqual([
      {
        runId: "run-old",
        workerId: "sum",
        state: "interrupted",
        retryAllowed: true,
      },
    ]);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalledWith("spawn_task", expect.anything());
    expect(events.at(-1)).toMatchObject({
      type: "worker_result",
      payload: { accepted: false },
    });
  });

  it("completed external task is retrieved and accepted after restart", async () => {
    const events: any[] = [
      {
        runId: "run-old",
        workerId: "sum",
        attempt: 1,
        type: "worker_state",
        payload: {
          status: "running",
          provenance: "local-swarm-mcp",
          externalTaskId: "ext-done",
          kind: "summarization",
          idempotent: true,
        },
      },
    ];
    const recovered = await recoverLocalDelegations({
      journal: {
        readAll: () => events,
        append: (event: any) => events.push(event),
      } as any,
      callTool: async (tool: string) =>
        tool === "task_status"
          ? { state: "completed" }
          : { state: "completed", result: "Recovered summary" },
    });
    expect(recovered[0].state).toBe("completed");
    expect(events.at(-1).payload.accepted).toBe(true);
  });
});
