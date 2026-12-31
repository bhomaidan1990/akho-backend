import { describe, expect, it } from "vitest";
import { MultiMachineInferenceRegistry } from "./multiMachineInference";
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
});
