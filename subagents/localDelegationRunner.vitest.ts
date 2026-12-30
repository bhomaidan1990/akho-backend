import { describe, expect, it, vi } from "vitest";

import type { DecompositionSubtask } from "../internal/subagents/decompositionPlan";
import { checkTypedWorkerResult } from "../internal/subagents/sequentialExecution";
import { emptyWorkerResult, parseWorkerResult } from "../internal/subagents/workerResult";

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
  it("durable journal external id prevents duplicate after adapter restart", async () => {
    const events: any[] = [{
      runId: "run-durable",
      workerId: "sum",
      attempt: 1,
      type: "worker_state",
      payload: { status: "running", provenance: "local-swarm-mcp", externalTaskId: "ext-old", kind: "summarization" },
    }];
    const callTool = vi.fn(async (tool: string) =>
      tool === "spawn_task"
        ? { task_id: "ext-new" }
        : { state: "completed", result: "Recovered summary" },
    );
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner: vi.fn(async () => { throw new Error("native should not run"); }),
      callTool,
      journal: { append: (event: any) => events.push(event), readAll: () => events } as any,
      runId: "run-durable",
    });
    const outcome = await runner({
      subtask: subtask(),
      prompt: "prompt",
      attempt: 1,
      signal: new AbortController().signal,
    });
    expect(outcome.result.summary).toBe("Recovered summary");
    expect(callTool).not.toHaveBeenCalledWith("spawn_task", expect.anything());
  });

  it("uncertain durable claim fails closed instead of duplicate submission", async () => {
    const events: any[] = [{
      runId: "run-claim",
      workerId: "sum",
      attempt: 1,
      type: "worker_state",
      payload: { status: "pending", provenance: "local-swarm-mcp", submissionClaim: "claim-1", kind: "summarization" },
    }];
    const callTool = vi.fn(async () => ({ task_id: "ext-new" }));
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner: vi.fn(async () => { throw new Error("native should not run"); }),
      callTool,
      journal: { append: (event: any) => events.push(event), readAll: () => events } as any,
      runId: "run-claim",
    });
    const outcome = await runner({
      subtask: subtask(),
      prompt: "prompt",
      attempt: 1,
      signal: new AbortController().signal,
    });
    expect(outcome.result.status).toBe("blocked");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("forged provenance without matching delegated subtask is rejected", () => {
    const forged = {
      ...emptyWorkerResult("completed", "unsupported", [], {
        source: "local-swarm-mcp" as const,
        externalTaskId: "ext-forged",
        kind: "summarization",
      }),
    };
    expect(checkTypedWorkerResult(forged, subtask({ localDelegation: undefined, requiredReadCapabilities: ["read_file"] })).ok).toBe(false);
    expect(checkTypedWorkerResult(forged, subtask({ localDelegation: { kind: "classification" } })).ok).toBe(false);
  });

  it("model supplied provenance is stripped by result parsing", () => {
    const parsed = parseWorkerResult({
      summary: "done",
      findings: [],
      filesRead: [],
      blockers: [],
      provenance: { source: "local-swarm-mcp", externalTaskId: "forged", kind: "summarization" },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.result.provenance).toBeUndefined();
  });

  it("journal result append failure blocks acceptance after submission", async () => {
    const events: any[] = [];
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner: vi.fn(async () => { throw new Error("native should not run"); }),
      callTool: async (tool: string) => tool === "spawn_task" ? { task_id: "ext-result-journal" } : { state: "completed", result: "Short summary" },
      journal: {
        readAll: () => events,
        append: (event: any) => {
          if (event.type === "worker_result") throw new Error("disk full");
          events.push({ ...event, seq: events.length + 1 });
          return events[events.length - 1];
        },
      } as any,
      runId: "run-result-journal",
    });
    const outcome = await runner({ subtask: subtask(), prompt: "prompt", attempt: 1, signal: new AbortController().signal });
    expect(outcome.result.status).toBe("blocked");
    expect(outcome.result.provenance?.externalTaskId).toBe("ext-result-journal");
  });

  it("call tool resolver is rechecked per subtask", async () => {
    let available = false;
    const nativeRunner = vi.fn(async () => ({ result: emptyWorkerResult("failed", "native ran"), usage: { contextTokens: 0, toolCalls: 0, tokens: 0, wallMs: 0 } }));
    const runner = createLocalDelegationSubtaskRunner({
      nativeRunner,
      resolveCallTool: () => available ? async () => ({}) : undefined,
      runId: "run-resolver",
    });
    const outcome = await runner({ subtask: subtask(), prompt: "prompt", attempt: 1, signal: new AbortController().signal });
    expect(outcome.result.summary).toBe("native ran");
    available = true;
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
