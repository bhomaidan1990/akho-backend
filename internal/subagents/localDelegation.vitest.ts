import { describe, expect, it, vi } from "vitest";

import {
  classifyDelegationEligibility,
  LocalDelegationAdapter,
  classifyDelegationRecovery,
  delegationObservation,
  LocalDelegationGate,
  mapExternalTaskState,
  validateDelegatedResult,
} from "./localDelegation";

describe("local delegation eligibility", () => {
  it("allows bounded low-judgment kinds only", () => {
    expect(
      classifyDelegationEligibility({ kind: "summarization", prompt: "x" })
        .eligible,
    ).toBe(true);
    expect(
      classifyDelegationEligibility({ kind: "classification", prompt: "x" })
        .eligible,
    ).toBe(true);
    expect(
      classifyDelegationEligibility({ kind: "code-review", prompt: "x" })
        .eligible,
    ).toBe(false);
    expect(
      classifyDelegationEligibility({
        kind: "formatting",
        prompt: "x",
        requiresWorkspace: true,
      }).eligible,
    ).toBe(false);
  });
});

describe("local delegation state and validation", () => {
  it("maps external states, disappearance is interrupted", () => {
    expect(mapExternalTaskState("pending")).toBe("pending");
    expect(mapExternalTaskState("running")).toBe("running");
    expect(mapExternalTaskState("completed")).toBe("completed");
    expect(mapExternalTaskState("cancelled")).toBe("cancelled");
    expect(mapExternalTaskState("timed_out")).toBe("timed-out");
    expect(mapExternalTaskState("not_found")).toBe("interrupted");
    expect(mapExternalTaskState("boom")).toBe("failed");
  });

  it("rejects empty and malformed structured output", () => {
    expect(validateDelegatedResult("  ", {}).ok).toBe(false);
    expect(
      validateDelegatedResult("not json", { expectedFormat: "json" }).ok,
    ).toBe(false);
    expect(
      validateDelegatedResult('{"a":1}', {
        expectedFormat: "json",
        requiredJsonKeys: ["b"],
      }).ok,
    ).toBe(false);
    expect(
      validateDelegatedResult('{"a":1}', {
        expectedFormat: "json",
        requiredJsonKeys: ["a"],
      }).ok,
    ).toBe(true);
  });
});

describe("LocalDelegationAdapter", () => {
  it("submits once, records external id, waits and validates", async () => {
    const states: string[] = [];
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") return { task_id: "ext-1" };
      if (tool === "wait_task") return { state: "completed", result: "done" };
      throw new Error(tool);
    });
    const adapter = new LocalDelegationAdapter(callTool, {
      onExternalId: (_w, id) => states.push(`id:${id}`),
      onState: (_w, state) => states.push(state),
    });
    const request = { kind: "summarization" as const, prompt: "sum" };
    await expect(adapter.submit("w1", request)).resolves.toBe("ext-1");
    await expect(adapter.submit("w1", request)).resolves.toBe("ext-1");
    expect(callTool).toHaveBeenCalledTimes(1);
    await expect(adapter.wait("w1", request)).resolves.toMatchObject({
      ok: true,
      text: "done",
    });
    expect(states).toContain("id:ext-1");
    expect(states).toContain("completed");
  });

  it("accepts the plain text task id returned by local-swarm-mcp", async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") {
        return { content: [{ type: "text", text: "69c6d7046554f3a5" }] };
      }
      if (tool === "wait_task") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                id: "69c6d7046554f3a5",
                status: "completed",
                result: "done",
              }),
            },
          ],
        };
      }
      throw new Error(tool);
    });
    const adapter = new LocalDelegationAdapter(callTool);
    const request = { kind: "summarization" as const, prompt: "sum" };
    await expect(adapter.submit("w-plain", request)).resolves.toBe(
      "69c6d7046554f3a5",
    );
    await expect(adapter.wait("w-plain", request)).resolves.toMatchObject({
      ok: true,
      text: "done",
      externalTaskId: "69c6d7046554f3a5",
    });
  });

  it("cancellation updates Akho state first and propagates", async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") return { task_id: "ext-2" };
      return {};
    });
    const adapter = new LocalDelegationAdapter(callTool);
    await adapter.submit("w2", { kind: "formatting", prompt: "fmt" });
    await expect(adapter.cancel("w2")).resolves.toBe(true);
    expect(callTool).toHaveBeenCalledWith("cancel_task", {
      task_id: "ext-2",
    });
  });

  it("lost external task becomes interrupted, never completed", async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") return { task_id: "ext-3" };
      throw new Error("task not found");
    });
    const adapter = new LocalDelegationAdapter(callTool);
    await adapter.submit("w3", { kind: "transformation", prompt: "t" });
    await expect(adapter.status("w3")).resolves.toBe("interrupted");
    await expect(
      adapter.wait("w3", { kind: "transformation", prompt: "t" }),
    ).resolves.toMatchObject({ ok: false });
  });

  it("concurrent duplicate submissions share one external task", async () => {
    let release: (value: unknown) => void = () => undefined;
    const callTool = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const adapter = new LocalDelegationAdapter(callTool);
    const request = { kind: "summarization" as const, prompt: "sum" };
    const first = adapter.submit("w-concurrent", request);
    const second = adapter.submit("w-concurrent", request);
    expect(callTool).toHaveBeenCalledTimes(1);
    release({ task_id: "ext-concurrent" });
    await expect(Promise.all([first, second])).resolves.toEqual([
      "ext-concurrent",
      "ext-concurrent",
    ]);
  });

  it("wait uses timeout_seconds and cancels external task on timeout", async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") return { task_id: "ext-timeout" };
      if (tool === "wait_task") return { state: "timed_out" };
      return {};
    });
    const adapter = new LocalDelegationAdapter(callTool);
    const request = { kind: "formatting" as const, prompt: "fmt" };
    await adapter.submit("w-timeout", request);
    await expect(
      adapter.wait("w-timeout", request, 1500),
    ).resolves.toMatchObject({ ok: false });
    expect(callTool).toHaveBeenCalledWith("wait_task", {
      task_id: "ext-timeout",
      timeout_seconds: 2,
    });
    expect(callTool).toHaveBeenCalledWith("cancel_task", {
      task_id: "ext-timeout",
    });
  });

  it("missing external state fails closed, never completed", async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === "spawn_task") return { task_id: "ext-missing" };
      return { result: "looks done" };
    });
    const adapter = new LocalDelegationAdapter(callTool);
    const request = { kind: "summarization" as const, prompt: "sum" };
    await adapter.submit("w-missing", request);
    await expect(adapter.status("w-missing")).resolves.toBe("interrupted");
    await expect(adapter.wait("w-missing", request)).resolves.toMatchObject({
      ok: false,
      text: "",
    });
  });
});

