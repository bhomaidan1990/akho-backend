import { describe, expect, it } from "vitest";

import {
  allocateWorkerFleetContext,
  capTotalResults,
  measuredContextSlots,
  capWorkerResult,
  canTransitionWorker,
  clampMaxWorkers,
  emptyWorkerResult,
  extractJsonObject,
  normalizeProseWorkerResult,
  parseWorkerResult,
  parseWorkerRunSnapshot,
  RESULT_CAPS,
  transitionWorker,
  deriveAttemptId,
  deriveRepairAttemptId,
  stampWorkerAttempt,
  parseAttemptId,
  WorkerResult,
} from "./workerResult";

describe("worker lifecycle transitions", () => {
  it("allows the normal queued to completed path", () => {
    expect(canTransitionWorker("queued", "running")).toBe(true);
    expect(canTransitionWorker("running", "completed")).toBe(true);
    expect(transitionWorker("running", "cancelling")).toBe("cancelling");
    expect(canTransitionWorker("cancelling", "cancelled")).toBe(true);
  });

  it("unknown and verifying states gap-B", () => {
    expect(canTransitionWorker("running", "verifying")).toBe(true);
    expect(canTransitionWorker("verifying", "completed")).toBe(true);
    expect(canTransitionWorker("running", "unknown")).toBe(true);
    expect(canTransitionWorker("unknown", "completed")).toBe(false);
    const evidence = (attemptId: string, externalTaskId: string) => ({
      taskId: "t1",
      attemptId,
      externalTaskId,
      result: {
        status: "completed",
        taskId: "t1",
        attemptId,
        provenance: { source: "local-swarm-mcp", attemptId, externalTaskId },
      },
    });
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "a1",
        expectedExternalTaskId: "ext-1",
        accepted: true,
      } as never),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "",
        expectedExternalTaskId: "",
        evidence: evidence("a1", "ext-1"),
      }),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "a1",
        expectedExternalTaskId: "ext-1",
        evidence: evidence("a1", "ext-1"),
      }),
    ).toBe(true);
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "a1",
        expectedExternalTaskId: "ext-1",
        evidence: evidence("stale", "ext-1"),
      }),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "a1",
        expectedExternalTaskId: "ext-1",
        evidence: evidence("a1", "ext-stale"),
      }),
    ).toBe(false);
    const forged = evidence("a1", "ext-1");
    forged.result.provenance.externalTaskId = "ext-forged";
    expect(
      canTransitionWorker("unknown", "completed", {
        expectedAttemptId: "a1",
        expectedExternalTaskId: "ext-1",
        evidence: forged,
      }),
    ).toBe(false);
    expect(canTransitionWorker("unknown", "running")).toBe(false);
    expect(canTransitionWorker("unknown", "queued")).toBe(false);
  });

  it("rejects exits from terminal states so late results cannot win", () => {
    for (const terminal of [
      "completed",
      "failed",
      "cancelled",
      "timed_out",
      "budget_exhausted",
      "blocked",
      "interrupted",
    ] as const) {
      expect(canTransitionWorker(terminal, "running")).toBe(false);
      expect(canTransitionWorker(terminal, "completed")).toBe(false);
    }
    expect(() => transitionWorker("cancelled", "completed")).toThrow(
      "Illegal worker transition",
    );
  });

  it("rejects skipping the queue", () => {
    expect(canTransitionWorker("queued", "completed")).toBe(false);
  });
});

describe("unknown completion verification", () => {
  it("requires authoritative evidence, boolean or status alone never suffices", () => {
    expect(canTransitionWorker("unknown", "completed")).toBe(false);
    expect(() => transitionWorker("unknown", "completed")).toThrow();
    const attemptId = deriveAttemptId("run", "w1", 1);
    const verification = {
      expectedAttemptId: attemptId,
      expectedExternalTaskId: "ext-1",
      evidence: {
        taskId: "w1",
        attemptId,
        externalTaskId: "ext-1",
        result: {
          status: "completed",
          taskId: "w1",
          attemptId,
          provenance: {
            source: "local-swarm-mcp",
            attemptId,
            externalTaskId: "ext-1",
          },
        },
      },
    };
    expect(canTransitionWorker("unknown", "completed", verification)).toBe(
      true,
    );
    expect(
      canTransitionWorker("unknown", "completed", {
        ...verification,
        expectedExternalTaskId: "ext-2",
      }),
    ).toBe(false);
  });
});

