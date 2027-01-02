import { describe, expect, it, vi } from "vitest";
import {
  ConversationAffinityStore,
  FleetScheduler,
  MultiMachineInferenceRegistry,
  providerEndpointId,
  routeKeyParts,
  parseQualificationArtifact,
  snapshotProviderModels,
} from "./multiMachineInference";
import { ReservationManager } from "./admission";
const now = Date.now();
const ep = (id: string, active: number, latencyMs: number, ctx = 4096) => ({
  id,
  kind: "llamarack" as const,
  connected: true,
  healthy: true,
  capacity: 1,
  active,
  latencyMs,
  observedAt: now,
  models: [{ id: "m", contextTokens: ctx, capabilities: ["summarization"] }],
});
describe("MultiMachineInferenceRegistry", () => {
  it("qualification and heartbeat gate background routing gap-E", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("unqualified", 0, 1), models: [{ id: "m", contextTokens: 32768, qualification: "unqualified", supervisedOnly: true }] } as never);
    r.upsert({ ...ep("qualified", 0, 900), models: [{ id: "m", contextTokens: 32768, qualification: "qualified", qualificationExpiresAt: now + 60000 }] } as never);
    r.upsert({ ...ep("stale-heartbeat", 0, 1), lastHeartbeat: now - 120000, models: [{ id: "m", contextTokens: 32768, qualification: "qualified" }] } as never);
    const route = r.route({ priority: "background", idempotent: true }, now);
    expect(route?.endpoint.id).toBe("qualified");
    expect(route?.reason).toContain("qualification qualified");
    expect(r.route({ priority: "interactive", idempotent: true, endpointId: "unqualified" }, now)?.endpoint.id).toBe("unqualified");
    const unknown = new MultiMachineInferenceRegistry();
    unknown.setQualificationArtifact({ generatedAt: now, results: [] });
    unknown.upsert({ ...ep("unknown", 0, 1), models: [{ id: "m", contextTokens: 32768 }] } as never);
    expect(unknown.route({ priority: "background", idempotent: true }, now)).toBeUndefined();
    expect(unknown.route({ priority: "background", idempotent: true, allowUnknownQualification: true }, now)?.endpoint.id).toBe("unknown");
    expect(unknown.route({ priority: "background", idempotent: true, endpointId: "unknown" }, now)).toBeUndefined();
    expect(unknown.route({ priority: "background", idempotent: true, endpointId: "unknown", explicitQualificationOverride: true }, now)?.endpoint.id).toBe("unknown");
    unknown.setAllowUnknownQualification(true);
    expect(unknown.route({ priority: "background", idempotent: true }, now)?.endpoint.id).toBe("unknown");
    const snap = unknown.snapshot(now);
    expect(snap.endpoints[0].models[0].qualification).toBe("unknown");
    unknown.touch("unknown", now + 1000);
    expect(unknown.snapshot(now + 1000).endpoints[0].lastHeartbeat).toBe(now + 1000);
    const isolated = new MultiMachineInferenceRegistry();
    isolated.upsert({ ...ep("unknown", 0, 1), models: [{ id: "m", contextTokens: 32768 }] } as never);
    expect(isolated.route({ priority: "background", idempotent: true }, now)?.endpoint.id).toBe("unknown");
    const reset = new MultiMachineInferenceRegistry();
    reset.setQualificationArtifact({ generatedAt: now, results: [] });
    reset.upsert({ ...ep("unknown", 0, 1), models: [{ id: "m", contextTokens: 32768 }] } as never);
    expect(reset.route({ priority: "background", idempotent: true }, now)).toBeUndefined();
    reset.setQualificationArtifact(undefined);
    expect(reset.route({ priority: "background", idempotent: true }, now)?.endpoint.id).toBe("unknown");
    const scoped = new MultiMachineInferenceRegistry();
    scoped.setQualificationArtifact({ generatedAt: now, results: [] });
    scoped.upsert({ ...ep("unknown", 0, 1), models: [{ id: "m", contextTokens: 32768 }] } as never);
    expect(scoped.route({ priority: "background", idempotent: true, endpointId: "unknown", explicitQualificationOverride: true }, now)?.endpoint.id).toBe("unknown");
    expect(scoped.route({ priority: "background", idempotent: true, endpointId: "unknown" }, now)).toBeUndefined();
    const expiredRestart = new MultiMachineInferenceRegistry();
    expiredRestart.upsert({ ...ep("expired", 0, 1), models: [{ id: "m", contextTokens: 32768, qualification: "qualified", qualificationExpiresAt: now - 1 }] } as never);
    expect(expiredRestart.route({ priority: "background", idempotent: true }, now)).toBeUndefined();
    const nan = new MultiMachineInferenceRegistry();
    nan.upsert({ ...ep("nan", 0, 1), lastHeartbeat: Number.NaN, models: [{ id: "m", contextTokens: 32768, qualification: "qualified" }] } as never);
    expect(nan.route({ priority: "background", idempotent: true }, now)).toBeUndefined();
  });

  it("qualification artifact producer format, stale fail-closed gap-E", () => {
    const fresh = parseQualificationArtifact({ generatedAt: now, results: [
      { model: "good", status: "PASS", score: 0.9, repeats: 3 },
      { model: "weak", status: "PASS", score: 0.5, repeats: 3 },
      { instanceId: "few", status: "qualified", score: 0.95, repeats: 1 },
    ] }, now);
    expect(fresh.get("model:good")).toMatchObject({ qualification: "qualified", supervisedOnly: false, score: 0.9, repeats: 3 });
    expect(fresh.get("model:weak")?.qualification).toBe("unqualified");
    expect(fresh.get("instance:few")?.supervisedOnly).toBe(true);
    const stale = parseQualificationArtifact({ generatedAt: new Date(now).toISOString(), expiresAt: new Date(now - 1).toISOString(), results: [{ model: "good", status: "qualified", score: 0.9, repeats: 3 }] }, now);
    expect(stale.get("model:good")).toMatchObject({ qualification: "unknown", supervisedOnly: true });
    const strict = parseQualificationArtifact({ schemaVersion: 1, generatedAt: now, results: [
      { model: "noscore", status: "qualified", repeats: 3 },
      { model: "frac", status: "qualified", score: 0.9, repeats: 3.5 },
      { model: "unk", status: "unknown", score: 0.9, repeats: 3 },
      { model: "conflict", status: "qualified", score: 0.9, repeats: 3 },
      { model: "conflict", status: "unqualified", score: 0.1, repeats: 3 },
    ] }, now);
    expect(strict.get("model:noscore")?.qualification).toBe("unqualified");
    expect(strict.get("model:frac")?.qualification).toBe("unqualified");
    expect(strict.get("model:unk")?.qualification).toBe("unknown");
    expect(strict.get("model:conflict")?.qualification).toBe("unknown");
    expect(parseQualificationArtifact({ schemaVersion: 2, generatedAt: now, results: [{ model: "x", status: "qualified", score: 1, repeats: 3 }] }, now).size).toBe(0);
    expect(parseQualificationArtifact({ results: [{ model: "x", status: "qualified", score: 1, repeats: 3 }] }, now).get("model:x")?.qualification).toBe("unknown");
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels([{ model: "good", providerName: "llamarack", knownContextLength: 32768 } as never], r, now, undefined, { generatedAt: now, results: [{ model: "good", status: "qualified", score: 0.9, repeats: 3 }] });
    expect(r.route({ priority: "background", idempotent: true }, now)?.reason).toContain("qualification qualified");
  });

  it("routes interactive to lowest latency available endpoint", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(ep("slow", 0, 900));
    r.upsert(ep("fast", 0, 100));
    r.upsert(ep("busy", 1, 1));
    expect(
      r.route(
        {
          priority: "interactive",
          idempotent: true,
          capability: "summarization",
        },
        now,
      )?.endpoint.id,
    ).toBe("fast");
  });
  it("provider priority: preferred kind beats legacy latency, no silent legacy fallback", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("legacy", 0, 1), kind: "ollama" as const });
    r.upsert(ep("preferred", 0, 900));
    expect(
      r.route({ priority: "background", idempotent: true }, now)?.endpoint.id,
    ).toBe("preferred");
    r.disconnect("preferred");
    expect(
      r.route({ priority: "background", idempotent: true }, now),
    ).toBeUndefined();
    expect(
      r.route(
        {
          priority: "background",
          idempotent: true,
          allowLegacyFallback: true,
        } as never,
        now,
      )?.endpoint.id,
    ).toBe("legacy");
    expect(
      r.route({ priority: "background", idempotent: true, kind: "ollama" }, now)
        ?.endpoint.id,
    ).toBe("legacy");
  });
  it("disconnect removes models and reconnect rediscovers", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(ep("a", 0, 1));
    expect(r.models(now)).toHaveLength(1);
    r.disconnect("a");
    expect(r.models(now)).toHaveLength(0);
    r.upsert(ep("a", 0, 1));
    expect(r.models(now)).toHaveLength(1);
  });
  it("spreads workers across instances by endpoint plus UUID capacity", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("host", 1, 10, 32768), capacity: 2, models: [
      { id: "m", instanceId: "uuid-a", contextTokens: 32768, parallelSlots: 1, active: 1 },
      { id: "m", instanceId: "uuid-b", contextTokens: 32768, parallelSlots: 1, active: 0 },
    ] } as never);
    const route = r.route({ priority: "background", idempotent: true, minContextTokens: 32768 }, now);
    expect(route?.instanceId).toBe("uuid-b");
    expect(route?.reason).toContain("instance uuid-b");
  });
  it("spreads across instances when instance capacity is unknown, no pileup", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("host", 2, 10, 32768), capacity: 4, models: [
      { id: "m", instanceId: "uuid-a", contextTokens: 32768, active: 2 },
      { id: "m", instanceId: "uuid-b", contextTokens: 32768, active: 0 },
    ] } as never);
    expect(r.route({ priority: "background", idempotent: true, minContextTokens: 32768 }, now)?.instanceId).toBe("uuid-b");
  });
  it("snapshot carries Instance UUID from model identity metadata", () => {
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels([{ model: "new-slug", title: "Model One", providerName: "llamarack", apiBase: "http://127.0.0.1:8888/v1", origin: "ssh", originName: "gpu-box", knownContextLength: 32768, modelIdentity: { id: "model:v2:gpu-box:uuid-1", displayName: "Model One", metadata: { instanceId: "uuid-1" } } } as never], r, now, (m: any) => m.modelIdentity.id);
    const route = r.route({ priority: "background", idempotent: true, minContextTokens: 32768 }, now);
    expect(route?.instanceId).toBe("uuid-1");
    expect(route?.model.id).toBe("new-slug");
    expect(r.route({ priority: "background", idempotent: true, modelId: "old-slug" }, now)).toBeUndefined();
  });
  it("filters context and stale endpoints", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(ep("small", 0, 1, 4096));
    r.upsert({ ...ep("stale", 0, 1, 131072), observedAt: now - 120000 });
    expect(
      r.route(
        { priority: "background", idempotent: true, minContextTokens: 32768 },
        now,
      ),
    ).toBeUndefined();
  });
  it("does not route a 32K worker to a llama.cpp instance loaded at 8192", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({
      ...ep("fixed", 0, 1, 8192),
      models: [
        {
          id: "m",
          contextTokens: 8192,
          trainedContextTokens: 128000,
          loadedContextTokens: 8192,
          effectiveContextTokens: 8192,
          capabilities: ["summarization"],
        },
      ],
    });
    expect(
      r.route(
        { priority: "background", idempotent: true, minContextTokens: 32768 },
        now,
      ),
    ).toBeUndefined();
    expect(
      r.route(
        { priority: "background", idempotent: true, minContextTokens: 8192 },
        now,
      )?.endpoint.id,
    ).toBe("fixed");
  });
  it("fails over only idempotent unsubmitted work", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(ep("a", 0, 1));
    r.upsert(ep("b", 0, 2));
    const out = await r.execute(
      { priority: "background", idempotent: true },
      "h",
      async (route) => {
        if (route.endpoint.id === "a") throw new Error("down");
        return "ok";
      },
    );
    expect(out.result).toBe("ok");
    expect(out.attempts).toEqual([
      routeKeyParts("a", undefined, undefined, "m"),
      routeKeyParts("b", undefined, undefined, "m"),
    ]);
    await expect(
      r.execute(
        { priority: "background", idempotent: true, uncertain: true },
        "h",
        async () => "x",
      ),
    ).rejects.toThrow(/Failover refused/);
    await expect(
      r.execute(
        { priority: "background", idempotent: false },
        "h",
        async () => {
          throw new Error("no");
        },
      ),
    ).rejects.toThrow("no");
  });

  it("models multiple GPUs, placement, affinity and concurrent shared model slots", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({
      id: "fleet",
      kind: "llamarack",
      connected: true,
      healthy: true,
      capacity: 6,
      active: 0,
      latencyMs: 10,
      observedAt: now,
      devices: [
        {
          id: "gpu0",
          index: 0,
          capacity: 4,
          parallelSlots: 4,
          active: 0,
          queueDepth: 0,
          vramFreeMiB: 16000,
          vramTotalMiB: 20000,
        },
        {
          id: "gpu1",
          index: 1,
          capacity: 2,
          parallelSlots: 2,
          active: 1,
          queueDepth: 3,
          vramFreeMiB: 4000,
          vramTotalMiB: 8000,
        },
      ],
      models: [
        {
          id: "shared",
          contextTokens: 32768,
          capabilities: ["summarization"],
          deviceIds: ["gpu0", "gpu1"],
          parallelSlots: 4,
          vramPerSlotMiB: 2000,
          contextPerSlot: 8192,
        },
        {
          id: "small",
          contextTokens: 8192,
          capabilities: ["classification"],
          deviceIds: ["gpu1"],
          parallelSlots: 2,
        },
      ],
    });
    expect(
      r.route(
        {
          priority: "background",
          idempotent: true,
          modelId: "shared",
          contextTokens: 8192,
        },
        now,
      )?.device?.id,
    ).toBe("gpu0");
    expect(
      r.route(
        { priority: "background", idempotent: true, modelId: "small" },
        now,
      )?.device?.id,
    ).toBe("gpu1");
    expect(
      r.route(
        {
          priority: "interactive",
          idempotent: true,
          modelId: "shared",
          affinityDeviceId: "gpu1",
        },
        now,
      )?.device?.id,
    ).toBe("gpu1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const runs = Array.from({ length: 4 }, (_, i) =>
      r.execute(
        {
          priority: "background",
          idempotent: true,
          modelId: "shared",
          fairnessKey: `agent-${i}`,
        },
        `holder-${i}`,
        async () => {
          started++;
          await gate;
          return i;
        },
      ),
    );
    await vi.waitFor(() => expect(started).toBe(4));
    expect(r.snapshot(now).endpoints[0].devices).toHaveLength(2);
    release();
    await expect(Promise.all(runs)).resolves.toHaveLength(4);
  });
  it("snapshots provider discovery grouped by endpoint with devices and slots", () => {
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels(
      [
        {
          model: "a",
          title: "A",
          providerName: "llamarack",
          apiBase: "http://host:8000/v1",
          knownContextLength: 32768,
          routing: { parallelSlots: 4, deviceIds: ["gpu0"] },
          inferenceDevices: [
            { id: "gpu0", capacity: 4, active: 0, vramFreeMiB: 12000 },
          ],
        },
        {
          model: "b",
          title: "B",
          providerName: "llamarack",
          apiBase: "http://host:8000/v1",
          knownContextLength: 8192,
          routing: { parallelSlots: 2, deviceIds: ["gpu1"] },
        },
      ],
      r,
      now,
      (m) => m.title ?? m.model,
    );
    expect(r.snapshot(now).endpoints).toHaveLength(1);
    expect(
      r.route(
        { priority: "interactive", idempotent: true, selectionId: "A" },
        now,
      )?.device?.id,
    ).toBe("gpu0");
    snapshotProviderModels([], r, now);
    expect(r.models(now)).toHaveLength(0);
    expect(r.snapshot(now).endpoints[0].connected).toBe(false);
  });

  it("explicit local originName is not an SSH endpoint identity", () => {
    const model = {
      model: "m",
      title: "M",
      providerName: "llamarack",
      apiBase: "http://llamarack:8000/v1",
      origin: "local",
      originName: "llamarack",
      knownContextLength: 32768,
    };
    expect(providerEndpointId(model)).not.toContain("ssh:");
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels(
      [model],
      r,
      now,
      (entry) => entry.title ?? entry.model,
    );
    expect(r.snapshot(now).endpoints[0].origin).toBe("local");
  });

  it("fleet queues interactive before background and aged background is not starved", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("only", 0, 1), capacity: 1 });
    let clock = now;
    const scheduler = new FleetScheduler(
      r,
      new ReservationManager(),
      new ConversationAffinityStore(),
      { agingMs: 1000, now: () => clock },
    );
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = scheduler.schedule(
      { priority: "background", idempotent: true },
      "first",
      async () => {
        order.push("first");
        await gate;
      },
    );
    const bg = scheduler.schedule(
      { priority: "background", idempotent: true },
      "bg",
      async () => {
        order.push("bg");
      },
    );
    const interactive = scheduler.schedule(
      { priority: "interactive", idempotent: true },
      "ui",
      async () => {
        order.push("ui");
      },
    );
    expect(
      scheduler
        .snapshot()
        .queued.map((q) => q.holderId)
        .sort(),
    ).toEqual(["bg", "ui"]);
    release();
    await Promise.all([first, bg, interactive]);
    expect(order).toEqual(["first", "ui", "bg"]);
    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    const order2: string[] = [];
    const hold = scheduler.schedule(
      { priority: "interactive", idempotent: true },
      "hold",
      async () => {
        await gate2;
      },
    );
    const aged = scheduler.schedule(
      { priority: "background", idempotent: true },
      "aged",
      async () => {
        order2.push("aged");
      },
    );
    clock = now + 5000;
    const lateUi = scheduler.schedule(
      { priority: "interactive", idempotent: true },
      "late-ui",
      async () => {
        order2.push("late-ui");
      },
    );
    release2();
    await Promise.all([hold, aged, lateUi]);
    expect(order2).toEqual(["aged", "late-ui"]);
  });
  it("fleet lease expiry while remote task active fences completion gap-D", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("only", 0, 1), capacity: 1 });
    let fakeNow = 1000;
    const admission = new ReservationManager({ leaseMs: 90, now: () => fakeNow });
    const scheduler = new FleetScheduler(r, admission, new ConversationAffinityStore());
    let leaseSignal: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const first = scheduler.schedule(
      { priority: "background", idempotent: true },
      "remote-a",
      async (_route, signal) => {
        leaseSignal = signal;
        started();
        await new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 500);
        });
        return "late-result";
      },
    );
    await startedPromise;
    fakeNow += 10000;
    await expect(first).rejects.toThrow(/lease expired/i);
    expect(leaseSignal?.aborted).toBe(true);
    const replacement = await scheduler.schedule(
      { priority: "background", idempotent: true },
      "remote-b",
      async () => "replacement-result",
    );
    expect(replacement.result).toBe("replacement-result");
    scheduler.dispose();
  });

  it("fleet grant isCurrent checks lease generation time, not only abort gap-D", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("only", 0, 1), capacity: 1 });
    let fakeNow = 1000;
    const admission = new ReservationManager({ leaseMs: 90, now: () => fakeNow });
    const scheduler = new FleetScheduler(r, admission, new ConversationAffinityStore());
    const grant = await scheduler.acquire({ priority: "background", idempotent: true }, "grant-a");
    expect(grant.isCurrent()).toBe(true);
    fakeNow += 10000;
    expect(grant.signal.aborted).toBe(false);
    expect(grant.isCurrent()).toBe(false);
    grant.release();
    scheduler.dispose();
  });

  it("affinity pins endpoint device instance model, concurrent sessions, TTL disconnect migration", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string, latencyMs: number) => ({
      id,
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 8,
      active: 0,
      latencyMs,
      observedAt: Date.now(),
      devices: [
        {
          id: "gpu0",
          capacity: 4,
          parallelSlots: 4,
          active: 0,
          vramFreeMiB: 16000,
        },
        {
          id: "gpu1",
          capacity: 4,
          parallelSlots: 4,
          active: 0,
          vramFreeMiB: 16000,
        },
      ],
      models: [
        {
          id: "shared",
          instanceId: "inst-a",
          contextTokens: 32768,
          deviceIds: ["gpu0"],
          parallelSlots: 4,
          vramPerSlotMiB: 2000,
          contextPerSlot: 8192,
        },
        {
          id: "other",
          instanceId: "inst-b",
          contextTokens: 16384,
          deviceIds: ["gpu0"],
          parallelSlots: 2,
        },
      ],
    });
    r.upsert(endpoint("near", 10));
    r.upsert(endpoint("far", 900));
    const affinity = new ConversationAffinityStore(1000);
    const scheduler = new FleetScheduler(r, new ReservationManager(), affinity);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const runs = [0, 1, 2].map((i) =>
      scheduler.schedule(
        {
          priority: "background",
          idempotent: true,
          modelId: "shared",
          sessionId: "s0",
          scratch: { scratchRef: "scratch-0" },
        },
        `agent-${i}`,
        async (route) => {
          started++;
          await gate;
          return route.provenance;
        },
      ),
    );
    const otherRun = scheduler.schedule(
      {
        priority: "background",
        idempotent: true,
        modelId: "other",
        sessionId: "s-other",
      },
      "agent-other",
      async (route) => {
        started++;
        await gate;
        return route.provenance;
      },
    );
    await vi.waitFor(() => expect(started).toBe(4));
    expect(affinity.get("s0")?.activeRequests).toBe(3);
    expect(affinity.get("s-other")?.activeRequests).toBe(1);
    const pin = affinity.get("s0")!;
    expect(pin).toMatchObject({
      endpointId: "near",
      deviceId: "gpu0",
      instanceId: "inst-a",
      modelId: "shared",
    });
    expect(
      affinity.migrate(
        "s0",
        r.route({
          priority: "background",
          idempotent: true,
          endpointId: "far",
          modelId: "shared",
        })!,
      ).migrated,
    ).toBe(false);
    await expect(
      scheduler.requestUnload(
        {
          endpointId: "near",
          deviceId: "gpu0",
          instanceId: "inst-a",
          modelId: "shared",
        },
        () => {},
      ),
    ).resolves.toMatchObject({ unloaded: false });
    release();
    const provenances = (await Promise.all(runs)).map((x) => x.result);
    await otherRun;
    expect(
      provenances.every(
        (p) =>
          p.endpointId === "near" &&
          p.deviceId === "gpu0" &&
          p.instanceId === "inst-a",
      ),
    ).toBe(true);
    await expect(
      scheduler.requestUnload(
        {
          endpointId: "near",
          deviceId: "gpu0",
          instanceId: "inst-a",
          modelId: "shared",
        },
        () => {},
      ),
    ).resolves.toMatchObject({ unloaded: true });
    const again = await scheduler.schedule(
      {
        priority: "interactive",
        idempotent: true,
        modelId: "shared",
        sessionId: "s0",
      },
      "agent-again",
      async (route) => route.provenance,
    );
    expect(again.result).toMatchObject({
      endpointId: "near",
      deviceId: "gpu0",
      instanceId: "inst-a",
    });
    r.disconnect("near");
    affinity.invalidateEndpoint("near");
    expect(affinity.get("s0")?.state).toBe("disconnected");
    expect(affinity.continuity("s0")).toEqual({ scratchRef: "scratch-0" });
    const moved = await scheduler.schedule(
      {
        priority: "interactive",
        idempotent: true,
        modelId: "shared",
        sessionId: "s0",
      },
      "agent-moved",
      async (route) => route.provenance,
    );
    expect(moved.result.endpointId).toBe("far");
    expect(affinity.get("s0")).toMatchObject({
      endpointId: "far",
      state: "pinned",
      scratch: { scratchRef: "scratch-0" },
    });
    expect(affinity.get("s0", Date.now() + 60_000)?.state).toBe("expired");
  });
  it("affinity TTL renewal expiry, idle migration, shared pinned sessions and device contention", async () => {
    const base = Date.now();
    let clock = base;
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string, latencyMs: number) => ({
      id,
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 4,
      active: 0,
      latencyMs,
      observedAt: base,
      devices: [
        {
          id: "gpu0",
          resourceId: `${id}:gpu0`,
          capacity: 2,
          parallelSlots: 2,
          active: 0,
          vramFreeMiB: 16000,
        },
      ],
      models: [
        {
          id: "shared",
          instanceId: "inst-a",
          deviceIds: ["gpu0"],
          parallelSlots: 2,
        },
        {
          id: "other",
          instanceId: "inst-b",
          deviceIds: ["gpu0"],
          parallelSlots: 2,
        },
      ],
    });
    r.upsert(endpoint("near", 100));
    r.upsert(endpoint("far", 10));
    const affinity = new ConversationAffinityStore(1000);
    const scheduler = new FleetScheduler(
      r,
      new ReservationManager(),
      affinity,
      { now: () => clock },
    );
    const gates = [0, 1].map(() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    });
    let started = 0;
    const sessions = ["s1", "s2"].map((sessionId, i) =>
      scheduler.schedule(
        {
          priority: "background",
          idempotent: true,
          endpointId: "near",
          modelId: "shared",
          sessionId,
          scratch: { ref: sessionId },
        },
        `pinned-${i}`,
        async (route) => {
          started++;
          await gates[i].promise;
          return route.provenance;
        },
      ),
    );
    await vi.waitFor(() => expect(started).toBe(2));
    expect(affinity.get("s1", clock)).toMatchObject({
      endpointId: "near",
      deviceId: "gpu0",
      instanceId: "inst-a",
      activeRequests: 1,
    });
    expect(affinity.get("s2", clock)).toMatchObject({
      endpointId: "near",
      deviceId: "gpu0",
      instanceId: "inst-a",
      activeRequests: 1,
    });
    expect(
      affinity.migrate(
        "s1",
        r.route(
          {
            priority: "background",
            idempotent: true,
            endpointId: "far",
            modelId: "shared",
          },
          clock,
        )!,
        { now: clock },
      ).migrated,
    ).toBe(false);
    await expect(
      scheduler.requestUnload(
        {
          endpointId: "near",
          deviceId: "gpu0",
          instanceId: "inst-a",
          modelId: "shared",
        },
        () => {},
      ),
    ).resolves.toMatchObject({ unloaded: false });
    let otherStarted = false;
    const other = scheduler.schedule(
      {
        priority: "background",
        idempotent: true,
        endpointId: "near",
        modelId: "other",
        sessionId: "s3",
      },
      "other-model",
      async (route) => {
        otherStarted = true;
        return route.provenance;
      },
    );
    await vi.waitFor(() =>
      expect(scheduler.snapshot().queued.map((q) => q.holderId)).toContain(
        "other-model",
      ),
    );
    expect(otherStarted).toBe(false);
    gates[0].release();
    await expect(other).resolves.toMatchObject({
      result: {
        endpointId: "near",
        deviceId: "gpu0",
        instanceId: "inst-b",
        modelId: "other",
      },
    });
    gates[1].release();
    await Promise.all(sessions);
    await expect(
      scheduler.requestUnload(
        {
          endpointId: "near",
          deviceId: "gpu0",
          instanceId: "inst-a",
          modelId: "shared",
        },
        () => {},
      ),
    ).resolves.toMatchObject({ unloaded: true });
    const farRoute = r.route(
      {
        priority: "background",
        idempotent: true,
        endpointId: "far",
        modelId: "shared",
      },
      clock,
    )!;
    expect(affinity.migrate("s1", farRoute, { now: clock })).toMatchObject({
      migrated: true,
      record: { endpointId: "far", scratch: { ref: "s1" } },
    });
    clock = base + 500;
    await scheduler.schedule(
      {
        priority: "interactive",
        idempotent: true,
        endpointId: "near",
        modelId: "shared",
        sessionId: "s2",
      },
      "renew-s2",
      async (route) => route.provenance,
    );
    expect(affinity.get("s2", base + 1400)?.state).toBe("pinned");
    expect(affinity.get("s2", base + 1600)?.state).toBe("expired");
    clock = base + 1600;
    r.upsert(endpoint("near", 1000));
    r.upsert(endpoint("far", 0));
    const repinned = await scheduler.schedule(
      {
        priority: "interactive",
        idempotent: true,
        modelId: "shared",
        sessionId: "s2",
      },
      "repinned-s2",
      async (route) => route.provenance,
    );
    expect(repinned.result.endpointId).toBe("far");
    expect(affinity.get("s2", clock)).toMatchObject({
      endpointId: "far",
      state: "pinned",
      scratch: { ref: "s2" },
    });
  });
  it("fleet failover excludes failed device instance, submitted work never fails over", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({
      id: "multi",
      kind: "llamarack",
      connected: true,
      healthy: true,
      capacity: 4,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [
        { id: "gpu0", capacity: 2, active: 0, latencyMs: 1 },
        { id: "gpu1", capacity: 2, active: 0, latencyMs: 50 },
      ],
      models: [
        {
          id: "m",
          instanceId: "inst",
          deviceIds: ["gpu0", "gpu1"],
          parallelSlots: 2,
        },
      ],
    });
    const scheduler = new FleetScheduler(
      r,
      new ReservationManager(),
      new ConversationAffinityStore(),
    );
    const out = await scheduler.schedule(
      { priority: "background", idempotent: true, modelId: "m" },
      "h",
      async (route) => {
        if (route.device?.id === "gpu0") throw new Error("device down");
        return route.device?.id;
      },
    );
    expect(out.result).toBe("gpu1");
    expect(out.attempts).toEqual([
      routeKeyParts("multi", "gpu0", "inst", "m"),
      routeKeyParts("multi", "gpu1", "inst", "m"),
    ]);
    await expect(
      scheduler.schedule(
        { priority: "background", idempotent: true, submitted: true },
        "h2",
        async () => "x",
      ),
    ).rejects.toThrow(/Failover refused/);
  });

  it("acquire holds shared device capacity, interactive jumps queued background, affinity failover expires pin", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (
      id: string,
      kind: "local-swarm" | "llamarack",
      latencyMs: number,
    ) => ({
      id,
      kind,
      connected: true,
      healthy: true,
      capacity: 4,
      active: 0,
      latencyMs,
      observedAt: Date.now(),
      devices: [
        {
          id: "machine-a:gpu0",
          resourceId: "machine-a:gpu0",
          capacity: 1,
          parallelSlots: 1,
          active: 0,
          vramFreeMiB: 8000,
        },
      ],
      models: [
        {
          id: "shared",
          instanceId: "inst-shared",
          contextTokens: 8192,
          capabilities: ["summarization"],
          deviceIds: ["machine-a:gpu0"],
          parallelSlots: 4,
        },
      ],
    });
    r.upsert(endpoint("swarm-a", "local-swarm", 1));
    r.upsert(endpoint("direct-a", "llamarack", 2));
    const affinity = new ConversationAffinityStore(1000);
    const scheduler = new FleetScheduler(r, new ReservationManager(), affinity);
    const first = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        kind: "local-swarm",
        capability: "summarization",
        sessionId: "s-acquire",
      },
      "first",
    );
    expect(first.route.provenance).toMatchObject({
      endpointId: "swarm-a",
      deviceId: "machine-a:gpu0",
      instanceId: "inst-shared",
      modelId: "shared",
    });
    const order: string[] = [];
    const bgPromise = scheduler
      .acquire(
        {
          priority: "background",
          idempotent: true,
          kind: "local-swarm",
          capability: "summarization",
        },
        "bg",
      )
      .then((grant) => {
        order.push("bg");
        return grant;
      });
    const uiPromise = scheduler
      .acquire(
        {
          priority: "interactive",
          idempotent: true,
          endpointId: "direct-a",
          modelId: "shared",
        },
        "ui",
      )
      .then((grant) => {
        order.push("ui");
        return grant;
      });
    await vi.waitFor(() =>
      expect(
        scheduler
          .snapshot()
          .queued.map((q) => q.holderId)
          .sort(),
      ).toEqual(["bg", "ui"]),
    );
    first.release();
    const ui = await uiPromise;
    expect(order).toEqual(["ui"]);
    ui.release();
    const bg = await bgPromise;
    expect(order).toEqual(["ui", "bg"]);
    bg.release();
    const pinned = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        kind: "local-swarm",
        capability: "summarization",
        sessionId: "s-acquire",
      },
      "pinned",
    );
    expect(pinned.route.endpoint.id).toBe("swarm-a");
    pinned.fail(new Error("disconnected before submission"), true, false);
    await vi.waitFor(() =>
      expect(affinity.get("s-acquire")?.state).toBe("disconnected"),
    );
    r.upsert(endpoint("swarm-b", "local-swarm", 3));
    const moved = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        kind: "local-swarm",
        capability: "summarization",
        sessionId: "s-acquire",
        excludeRoutes: [
          routeKeyParts("swarm-a", "machine-a:gpu0", "inst-shared", "shared"),
        ],
      },
      "moved",
    );
    expect(moved.route.endpoint.id).toBe("swarm-b");
    moved.release();
    await vi.waitFor(() =>
      expect(affinity.get("s-acquire")?.activeRequests).toBe(0),
    );
    r.disconnect("swarm-b");
    expect(affinity.get("s-acquire")?.state).toBe("disconnected");
    expect(r.models().some((entry) => entry.endpointId === "swarm-b")).toBe(
      false,
    );
  });
  it("routing devices snapshot and rediscovery preserves active counts", () => {
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels(
      [
        {
          model: "m",
          title: "M",
          providerName: "ollama",
          apiBase: "http://machine-b:11434",
          knownContextLength: 8192,
          routing: {
            parallelSlots: 2,
            instanceId: "inst-b",
            devices: [
              {
                id: "machine-b:gpu0",
                capacity: 2,
                parallelSlots: 2,
                vramFreeMiB: 12000,
                vramTotalMiB: 20000,
              },
            ],
          },
        },
      ],
      r,
      now,
      (m) => m.title ?? m.model,
    );
    const route = r.route(
      { priority: "interactive", idempotent: true, selectionId: "M" },
      now,
    )!;
    expect(route.provenance).toMatchObject({
      deviceId: "machine-b:gpu0",
      instanceId: "inst-b",
      modelId: "m",
    });
    r.recordStart(
      route.endpoint.id,
      route.device?.id,
      route.model.id,
      route.instanceId,
      now,
    );
    snapshotProviderModels(
      [
        {
          model: "m",
          title: "M",
          providerName: "ollama",
          apiBase: "http://machine-b:11434",
          knownContextLength: 8192,
          routing: {
            parallelSlots: 2,
            instanceId: "inst-b",
            devices: [
              {
                id: "machine-b:gpu0",
                capacity: 2,
                parallelSlots: 2,
                vramFreeMiB: 12000,
                vramTotalMiB: 20000,
              },
            ],
          },
        },
      ],
      r,
      now,
      (m) => m.title ?? m.model,
    );
    expect(r.snapshot(now).endpoints[0]).toMatchObject({
      active: 1,
      capacity: 2,
    });
    expect(r.snapshot(now).endpoints[0].devices[0].active).toBe(1);
    expect(r.snapshot(now).endpoints[0].models[0].active).toBe(1);
  });

  it("cross-machine identical device instance model ids do not collide in admission pools", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string) => ({
      id,
      kind: "local-swarm" as const,
      connected: true,
      healthy: true,
      capacity: 1,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 1, parallelSlots: 1, active: 0 }],
      models: [
        {
          id: "shared",
          instanceId: "inst",
          capabilities: ["summarization"],
          deviceIds: ["gpu0"],
          parallelSlots: 1,
        },
      ],
    });
    r.upsert(endpoint("machine-a:swarm"));
    r.upsert(endpoint("machine-b:swarm"));
    const admission = new ReservationManager();
    const scheduler = new FleetScheduler(
      r,
      admission,
      new ConversationAffinityStore(),
    );
    const a = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        endpointId: "machine-a:swarm",
        modelId: "shared",
      },
      "a",
    );
    const b = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        endpointId: "machine-b:swarm",
        modelId: "shared",
      },
      "b",
    );
    expect(a.route.provenance).toMatchObject({
      endpointId: "machine-a:swarm",
      deviceId: "gpu0",
      instanceId: "inst",
    });
    expect(b.route.provenance).toMatchObject({
      endpointId: "machine-b:swarm",
      deviceId: "gpu0",
      instanceId: "inst",
    });
    expect(admission.snapshot().filter((pool) => pool.active > 0)).toHaveLength(
      6,
    );
    a.release();
    b.release();
    await vi.waitFor(() => expect(admission.activeCount()).toBe(0));
  });
  it("disconnect reroutes queued unsubmitted work and releases reservations, uncertain never runs", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string, latencyMs: number) => ({
      id,
      kind: "local-swarm" as const,
      connected: true,
      healthy: true,
      capacity: 1,
      active: 0,
      latencyMs,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 1, parallelSlots: 1, active: 0 }],
      models: [
        {
          id: "shared",
          instanceId: "inst",
          capabilities: ["summarization"],
          deviceIds: ["gpu0"],
          parallelSlots: 1,
        },
      ],
    });
    r.upsert(endpoint("machine-a:swarm", 1));
    r.upsert(endpoint("machine-b:swarm", 2));
    const admission = new ReservationManager();
    const affinity = new ConversationAffinityStore();
    const scheduler = new FleetScheduler(r, admission, affinity);
    const first = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        endpointId: "machine-a:swarm",
        sessionId: "s-disconnect",
      },
      "first",
    );
    const queuedPromise = scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        kind: "local-swarm",
        capability: "summarization",
        sessionId: "s-disconnect",
      },
      "queued",
    );
    await vi.waitFor(() =>
      expect(scheduler.snapshot().queued.map((q) => q.holderId)).toEqual([
        "queued",
      ]),
    );
    r.disconnect("machine-a:swarm");
    expect(
      r.models().some((entry) => entry.endpointId === "machine-a:swarm"),
    ).toBe(false);
    first.fail(
      new Error("endpoint disconnected before submission"),
      true,
      false,
    );
    const queued = await queuedPromise;
    expect(queued.route.endpoint.id).toBe("machine-b:swarm");
    queued.release();
    await vi.waitFor(() => expect(admission.activeCount()).toBe(0));
    expect(affinity.get("s-disconnect")).toMatchObject({
      endpointId: "machine-b:swarm",
      state: "pinned",
    });
    let ran = false;
    await expect(
      scheduler.schedule(
        { priority: "background", idempotent: true, uncertain: true },
        "uncertain",
        async () => {
          ran = true;
        },
      ),
    ).rejects.toThrow(/Failover refused/);
    await expect(
      scheduler.schedule(
        { priority: "background", idempotent: true, submitted: true },
        "submitted",
        async () => {
          ran = true;
        },
      ),
    ).rejects.toThrow(/Failover refused/);
    expect(ran).toBe(false);
    expect(admission.activeCount()).toBe(0);
  });

  it("adversarial identity, missing fields, stale touch and duplicate ids fail closed", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string, deviceId: string) => ({
      id,
      kind: "local-swarm" as const,
      connected: true,
      healthy: true,
      capacity: 1,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [{ id: deviceId, capacity: 1, parallelSlots: 1, active: 0 }],
      models: [
        {
          id: "m",
          instanceId: "i",
          capabilities: ["summarization"],
          deviceIds: [deviceId],
          parallelSlots: 1,
        },
      ],
    });
    r.upsert(endpoint("a/b", "c"));
    r.upsert(endpoint("a", "b/c"));
    const admission = new ReservationManager();
    const scheduler = new FleetScheduler(
      r,
      admission,
      new ConversationAffinityStore(),
    );
    const first = await scheduler.acquire(
      { priority: "background", idempotent: true, endpointId: "a/b" },
      "first",
    );
    const second = await scheduler.acquire(
      { priority: "background", idempotent: true, endpointId: "a" },
      "second",
    );
    expect(routeKeyParts("a/b", "c", "i", "m")).not.toBe(
      routeKeyParts("a", "b/c", "i", "m"),
    );
    expect(admission.snapshot().filter((pool) => pool.active > 0)).toHaveLength(
      6,
    );
    first.release();
    second.release();
    await vi.waitFor(() => expect(admission.activeCount()).toBe(0));
    scheduler.dispose();

    const missing = new MultiMachineInferenceRegistry();
    missing.upsert({
      id: "missing-device",
      kind: "ollama",
      connected: true,
      healthy: true,
      active: 0,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 1, active: 0 }],
      models: [{ id: "m", deviceIds: ["gpu-missing"], parallelSlots: 1 }],
    });
    expect(
      missing.route({ priority: "background", idempotent: true, modelId: "m" }),
    ).toBeUndefined();
    missing.upsert({
      id: "unknown-capacity",
      kind: "ollama",
      connected: true,
      healthy: true,
      active: 1,
      observedAt: Date.now(),
      models: [{ id: "m" }],
    });
    expect(
      missing.route({
        priority: "background",
        idempotent: true,
        endpointId: "unknown-capacity",
        modelId: "m",
      }),
    ).toBeUndefined();
    missing.upsert({
      id: "duplicate-devices",
      kind: "ollama",
      connected: true,
      healthy: true,
      active: 0,
      observedAt: Date.now(),
      devices: [
        { id: "gpu0", capacity: 1, active: 0 },
        { id: "gpu0", capacity: 4, active: 0 },
      ],
      models: [{ id: "m", deviceIds: ["gpu0"], parallelSlots: 1 }],
    });
    expect(
      missing.route({
        priority: "background",
        idempotent: true,
        endpointId: "duplicate-devices",
        modelId: "m",
      }),
    ).toBeUndefined();
    expect(
      missing.snapshot().endpoints.find((e) => e.id === "duplicate-devices")
        ?.identityConflict,
    ).toBe(true);

    const stale = new MultiMachineInferenceRegistry();
    stale.upsert({
      ...ep("stale-touch", 0, 1),
      observedAt: Date.now() - 120_000,
    });
    stale.touch("stale-touch");
    expect(
      stale.route({
        priority: "background",
        idempotent: true,
        endpointId: "stale-touch",
      }),
    ).toBeUndefined();
    expect(stale.canUnload({ endpointId: "nope", modelId: "m" }).allowed).toBe(
      false,
    );
  });
  it("queue timeout and abort do not settle granted work or leak reservations", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({ ...ep("only-timeout", 0, 1), observedAt: Date.now() });
    const admission = new ReservationManager();
    const scheduler = new FleetScheduler(
      r,
      admission,
      new ConversationAffinityStore(),
    );
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const run = scheduler.schedule(
      { priority: "background", idempotent: false, queueTimeoutMs: 10 },
      "granted",
      async () => {
        started = true;
        await gate;
        return "done";
      },
      controller.signal,
    );
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    await expect(run).resolves.toMatchObject({ result: "done" });
    expect(admission.activeCount()).toBe(0);
    scheduler.dispose();
  });
  it("affinity scope separates interactive selection from local delegation kind", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({
      id: "direct",
      kind: "llamarack",
      connected: true,
      healthy: true,
      capacity: 2,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      models: [
        {
          id: "direct-model",
          selectionId: "Direct",
          instanceId: "direct-inst",
          parallelSlots: 2,
        },
      ],
    });
    r.upsert({
      id: "swarm",
      kind: "local-swarm",
      connected: true,
      healthy: true,
      capacity: 2,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      models: [
        {
          id: "swarm-model",
          instanceId: "swarm-inst",
          capabilities: ["summarization"],
          parallelSlots: 2,
        },
      ],
    });
    const affinity = new ConversationAffinityStore();
    const scheduler = new FleetScheduler(r, new ReservationManager(), affinity);
    const direct = await scheduler.acquire(
      {
        priority: "interactive",
        idempotent: true,
        endpointId: "direct",
        selectionId: "Direct",
        sessionId: "same-session",
      },
      "direct",
    );
    const delegated = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        kind: "local-swarm",
        capability: "summarization",
        sessionId: "same-session",
      },
      "delegated",
    );
    expect(direct.route.endpoint.id).toBe("direct");
    expect(delegated.route.endpoint.id).toBe("swarm");
    expect(
      affinity
        .snapshot()
        .filter((record) => record.sessionId === "same-session"),
    ).toHaveLength(2);
    direct.release();
    delegated.release();
    scheduler.dispose();
  });
  it("admits an idle model sharing a GPU with a busy model", async () => {
    const endpoint = (busyActive: number) => ({
      id: "shared-gpu",
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 2,
      active: busyActive,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [
        {
          id: "gpu0",
          capacity: 2,
          parallelSlots: 2,
          active: busyActive,
          vramFreeMiB: 8000,
        },
      ],
      models: [
        {
          id: "busy",
          instanceId: "inst-busy",
          contextTokens: 32768,
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active: busyActive,
        },
        {
          id: "idle",
          instanceId: "inst-idle",
          contextTokens: 32768,
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active: 0,
        },
      ],
    });
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint(1));
    expect(
      r.route({
        priority: "background",
        idempotent: true,
        modelId: "busy",
        minContextTokens: 32768,
      })?.model.id,
    ).toBeUndefined();
    expect(
      r.route({
        priority: "background",
        idempotent: true,
        modelId: "idle",
        minContextTokens: 32768,
      })?.model.id,
    ).toBe("idle");
    const fresh = new MultiMachineInferenceRegistry();
    fresh.upsert(endpoint(0));
    const scheduler = new FleetScheduler(
      fresh,
      new ReservationManager(),
      new ConversationAffinityStore(),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const runs = ["busy", "idle"].map((modelId) =>
      scheduler.schedule(
        {
          priority: "background",
          idempotent: true,
          modelId,
          minContextTokens: 32768,
        },
        "holder-" + modelId,
        async (route) => {
          started++;
          await gate;
          return route.model.id;
        },
      ),
    );
    await vi.waitFor(() => expect(started).toBe(2));
    expect(scheduler.snapshot().queued).toHaveLength(0);
    release();
    await expect(Promise.all(runs)).resolves.toEqual([
      expect.objectContaining({ result: "busy" }),
      expect.objectContaining({ result: "idle" }),
    ]);
    scheduler.dispose();
  });
  it("reconciles stale observed active counts down per endpoint device and model scope", () => {
    const endpoint = (busyActive: number) => ({
      id: "scoped",
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 2,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [
        { id: "gpu0", capacity: 1, parallelSlots: 1, active: busyActive },
        { id: "gpu1", capacity: 1, parallelSlots: 1, active: 0 },
      ],
      models: [
        {
          id: "a",
          instanceId: "inst-a",
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active: busyActive,
        },
        {
          id: "b",
          instanceId: "inst-b",
          deviceIds: ["gpu1"],
          parallelSlots: 1,
          active: 0,
        },
      ],
    });
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint(1));
    expect(r.snapshot().endpoints[0]).toMatchObject({ active: 1, capacity: 2 });
    expect(r.snapshot().endpoints[0].devices.map((d) => d.active)).toEqual([
      1, 0,
    ]);
    expect(r.snapshot().endpoints[0].models.map((m) => m.active)).toEqual([
      1, 0,
    ]);
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "a" }),
    ).toBeUndefined();
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "b" })
        ?.device?.id,
    ).toBe("gpu1");
    r.upsert(endpoint(0));
    expect(r.snapshot().endpoints[0]).toMatchObject({ active: 0, capacity: 2 });
    expect(r.snapshot().endpoints[0].devices.map((d) => d.active)).toEqual([
      0, 0,
    ]);
    expect(r.snapshot().endpoints[0].models.map((m) => m.active)).toEqual([
      0, 0,
    ]);
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "a" })
        ?.device?.id,
    ).toBe("gpu0");

    const modelOnly = new MultiMachineInferenceRegistry();
    const shared = (busyActive: number) => ({
      id: "model-only",
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 2,
      active: 0,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 1, parallelSlots: 1, active: 0 }],
      models: [
        {
          id: "busy",
          instanceId: "inst-busy",
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active: busyActive,
        },
        {
          id: "idle",
          instanceId: "inst-idle",
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active: 0,
        },
      ],
    });
    modelOnly.upsert(shared(1));
    expect(modelOnly.snapshot().endpoints[0]).toMatchObject({
      active: 1,
      capacity: 2,
    });
    expect(modelOnly.snapshot().endpoints[0].devices[0].active).toBe(1);
    expect(
      modelOnly.route({
        priority: "background",
        idempotent: true,
        modelId: "idle",
      }),
    ).toBeUndefined();
    modelOnly.upsert(shared(0));
    expect(modelOnly.snapshot().endpoints[0].active).toBe(0);
    expect(
      modelOnly.route({
        priority: "background",
        idempotent: true,
        modelId: "idle",
      })?.model.id,
    ).toBe("idle");
  });
  it("preserves local in-flight across rediscovery disconnect and reconnect then reconciles end", () => {
    const endpoint = (active: number) => ({
      id: "local",
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 4,
      active,
      latencyMs: 1,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 4, parallelSlots: 4, active }],
      models: [
        {
          id: "m",
          instanceId: "inst",
          deviceIds: ["gpu0"],
          parallelSlots: 4,
          active,
        },
      ],
    });
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint(2));
    r.recordStart("local", "gpu0", "m", "inst");
    expect(r.snapshot().endpoints[0].active).toBe(2);
    r.recordEnd("local", 1, true, "gpu0", "m", "inst");
    expect(r.snapshot().endpoints[0].active).toBe(2);
    r.upsert(endpoint(1));
    expect(r.snapshot().endpoints[0]).toMatchObject({ active: 1, capacity: 4 });
    expect(r.snapshot().endpoints[0].devices[0].active).toBe(1);
    expect(r.snapshot().endpoints[0].models[0].active).toBe(1);
    r.upsert(endpoint(0));
    expect(r.snapshot().endpoints[0].active).toBe(0);

    const single = (active: number) => ({
      ...endpoint(active),
      capacity: 1,
      devices: [{ id: "gpu0", capacity: 1, parallelSlots: 1, active }],
      models: [
        {
          id: "m",
          instanceId: "inst",
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active,
        },
      ],
    });
    r.upsert(single(0));
    r.recordStart("local", "gpu0", "m", "inst");
    r.upsert(single(0));
    expect(r.snapshot().endpoints[0]).toMatchObject({ active: 1, capacity: 1 });
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "m" }),
    ).toBeUndefined();
    r.disconnect("local");
    expect(r.snapshot().endpoints[0]).toMatchObject({
      connected: false,
      active: 0,
      models: [],
    });
    expect(r.snapshot().endpoints[0].devices[0].active).toBe(0);
    r.upsert(single(0));
    expect(r.snapshot().endpoints[0].active).toBe(1);
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "m" }),
    ).toBeUndefined();
    r.recordEnd("local", 1, true, "gpu0", "m", "inst");
    r.upsert(single(0));
    expect(r.snapshot().endpoints[0].active).toBe(0);
    expect(
      r.route({ priority: "background", idempotent: true, modelId: "m" })
        ?.endpoint.id,
    ).toBe("local");

    const early = new MultiMachineInferenceRegistry();
    early.recordStart("local", "gpu0", "m", "inst");
    early.upsert(single(0));
    expect(early.snapshot().endpoints[0].active).toBe(1);
    early.disconnect("local");
    early.recordEnd("local", 1, true, "gpu0", "m", "inst");
    early.upsert(single(0));
    expect(early.snapshot().endpoints[0].active).toBe(0);
    expect(
      early.route({ priority: "background", idempotent: true, modelId: "m" })
        ?.endpoint.id,
    ).toBe("local");
  });
  it("concurrent affinity routing waits for local capacity and grants after observed capacity frees", async () => {
    const r = new MultiMachineInferenceRegistry();
    const endpoint = (id: string, active: number, latencyMs: number) => ({
      id,
      kind: "llamarack" as const,
      connected: true,
      healthy: true,
      capacity: 1,
      active,
      latencyMs,
      observedAt: Date.now(),
      devices: [{ id: "gpu0", capacity: 1, parallelSlots: 1, active }],
      models: [
        {
          id: "m",
          instanceId: "inst",
          deviceIds: ["gpu0"],
          parallelSlots: 1,
          active,
        },
      ],
    });
    r.upsert(endpoint("near", 0, 1));
    r.upsert(endpoint("far", 0, 100));
    const affinity = new ConversationAffinityStore();
    const admission = new ReservationManager();
    const scheduler = new FleetScheduler(r, admission, affinity);
    const first = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        modelId: "m",
        sessionId: "s-reconcile",
      },
      "first",
    );
    expect(first.route.endpoint.id).toBe("near");
    let secondGranted = false;
    const secondPromise = scheduler
      .acquire(
        {
          priority: "background",
          idempotent: true,
          modelId: "m",
          sessionId: "s-reconcile",
        },
        "second",
      )
      .then((grant) => {
        secondGranted = true;
        return grant;
      });
    await vi.waitFor(() =>
      expect(scheduler.snapshot().queued.map((q) => q.holderId)).toEqual([
        "second",
      ]),
    );
    r.upsert(endpoint("near", 0, 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondGranted).toBe(false);
    expect(r.snapshot().endpoints.find((e) => e.id === "near")).toMatchObject({
      active: 1,
      capacity: 1,
    });
    first.release();
    const second = await secondPromise;
    expect(second.route.endpoint.id).toBe("near");
    second.release();
    await vi.waitFor(() => expect(admission.activeCount()).toBe(0));
    expect(r.snapshot().endpoints.find((e) => e.id === "near")?.active).toBe(0);

    r.upsert(endpoint("near", 1, 1));
    let thirdGranted = false;
    const thirdPromise = scheduler
      .acquire(
        {
          priority: "background",
          idempotent: true,
          modelId: "m",
          sessionId: "s-reconcile",
        },
        "third",
      )
      .then((grant) => {
        thirdGranted = true;
        return grant;
      });
    await vi.waitFor(() =>
      expect(scheduler.snapshot().queued.map((q) => q.holderId)).toEqual([
        "third",
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(thirdGranted).toBe(false);
    r.upsert(endpoint("near", 0, 1));
    const third = await thirdPromise;
    expect(third.route.endpoint.id).toBe("near");
    expect(affinity.get("s-reconcile")).toMatchObject({
      endpointId: "near",
      state: "pinned",
    });
    third.release();
    await vi.waitFor(() => expect(admission.activeCount()).toBe(0));

    r.disconnect("near");
    expect(affinity.get("s-reconcile")?.state).toBe("disconnected");
    const moved = await scheduler.acquire(
      {
        priority: "background",
        idempotent: true,
        modelId: "m",
        sessionId: "s-reconcile",
      },
      "moved",
    );
    expect(moved.route.endpoint.id).toBe("far");
    moved.release();
    r.upsert(endpoint("near", 0, 1));
    expect(r.snapshot().endpoints.find((e) => e.id === "near")).toMatchObject({
      connected: true,
      active: 0,
      capacity: 1,
    });
    scheduler.dispose();
  });
});