it("cancel during submit cancels the external task once", async () => {
  let release: (value: unknown) => void = () => undefined;
  const calls: string[] = [];
  const adapter = new LocalDelegationAdapter(async (tool: string) => {
    calls.push(tool);
    if (tool === "spawn_task") {
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    return {};
  });
  const submitted = adapter.submit("w-race", {
    kind: "summarization",
    prompt: "sum",
  });
  const cancelled = adapter.cancel("w-race");
  release({ task_id: "ext-race" });
  await expect(submitted).rejects.toThrow(/cancel/i);
  await expect(cancelled).resolves.toBe(true);
  expect(calls.filter((tool) => tool === "cancel_task")).toHaveLength(1);
});

describe("local delegation gate and recovery", () => {
  it("admits one concurrent delegated request, background waits", () => {
    const gate = new LocalDelegationGate();
    const first = gate.tryAdmit("interactive");
    expect(first.admitted).toBe(true);
    expect(gate.tryAdmit("background").admitted).toBe(false);
    expect(gate.tryAdmit("interactive").admitted).toBe(false);
    expect(first.release()).toBe(true);
    expect(first.release()).toBe(false);
    const next = gate.tryAdmit("background");
    expect(next.admitted).toBe(true);
    next.release();
  });

  it("recovery never duplicates uncertain or non-idempotent work", () => {
    expect(
      classifyDelegationRecovery({
        errorMessage: "task not found",
        idempotent: false,
      }),
    ).toMatchObject({ state: "interrupted", retryAllowed: false });
    expect(
      classifyDelegationRecovery({
        errorMessage: "task not found",
        idempotent: true,
      }).retryAllowed,
    ).toBe(true);
    expect(
      classifyDelegationRecovery({
        submissionUncertain: true,
        idempotent: true,
      }).retryAllowed,
    ).toBe(false);
    expect(
      classifyDelegationRecovery({
        errorMessage: "timeout",
        idempotent: true,
      }).state,
    ).toBe("timed-out");
  });

  it("observability record is bounded and carries provenance ids", () => {
    const record = delegationObservation({
      workerId: "w1",
      externalTaskId: "ext-1",
      instanceSlug: "lfm-small",
      state: "completed",
      queueMs: 12,
      executionMs: 340,
      detail: "x".repeat(900),
    });
    expect(record.detail.length).toBe(500);
    expect(record.externalTaskId).toBe("ext-1");
  });

  it("background queue wakes after release, interactive jumps queued background", async () => {
    const gate = new LocalDelegationGate();
    const active = await gate.acquire("background");
    const order: string[] = [];
    const background = gate.acquire("background").then((release) => {
      order.push("background");
      return release;
    });
    const interactive = gate.acquire("interactive").then((release) => {
      order.push("interactive");
      return release;
    });
    expect(gate.snapshot()).toMatchObject({
      active: 1,
      queuedBackground: 1,
      queuedInteractive: 1,
    });
    active();
    const interactiveRelease = await interactive;
    expect(order).toEqual(["interactive"]);
    interactiveRelease();
    const backgroundRelease = await background;
    expect(order).toEqual(["interactive", "background"]);
    backgroundRelease();
  });

  it("queued background abort removes it without blocking wakeup", async () => {
    const gate = new LocalDelegationGate();
    const active = await gate.acquire("interactive");
    const controller = new AbortController();
    const queued = gate.acquire("background", controller.signal);
    controller.abort();
    await expect(queued).rejects.toThrow(/cancel/i);
    active();
    const next = await gate.acquire("background");
    next();
  });
});