describe("attempt identity stamping gap-A", () => {
  it("never restamps stale identity into the current attempt", () => {
    const worker: any = {
      workerId: "new-id",
      attempt: 1,
      attemptId: deriveRepairAttemptId("old-run", "old-id", 1, 2),
      result: {
        taskId: "old-id",
        attemptId: deriveRepairAttemptId("old-run", "old-id", 1, 2),
      },
    };
    stampWorkerAttempt(worker, "new-run", 2);
    expect(worker.attemptId).toBe(
      deriveRepairAttemptId("old-run", "old-id", 1, 2),
    );
    expect(worker.result.attemptId).toBe(worker.attemptId);
    expect(worker.result.taskId).toBe("old-id");
  });
  it("keeps a matching repair attemptId", () => {
    const id = deriveRepairAttemptId("run-1", "w1", 1, 1);
    const worker: any = { workerId: "w1", attempt: 1, attemptId: id };
    stampWorkerAttempt(worker, "run-1", 1);
    expect(worker.attemptId).toBe(id);
    expect(deriveAttemptId("run-1", "w1", 1)).not.toBe(id);
  });
});

describe("attempt identity strict parsing", () => {
  it("rejects malformed, unescaped colon, zero and non-canonical ids", () => {
    for (const bad of [
      "attempt:run:extra:w1:1",
      "attempt:run:w1:0",
      "attempt:run:w1:01",
      "attempt:run:w1:1:repair:0",
      "attempt::w1:1",
      "bogus",
    ]) {
      expect(parseAttemptId(bad)).toBeUndefined();
      const worker: any = {
        workerId: "w1",
        attemptId: bad,
        result: { taskId: "w1" },
      };
      stampWorkerAttempt(worker, "run", 1);
      expect(worker.runId).toBeUndefined();
      expect(worker.result.attemptId).toBeUndefined();
    }
    expect(parseAttemptId(deriveRepairAttemptId("run:1", "w:1", 2, 3))).toEqual(
      { runId: "run:1", workerId: "w:1", attempt: 2, repairTurn: 3 },
    );
  });
  it("never stamps over mismatched result identity", () => {
    const worker: any = {
      workerId: "w1",
      result: {
        taskId: "other",
        attemptId: deriveAttemptId("run", "other", 1),
      },
    };
    stampWorkerAttempt(worker, "run", 1);
    expect(worker.attemptId).toBeUndefined();
    expect(worker.result.taskId).toBe("other");
  });
});