describe("Instance UUID stable identity #99 rename", () => {
  const uuid = "11111111-2222-3333-4444-555555555555";
  const endpoint = (slug: string, active = 0) => ({
    id: "endpoint-a",
    kind: "llamarack" as const,
    connected: true,
    healthy: true,
    capacity: 2,
    active,
    latencyMs: 1,
    observedAt: now,
    devices: [{ id: "gpu0", capacity: 2, parallelSlots: 2, active }],
    models: [{ id: slug, instanceId: uuid, selectionId: "sel-" + slug, deviceIds: ["gpu0"], parallelSlots: 2, active, contextTokens: 32768, capabilities: ["summarization"] }],
  });
  it("slug rename keeps affinity, activity, route key and history on endpoint plus UUID", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint("old-slug") as never);
    const route = r.route({ priority: "interactive", idempotent: true, modelId: "old-slug" }, now);
    expect(route?.model.id).toBe("old-slug");
    expect(route?.provenance.stableId).toBe(
      "model:v2:endpoint-a:" + uuid,
    );
    const affinity = new ConversationAffinityStore();
    affinity.pin("session-1", route!, { now });
    r.recordStart("endpoint-a", "gpu0", "old-slug", uuid, now);
    expect(r.snapshot(now).endpoints[0].models[0].active).toBe(1);
    const keyBefore = routeKeyParts("endpoint-a", "gpu0", uuid, "old-slug");
    r.upsert(endpoint("new-slug") as never);
    expect(routeKeyParts("endpoint-a", "gpu0", uuid, "new-slug")).toBe(keyBefore);
    expect(r.snapshot(now).endpoints[0].models[0]).toMatchObject({ id: "new-slug", active: 1 });
    const pin = affinity.validPin("session-1", r, now);
    expect(pin).toMatchObject({ instanceId: uuid, modelId: "new-slug", stableId: "model:v2:endpoint-a:" + uuid });
    expect(r.route({ priority: "interactive", idempotent: true, modelId: "old-slug" }, now)).toBeUndefined();
    const renamed = r.route({ priority: "interactive", idempotent: true, modelId: "new-slug" }, now);
    expect(renamed?.model.id).toBe("new-slug");
    expect(r.snapshot(now).lastRoutes.at(-1)).toMatchObject({ modelId: "new-slug", instanceId: uuid, stableId: "model:v2:endpoint-a:" + uuid });
    r.recordEnd("endpoint-a", 1, true, "gpu0", "new-slug", uuid, now);
    expect(r.snapshot(now).endpoints[0].models[0].active).toBe(0);
  });
  it("slug-only affinity record migrates to endpoint plus UUID when live", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint("live-slug") as never);
    const affinity = new ConversationAffinityStore();
    affinity.pin("session-slug", {
      provenance: { endpointId: "endpoint-a", modelId: "live-slug" },
    } as never, { now });
    expect(affinity.validPin("session-slug", r, now)).toMatchObject({
      instanceId: uuid,
      modelId: "live-slug",
      stableId: "model:v2:endpoint-a:" + uuid,
    });
    r.upsert(endpoint("renamed-slug") as never);
    expect(affinity.validPin("session-slug", r, now)).toMatchObject({
      instanceId: uuid,
      modelId: "renamed-slug",
    });
  });
  it("drain by Instance UUID still applies after slug rename", () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert(endpoint("old-slug") as never);
    const release = r.beginDrain({ endpointId: "endpoint-a", instanceId: uuid, modelId: "old-slug" });
    r.upsert(endpoint("new-slug") as never);
    expect(r.route({ priority: "interactive", idempotent: true, modelId: "new-slug" }, now)).toBeUndefined();
    release();
    expect(r.route({ priority: "interactive", idempotent: true, modelId: "new-slug" }, now)?.model.id).toBe("new-slug");
  });
});
