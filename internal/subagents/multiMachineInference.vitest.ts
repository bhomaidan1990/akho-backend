import { describe, expect, it, vi } from "vitest";
import { MultiMachineInferenceRegistry, snapshotProviderModels } from "./multiMachineInference";
const now = Date.now();
const ep = (id: string, active: number, latencyMs: number, ctx = 4096) => ({ id, kind: "llamarack" as const, connected: true, healthy: true, capacity: 1, active, latencyMs, observedAt: now, models: [{ id: "m", contextTokens: ctx, capabilities: ["summarization"] }] });
describe("MultiMachineInferenceRegistry", () => {
  it("routes interactive to lowest latency available endpoint", () => {
    const r = new MultiMachineInferenceRegistry(); r.upsert(ep("slow", 0, 900)); r.upsert(ep("fast", 0, 100)); r.upsert(ep("busy", 1, 1));
    expect(r.route({ priority: "interactive", idempotent: true, capability: "summarization" }, now)?.endpoint.id).toBe("fast");
  });
  it("disconnect removes models and reconnect rediscovers", () => {
    const r = new MultiMachineInferenceRegistry(); r.upsert(ep("a", 0, 1)); expect(r.models(now)).toHaveLength(1); r.disconnect("a"); expect(r.models(now)).toHaveLength(0); r.upsert(ep("a", 0, 1)); expect(r.models(now)).toHaveLength(1);
  });
  it("filters context and stale endpoints", () => {
    const r = new MultiMachineInferenceRegistry(); r.upsert(ep("small", 0, 1, 4096)); r.upsert({ ...ep("stale", 0, 1, 131072), observedAt: now - 120000 });
    expect(r.route({ priority: "background", idempotent: true, minContextTokens: 32768 }, now)).toBeUndefined();
  });
  it("fails over only idempotent unsubmitted work", async () => {
    const r = new MultiMachineInferenceRegistry(); r.upsert(ep("a", 0, 1)); r.upsert(ep("b", 0, 2));
    const out = await r.execute({ priority: "background", idempotent: true }, "h", async route => { if (route.endpoint.id === "a") throw new Error("down"); return "ok"; });
    expect(out.result).toBe("ok"); expect(out.attempts).toEqual(["a", "b"]);
    await expect(r.execute({ priority: "background", idempotent: true, uncertain: true }, "h", async () => "x")).rejects.toThrow(/Failover refused/);
    await expect(r.execute({ priority: "background", idempotent: false }, "h", async () => { throw new Error("no"); })).rejects.toThrow("no");
  });

  it("models multiple GPUs, placement, affinity and concurrent shared model slots", async () => {
    const r = new MultiMachineInferenceRegistry();
    r.upsert({
      id: "fleet", kind: "llamarack", connected: true, healthy: true, capacity: 6, active: 0,
      latencyMs: 10, observedAt: now,
      devices: [
        { id: "gpu0", index: 0, capacity: 4, parallelSlots: 4, active: 0, queueDepth: 0, vramFreeMiB: 16000, vramTotalMiB: 20000 },
        { id: "gpu1", index: 1, capacity: 2, parallelSlots: 2, active: 1, queueDepth: 3, vramFreeMiB: 4000, vramTotalMiB: 8000 },
      ],
      models: [
        { id: "shared", contextTokens: 32768, capabilities: ["summarization"], deviceIds: ["gpu0", "gpu1"], parallelSlots: 4, vramPerSlotMiB: 2000, contextPerSlot: 8192 },
        { id: "small", contextTokens: 8192, capabilities: ["classification"], deviceIds: ["gpu1"], parallelSlots: 2 },
      ],
    });
    expect(r.route({ priority: "background", idempotent: true, modelId: "shared", contextTokens: 8192 }, now)?.device?.id).toBe("gpu0");
    expect(r.route({ priority: "background", idempotent: true, modelId: "small" }, now)?.device?.id).toBe("gpu1");
    expect(r.route({ priority: "interactive", idempotent: true, modelId: "shared", affinityDeviceId: "gpu1" }, now)?.device?.id).toBe("gpu1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const runs = Array.from({ length: 4 }, (_, i) => r.execute(
      { priority: "background", idempotent: true, modelId: "shared", fairnessKey: `agent-${i}` },
      `holder-${i}`,
      async () => { started++; await gate; return i; },
    ));
    await vi.waitFor(() => expect(started).toBe(4));
    expect(r.snapshot(now).endpoints[0].devices).toHaveLength(2);
    release();
    await expect(Promise.all(runs)).resolves.toHaveLength(4);
  });
  it("snapshots provider discovery grouped by endpoint with devices and slots", () => {
    const r = new MultiMachineInferenceRegistry();
    snapshotProviderModels([
      { model: "a", title: "A", providerName: "llamarack", apiBase: "http://host:8000/v1", knownContextLength: 32768, routing: { parallelSlots: 4, deviceIds: ["gpu0"] }, inferenceDevices: [{ id: "gpu0", capacity: 4, active: 0, vramFreeMiB: 12000 }] },
      { model: "b", title: "B", providerName: "llamarack", apiBase: "http://host:8000/v1", knownContextLength: 8192, routing: { parallelSlots: 2, deviceIds: ["gpu1"] } },
    ], r, now, (m) => m.title ?? m.model);
    expect(r.snapshot(now).endpoints).toHaveLength(1);
    expect(r.route({ priority: "interactive", idempotent: true, selectionId: "A" }, now)?.device?.id).toBe("gpu0");
    snapshotProviderModels([], r, now);
    expect(r.models(now)).toHaveLength(0);
    expect(r.snapshot(now).endpoints[0].connected).toBe(false);
  });
});
