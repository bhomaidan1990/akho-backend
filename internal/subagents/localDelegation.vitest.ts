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
      if (tool === "wait_task")
        return { state: "completed", result: "done" };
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
});