describe("extractJsonObject", () => {
  it("parses a plain object", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it("parses fenced JSON with trailing tokens, the PR #129 failure", () => {
    const text =
      'Here is the result:\n```json\n{"summary":"done","findings":[]}\n```\nHope that helps } {';
    expect(extractJsonObject(text)).toEqual({
      summary: "done",
      findings: [],
    });
  });

  it("ignores braces inside strings", () => {
    expect(extractJsonObject('{"summary":"a } b { c"} trailing')).toEqual({
      summary: "a } b { c",
    });
  });

  it("returns undefined for prose without an object", () => {
    expect(extractJsonObject("no json here")).toBeUndefined();
    expect(extractJsonObject('{"unterminated":')).toBeUndefined();
  });
});

describe("parseWorkerResult", () => {
  it("accepts a valid result and stamps schema version and status", () => {
    const parsed = parseWorkerResult({
      summary: "Found it",
      findings: [
        {
          claim: "callTool dispatches built-ins",
          evidence: [
            {
              path: "backend/tools/callTool.ts",
              line: 410,
              observation: "switch",
            },
          ],
        },
      ],
      filesRead: ["backend/tools/callTool.ts"],
      blockers: [],
      confidence: 0.9,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.result.schemaVersion).toBe(1);
      expect(parsed.result.status).toBe("completed");
      expect(parsed.result).not.toHaveProperty("confidence");
    }
  });

  it("rejects malformed findings with a plain error", () => {
    const parsed = parseWorkerResult({
      summary: "x",
      findings: [{ claim: "y", evidence: [{ path: "a.ts" }] }],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain("Invalid worker result");
    }
  });

  it("never reports blocked prose or blockers as completed", () => {
    const prose = normalizeProseWorkerResult(
      "Blocked: exact file evidence was required, but no read tool ran in this worker, so no findings were accepted.",
    );
    expect(prose?.status).toBe("blocked");
    expect(prose?.findings).toEqual([]);
    const parsed = parseWorkerResult({
      summary: "Blocked: evidence unavailable for this task",
      findings: [{ claim: "guessed", evidence: [] }],
      filesRead: [],
      blockers: ["evidence unavailable"],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.result.status).toBe("blocked");
  });

  it("rejects non-objects", () => {
    expect(parseWorkerResult("prose").ok).toBe(false);
    expect(parseWorkerResult(undefined).ok).toBe(false);
  });
});

describe("result caps", () => {
  it("truncates fields visibly and enforces the per-worker cap", () => {
    const big: WorkerResult = {
      schemaVersion: 1,
      status: "completed",
      summary: "s".repeat(5000),
      findings: Array.from({ length: 30 }, (_, i) => ({
        claim: `claim ${i} ` + "c".repeat(1000),
        evidence: Array.from({ length: 10 }, () => ({
          path: "p".repeat(500),
          observation: "o".repeat(1000),
        })),
      })),
      filesRead: Array.from({ length: 100 }, (_, i) => `file${i}.ts`),
      blockers: Array.from({ length: 20 }, () => "b".repeat(1000)),
    };
    const capped = capWorkerResult(big);
    expect(capped.truncated).toBe(true);
    expect(capped.summary).toContain("[truncated]");
    expect(capped.findings.length).toBeLessThanOrEqual(RESULT_CAPS.maxFindings);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(
      RESULT_CAPS.resultChars + 100,
    );
  });

  it("caps the total payload returned to the parent", () => {
    const make = (): WorkerResult => ({
      ...emptyWorkerResult("completed", "summary"),
      findings: Array.from({ length: 12 }, (_, i) => ({
        claim: `claim ${i} ` + "c".repeat(500),
        evidence: [
          { path: "a.ts", line: 1, observation: "o".repeat(300) },
          { path: "b.ts", line: 2, observation: "o".repeat(300) },
        ],
      })),
    });
    const capped = capTotalResults([make(), make(), make()]);
    const total = capped.reduce(
      (sum, result) => sum + JSON.stringify(result).length,
      0,
    );
    expect(total).toBeLessThanOrEqual(RESULT_CAPS.totalResultChars + 500);
    expect(capped.some((result) => result.truncated)).toBe(true);
  });

  it("shared budget trimming preserves verified evidence in every result", () => {
    const make = (id: string): WorkerResult => ({
      schemaVersion: 1,
      status: "completed",
      summary: "s".repeat(1000),
      findings: Array.from({ length: 12 }, (_, i) => ({
        claim: "c".repeat(500),
        evidence: [
          {
            path: `src/${id}.ts`,
            line: i + 1,
            observation: "o".repeat(300),
            verified: i === 11,
          },
        ],
      })),
      filesRead: [`src/${id}.ts`],
      blockers: [],
    });
    const capped = capTotalResults([
      make("a"),
      make("b"),
      make("c"),
      make("d"),
    ]);
    for (const result of capped) {
      expect(result.findings.length).toBeGreaterThan(0);
      expect(
        result.findings.some((f) =>
          f.evidence.some((e) => e.verified === true),
        ),
      ).toBe(true);
    }
  });
});

describe("parseWorkerRunSnapshot", () => {
  it("parses a snapshot embedded in tool output", () => {
    const snapshot = {
      runId: "run-1",
      createdAt: 1,
      workers: [
        {
          workerId: "w1",
          title: "Research",
          status: "cancelled",
          modelTitle: "Local",
          modelLocation: "Local",
          elapsedMs: 10,
          tokensUsed: 5,
          contextTokens: 100,
          toolsAllowed: ["ls"],
          toolsCalled: [],
          validationFailures: 0,
        },
      ],
    };
    expect(parseWorkerRunSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(parseWorkerRunSnapshot("not json")).toBeUndefined();
  });
});

describe("clampMaxWorkers", () => {
  it("clamps to 1..3 with default 3", () => {
    expect(clampMaxWorkers(undefined)).toBe(3);
    expect(clampMaxWorkers(0)).toBe(1);
    expect(clampMaxWorkers(99)).toBe(3);
    expect(clampMaxWorkers(2)).toBe(2);
  });
});

describe("parseWorkerResult caps", () => {
  it("truncates overlong observation visibly instead of rejecting", () => {
    const parsed = parseWorkerResult({
      summary: "s",
      findings: [
        {
          claim: "c",
          evidence: [{ path: "a.ts", line: 3, observation: "x".repeat(900) }],
        },
      ],
      filesRead: ["a.ts"],
      blockers: [],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.result.truncated).toBe(true);
      expect(
        parsed.result.findings[0].evidence[0].observation.length,
      ).toBeLessThanOrEqual(400);
      expect(parsed.result.findings[0].evidence[0].observation).toContain(
        "[truncated]",
      );
    }
  });
});

describe("normalizeProseWorkerResult salvage", () => {
  it("salvages claim and reason values from malformed printed JSON", () => {
    const result = normalizeProseWorkerResult(
      '{"summary":"Risks assessed","findings":[{"claim":"Shared-GPU contention is high","reason":"parallel agents share VRAM"},{"claim":"Stale affinity is medium","reason":"restart can re-pin"}',
    );
    expect(result?.status).toBe("completed");
    expect(result?.findings.map((finding) => finding.claim)).toContain(
      "Shared-GPU contention is high",
    );
    expect(result?.findings.map((finding) => finding.claim)).toContain(
      "Stale affinity is medium",
    );
  });

  it("salvages key level pairs and rejects error text", () => {
    const result = normalizeProseWorkerResult(
      '```json\n{"shared-GPU-contention":"high","stale-affinity":"medium","reason":"slots are shared and restart can re-pin affinity"}\n```',
    );
    expect(result?.findings.map((finding) => finding.claim)).toContain(
      "shared GPU contention: high",
    );
    expect(
      normalizeProseWorkerResult(
        "Error: the worker could not classify contention or affinity at all today.",
      ),
    ).toBeUndefined();
    expect(normalizeProseWorkerResult("Still prose.")).toBeUndefined();
  });

  it("salvaged prose carries no blocker and cites files actually read", () => {
    const result = normalizeProseWorkerResult(
      "The sentiment of the supplied text is clearly positive overall today.",
      ["notes/input.txt"],
    );
    expect(result?.status).toBe("completed");
    expect(result?.blockers).toEqual([]);
    expect(result?.findings[0].evidence[0].path).toBe("notes/input.txt");
  });
});

describe("fleet provenance and tailscale blockers in snapshots", () => {
  const worker = {
    workerId: "a",
    title: "Trace a",
    status: "blocked",
    modelTitle: "model-a",
    modelLocation: "SSH",
    elapsedMs: 1,
    tokensUsed: 0,
    contextTokens: 0,
    toolsAllowed: ["read_file"],
    toolsCalled: [],
    validationFailures: 0,
    fleet: {
      agentId: "a",
      machine: "gpu-box",
      origin: "ssh",
      endpointId: "ssh:gpu-box:ollama:http%3A%2F%2F127.0.0.1%3A18100",
      deviceId: "gpu0",
      modelId: "model-a",
      modelIdentityId: "model:v1:llamarack:ssh:gpu-box:model-a",
      modelTitle: "model-a",
      task: "Trace a fully",
      status: "blocked",
      blocker: "evidence unavailable",
    },
  };

  it("parses fleet provenance and only validated blockers", () => {
    const snapshot = parseWorkerRunSnapshot(
      JSON.stringify({
        runId: "run-1",
        createdAt: 1,
        workers: [worker],
        blockers: [
          {
            kind: "tailscale-approval",
            machine: "gpu-box",
            user: "gpu-user",
            sshPort: 22,
            remotePort: 11434,
            approvalUrl: "https://login.tailscale.com/a/abc_123",
            recordedAt: 10,
            expiresAt: 9999999999999,
          },
          {
            kind: "tailscale-approval",
            machine: "evil-box",
            sshPort: 22,
            remotePort: 11434,
            approvalUrl: "https://login.tailscale.com.evil.example/a/abc",
            recordedAt: 10,
            expiresAt: 9999999999999,
          },
          {
            kind: "tailscale-approval",
            machine: "../escape",
            sshPort: 22,
            remotePort: 11434,
            approvalUrl: "https://login.tailscale.com/a/abc",
            recordedAt: 10,
            expiresAt: 9999999999999,
          },
        ],
      }),
    );
    expect(snapshot?.workers[0].fleet).toMatchObject({
      agentId: "a",
      machine: "gpu-box",
      origin: "ssh",
      deviceId: "gpu0",
      modelId: "model-a",
      modelIdentityId: "model:v1:llamarack:ssh:gpu-box:model-a",
      task: "Trace a fully",
      status: "blocked",
      blocker: "evidence unavailable",
    });
    expect(snapshot?.blockers).toHaveLength(1);
    expect(snapshot?.blockers?.[0].machine).toBe("gpu-box");
  });
});

describe("worker fleet context allocation", () => {
  const base = {
    endpointId: "ep",
    deviceId: "gpu0",
    instanceId: "inst",
    modelId: "m",
    runId: "run",
    provider: "ollama",
    trainedContextTokens: 128000,
    loadedContextTokens: 8192,
    effectiveContextTokens: 8192,
    requirement: {
      systemTokens: 500,
      toolTokens: 700,
      taskTokens: 300,
      evidenceTokens: 4096,
      outputReserveTokens: 4096,
      safetyTokens: 1024,
    },
  };
  it("requests the 32K floor past a loaded 8192 window when trained supports it", () => {
    const ctx = allocateWorkerFleetContext({ ...base, workerId: "a" });
    expect(ctx.allocatedTokens).toBe(32768);
    expect(ctx.requestedTokens).toBe(32768);
    expect(ctx.budgetTokens).toBe(32768);
    expect(ctx.requirement.requiredTokens).toBe(10716);
    expect(ctx.fallbackReason).toBeUndefined();
    expect(ctx.evidence?.loadedContextTokens).toBe(8192);
  });
  it("queues a llama.cpp worker when loaded context is below the floor", () => {
    const ctx = allocateWorkerFleetContext({
      ...base,
      workerId: "a",
      provider: "llamarack",
    });
    expect(ctx.allocatedTokens).toBe(32768);
    expect(ctx.queued).toBe(true);
    expect(ctx.queueReason).toContain("hard limit is 8192");
    expect(ctx.queueReason).toContain("below the worker floor");
  });
  it("isolates session and allocation key per worker on one model", () => {
    const a = allocateWorkerFleetContext({ ...base, workerId: "a" });
    const b = allocateWorkerFleetContext({ ...base, workerId: "b" });
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.allocationKey).not.toBe(b.allocationKey);
    expect(a.isolation).toBe("worker");
  });
  it("queues at full floor below a trained hard limit, never shrinks", () => {
    const ctx = allocateWorkerFleetContext({
      ...base,
      workerId: "a",
      trainedContextTokens: 8192,
    });
    expect(ctx.allocatedTokens).toBe(32768);
    expect(ctx.queued).toBe(true);
    expect(ctx.fallbackReason).toContain("hard limit is 8192");
    expect(ctx.fallbackReason).toContain("below the worker floor");
  });
  it("queues at full floor when VRAM fit is below the floor", () => {
    const ctx = allocateWorkerFleetContext({
      ...base,
      workerId: "a",
      trainedContextTokens: 131072,
      vramTotalMiB: 8192,
      vramFreeMiB: 100,
      modelWeightsMiB: 7000,
      kvCacheBytesPerToken: 1048576,
      activeSlots: 0,
    });
    expect(ctx.allocatedTokens).toBe(32768);
    expect(ctx.queued).toBe(true);
    expect(ctx.queueReason).toContain("below the worker floor");
    expect(ctx.evidence?.measuredSlots).toBe(0);
  });
  it("measures slots from weights, KV per token, and live VRAM", () => {
    const strong = measuredContextSlots({
      requestedTokens: 32768,
      vramTotalMiB: 20480,
      vramFreeMiB: 12288,
      modelWeightsMiB: 5000,
      kvCacheBytesPerToken: 131072,
      activeSlots: 1,
    });
    expect(strong.kvCacheMiBPerSlot).toBe(4096);
    expect(strong.measuredSlots).toBe(3);
    const weak = measuredContextSlots({
      requestedTokens: 32768,
      vramTotalMiB: 8192,
      vramFreeMiB: 5192,
      modelWeightsMiB: 3000,
      kvCacheBytesPerToken: 131072,
      activeSlots: 0,
    });
    expect(weak.measuredSlots).toBe(1);
  });
  it("queues excess at full allocation instead of shrinking context", () => {
    const ctx = allocateWorkerFleetContext({
      ...base,
      workerId: "b",
      vramTotalMiB: 8192,
      vramFreeMiB: 1096,
      modelWeightsMiB: 3000,
      kvCacheBytesPerToken: 131072,
      activeSlots: 1,
    });
    expect(ctx.allocatedTokens).toBe(32768);
    expect(ctx.queued).toBe(true);
    expect(ctx.queueReason).toContain("1 measured slots");
    expect(ctx.evidence?.measuredSlots).toBe(1);
  });
});

describe("unloaded model VRAM admission", () => {
  it("queues an unloaded candidate whose weights plus KV exceed free VRAM beside resident models", () => {
    const unloaded = allocateWorkerFleetContext({
      endpointId: "ep",
      deviceId: "gpu0",
      modelId: "large",
      workerId: "docs",
      runId: "run",
      provider: "llamarack",
      trainedContextTokens: 262144,
      vramTotalMiB: 20475,
      vramFreeMiB: 17670,
      modelWeightsMiB: 19000,
      kvCacheBytesPerToken: 65536,
      parallelSlots: 1,
      activeSlots: 0,
    });
    expect(unloaded.allocatedTokens).toBe(32768);
    expect(unloaded.evidence?.measuredSlots).toBe(0);
    expect(unloaded.queued).toBe(true);
    const resident = allocateWorkerFleetContext({
      endpointId: "ep",
      deviceId: "gpu0",
      modelId: "small",
      workerId: "frontend",
      runId: "run",
      provider: "llamarack",
      trainedContextTokens: 32768,
      loadedContextTokens: 32768,
      vramTotalMiB: 20475,
      vramFreeMiB: 17670,
      modelWeightsMiB: 1200,
      kvCacheBytesPerToken: 32768,
      parallelSlots: 1,
      activeSlots: 0,
    });
    expect(resident.evidence?.measuredSlots).toBe(1);
  });
  it("parses a partial snapshot with string synthesis and typed synthesisState", () => {
    const snapshot = parseWorkerRunSnapshot(
      JSON.stringify({
        runId: "run-1",
        sessionId: "s1",
        toolCallId: "t1",
        createdAt: 1,
        status: "partial",
        synthesis: "partial synthesis text",
        synthesisState: {
          status: "partial",
          objective: "Review",
          totals: {
            contextTokens: 0,
            toolCalls: 0,
            tokens: 0,
            wallMs: 0,
            repairTurns: 0,
          },
          subtasks: [
            { id: "a", status: "completed", attempt: 1, repairTurns: 0 },
            {
              id: "b",
              status: "failed",
              attempt: 1,
              repairTurns: 0,
              blockers: ["insufficient usable VRAM"],
            },
          ],
        },
        workersStarted: 2,
        workers: [],
      }),
    );
    expect(snapshot?.status).toBe("partial");
    expect(snapshot?.synthesis).toBe("partial synthesis text");
    expect(snapshot?.synthesisState?.subtasks[1].blockers).toEqual([
      "insufficient usable VRAM",
    ]);
  });
});

describe("#131 lifecycle and trim", () => {
  it("verifying cannot go unknown and unknown cannot complete unverified", () => {
    expect(canTransitionWorker("verifying", "unknown")).toBe(false);
    expect(canTransitionWorker("unknown", "completed")).toBe(false);
  });
  it("records truncated findings explicitly", () => {
    const result = capWorkerResult({
      schemaVersion: 1,
      status: "completed",
      summary: "s",
      filesRead: [],
      blockers: [],
      findings: Array.from({ length: 12 }, (_, i) => ({
        claim: "c".repeat(600),
        evidence: [
          {
            path: `f${i}.ts`,
            line: 1,
            observation: "o".repeat(400),
            verified: true,
          },
        ],
      })),
    } as never);
    expect(result.truncated).toBe(true);
    expect(result.truncatedFindings).toBeGreaterThan(0);
    expect(
      result.findings.some((f) => f.evidence.some((e) => e.verified)),
    ).toBe(true);
  });
  it("initial finding cap prefers verified and records dropped count", () => {
    const findings = [
      ...Array.from({ length: 12 }, (_, i) => ({
        claim: `unverified ${i}`,
        evidence: [{ path: `u${i}.ts`, observation: "o", verified: false }],
      })),
      {
        claim: "verified last",
        evidence: [{ path: "v.ts", observation: "o", verified: true }],
      },
    ];
    const result = capWorkerResult({
      schemaVersion: 1,
      status: "completed",
      summary: "s",
      filesRead: [],
      blockers: [],
      findings,
    } as never);
    expect(result.findings.some((f) => f.claim === "verified last")).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.truncatedFindings).toBe(1);
  });
});

describe("#131/#133 contracts context proof", () => {
  it("unknown recovery rejects partial, blocked, and unprovenanced evidence", () => {
    const base = { expectedAttemptId: "a1", expectedExternalTaskId: "ext-1" };
    const evidence = (result: {
      status: string;
      taskId?: string;
      attemptId?: string;
      provenance?: {
        source?: string;
        attemptId?: string;
        externalTaskId?: string;
      };
    }) => ({
      taskId: "t1",
      attemptId: "a1",
      externalTaskId: "ext-1",
      result,
    });
    const good = {
      status: "completed",
      taskId: "t1",
      attemptId: "a1",
      provenance: {
        source: "local-swarm-mcp",
        attemptId: "a1",
        externalTaskId: "ext-1",
      },
    };
    expect(
      canTransitionWorker("unknown", "completed", {
        ...base,
        evidence: evidence(good),
      }),
    ).toBe(true);
    expect(
      canTransitionWorker("unknown", "completed", {
        ...base,
        evidence: evidence({ ...good, status: "partial" }),
      }),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        ...base,
        evidence: evidence({ ...good, status: "blocked" }),
      }),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        ...base,
        evidence: evidence({
          status: "completed",
          taskId: "t1",
          attemptId: "a1",
        }),
      }),
    ).toBe(false);
    expect(
      canTransitionWorker("unknown", "completed", {
        ...base,
        evidence: evidence({ ...good, taskId: "other" }),
      }),
    ).toBe(false);
  });
  it("cap records truncation when evidence, files, or blockers are sliced", () => {
    const result = capWorkerResult({
      schemaVersion: 1,
      status: "completed",
      summary: "s",
      findings: [
        {
          claim: "c",
          evidence: Array.from({ length: 8 }, (_, i) => ({
            path: `f${i}.ts`,
            observation: "o",
            verified: i === 7,
          })),
        },
      ],
      filesRead: Array.from({ length: 45 }, (_, i) => `f${i}.ts`),
      blockers: Array.from({ length: 10 }, (_, i) => `b${i}`),
    } as never);
    expect(result.truncated).toBe(true);
    expect(result.findings[0].evidence.some((e) => e.verified)).toBe(true);
    expect(result.filesRead).toHaveLength(RESULT_CAPS.maxFilesRead);
    expect(result.blockers).toHaveLength(RESULT_CAPS.maxBlockers);
  });
});
