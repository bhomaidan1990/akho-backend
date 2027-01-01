import { describe, expect, it } from "vitest";

import { globalAdmissionManager, ReservationManager, requirementFromSnapshot } from "./admission";
import { resolveCapacity } from "./capacityTelemetry";

describe("ReservationManager", () => {
  it("lease expiry frees capacity, renewal keeps holder gap-D", () => {
    let now = 1000;
    const expired: string[] = [];
    const manager = new ReservationManager({ leaseMs: 100, now: () => now, onExpire: (h) => expired.push(h) });
    const a = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }]);
    expect(a.ok).toBe(true);
    now = 1050;
    if (a.ok) expect(a.reservation.renew()).toBe(true);
    now = 1120;
    expect(manager.expireLeases()).toEqual([]);
    now = 1200;
    expect(manager.expireLeases()).toEqual(["a"]);
    expect(expired).toEqual(["a"]);
    expect(manager.activeCount("p")).toBe(0);
    const b = manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]);
    expect(b.ok).toBe(true);
  });

  it("expired renewal rejected and fences before replacement gap-D", () => {
    let now = 1000;
    const order: string[] = [];
    const manager = new ReservationManager({ leaseMs: 100, now: () => now });
    const a = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }], {
      onExpire: (r) => order.push(`fenced:${r.holderId}:${r.generation}`),
    });
    if (!a.ok) throw new Error("expected acquire");
    now = 1050;
    expect(a.reservation.renew()).toBe(true);
    expect(a.reservation.isCurrent()).toBe(true);
    now = 1150;
    expect(a.reservation.isCurrent()).toBe(false);
    expect(a.reservation.renew()).toBe(false);
    expect(a.reservation.expired).toBe(true);
    expect(order).toEqual([`fenced:a:${a.reservation.generation}`]);
    const b = manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]);
    if (!b.ok) throw new Error("expected replacement");
    order.push(`replacement:${b.reservation.generation}`);
    expect(b.reservation.generation).toBeGreaterThan(a.reservation.generation);
    expect(manager.activeCount("p")).toBe(1);
    expect(a.reservation.release()).toBe(false);
    expect(manager.activeCount("p")).toBe(1);
    b.reservation.release();
  });

  it("expireLeases fences holder before freeing capacity gap-D", () => {
    let now = 0;
    const manager = new ReservationManager({ leaseMs: 50, now: () => now });
    let activeDuringFence = -1;
    const a = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }], {
      onExpire: () => {
        activeDuringFence = manager.snapshot()[0]?.holders.length ?? 0;
      },
    });
    if (!a.ok) throw new Error("expected acquire");
    now = 50;
    expect(manager.expireLeases()).toEqual(["a"]);
    expect(activeDuringFence).toBe(1);
    expect(a.reservation.isCurrent()).toBe(false);
    expect(manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]).ok).toBe(true);
  });

  it("generation check fences stale holder at commit gap-D", () => {
    let now = 1000;
    const manager = new ReservationManager({ leaseMs: 100, now: () => now });
    const a = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }]);
    if (!a.ok) throw new Error("expected acquire");
    const generation = a.reservation.generation;
    expect(a.reservation.checkGeneration(generation)).toBe(true);
    expect(a.reservation.checkGeneration(generation + 1)).toBe(false);
    now = 1200;
    expect(a.reservation.checkGeneration(generation)).toBe(false);
    const b = manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]);
    if (!b.ok) throw new Error("expected replacement");
    expect(b.reservation.checkGeneration(b.reservation.generation)).toBe(true);
    expect(a.reservation.checkGeneration(generation)).toBe(false);
    b.reservation.release();
    expect(b.reservation.checkGeneration(b.reservation.generation)).toBe(false);
  });

  it("per-reservation lease on global manager, interactive no lease gap-D", () => {
    let now = 1000;
    const manager = new ReservationManager({ now: () => now });
    const bg = manager.tryAcquire("bg", [{ poolKey: "p", capacity: 2 }], { leaseMs: 100, priority: "background" });
    const interactive = manager.tryAcquire("interactive", [{ poolKey: "p", capacity: 2 }], { leaseMs: 0, priority: "interactive" });
    expect(bg.ok && interactive.ok).toBe(true);
    now = 1200;
    expect(manager.activeCount("p")).toBe(1);
    expect(manager.snapshot()[0].holders).toEqual(["interactive"]);
    const global = globalAdmissionManager.tryAcquire("gap-d-global", [{ poolKey: "gap-d-pool", capacity: 1 }], { priority: "background" });
    expect(global.ok).toBe(true);
    if (global.ok) {
      expect(global.reservation.leaseExpiresAt).toBeGreaterThan(Date.now());
      expect(global.reservation.renew()).toBe(true);
      global.reservation.release();
    }
  });

  it("acquires all pools atomically or none, with a wait reason", () => {
    const manager = new ReservationManager();
    const first = manager.tryAcquire("a", [
      { poolKey: "model-host:cloud:p", capacity: 1 },
      { poolKey: "mcp-tool-server:s", capacity: 1 },
    ]);
    expect(first.ok).toBe(true);
    const second = manager.tryAcquire("b", [
      { poolKey: "model-host:cloud:q", capacity: 4 },
      { poolKey: "mcp-tool-server:s", capacity: 1 },
    ]);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.blockedPool).toBe("mcp-tool-server:s");
      expect(second.waitReason).toContain("Waiting for capacity");
      expect(second.waitReason).toContain("Queued, not started");
    }
    // Nothing was partially acquired for b.
    expect(manager.activeCount("model-host:cloud:q")).toBe(0);
    expect(manager.activeCount()).toBe(1);
  });

  it("never exceeds capacity under concurrent launches", async () => {
    const manager = new ReservationManager();
    let maxActive = 0;
    const launches = Array.from({ length: 50 }, (_, index) =>
      (async () => {
        const result = manager.tryAcquire(`w${index}`, [
          { poolKey: "model-host:cloud:p", capacity: 3 },
          { poolKey: "global:workers", capacity: 5 },
        ]);
        if (!result.ok) {
          return false;
        }
        maxActive = Math.max(
          maxActive,
          manager.activeCount("model-host:cloud:p"),
        );
        await new Promise((resolve) => setTimeout(resolve, 1));
        result.reservation.release();
        return true;
      })(),
    );
    const admitted = (await Promise.all(launches)).filter(Boolean).length;
    expect(admitted).toBe(3);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(manager.activeCount()).toBe(0);
  });

  it("release is idempotent and notifies waiters once", () => {
    const manager = new ReservationManager();
    let notices = 0;
    manager.onRelease(() => notices++);
    const result = manager.tryAcquire("a", [{ poolKey: "p", capacity: 1 }]);
    if (!result.ok) throw new Error("expected acquire");
    expect(result.reservation.release()).toBe(true);
    expect(result.reservation.release()).toBe(false);
    expect(notices).toBe(1);
    expect(manager.activeCount("p")).toBe(0);
    const again = manager.tryAcquire("b", [{ poolKey: "p", capacity: 1 }]);
    expect(again.ok).toBe(true);
  });

  it("inconsistent or invalid capacities resolve conservatively", () => {
    const manager = new ReservationManager();
    const first = manager.tryAcquire("a", [
      { poolKey: "p", capacity: 4 },
      { poolKey: "p", capacity: 1 },
    ]);
    expect(first.ok).toBe(true);
    const second = manager.tryAcquire("b", [
      { poolKey: "p", capacity: Number.NaN },
    ]);
    expect(second.ok).toBe(false);
    expect(manager.snapshot()[0].capacity).toBe(1);
  });

  it("pool capacity recovers after release, not stuck at smallest seen (issue #10)", () => {
    const manager = new ReservationManager();
    const conservative = manager.tryAcquire("a", [
      { poolKey: "p", capacity: 1 },
    ]);
    if (!conservative.ok) throw new Error("expected acquire");
    expect(manager.tryAcquire("b", [{ poolKey: "p", capacity: 4 }]).ok).toBe(
      false,
    );
    conservative.reservation.release();
    const admitted = ["b", "c", "d"].map((holder) =>
      manager.tryAcquire(holder, [{ poolKey: "p", capacity: 4 }]),
    );
    expect(admitted.every((result) => result.ok)).toBe(true);
    expect(manager.activeCount("p")).toBe(3);
    expect(manager.snapshot()[0].capacity).toBe(4);
  });

  it("untrusted snapshots require capacity one, trusted keep theirs", () => {
    const unknown = resolveCapacity(undefined);
    expect(requirementFromSnapshot(unknown).capacity).toBe(1);
    const local = resolveCapacity({
      kind: "model-host",
      origin: "local",
      observedAt: new Date().toISOString(),
      hostConcurrency: 8,
    });
    expect(requirementFromSnapshot(local).capacity).toBe(1);
    const cloud = resolveCapacity({
      kind: "model-host",
      origin: "cloud",
      providerId: "p",
      observedAt: new Date().toISOString(),
      providerLimit: 3,
    });
    expect(requirementFromSnapshot(cloud).capacity).toBe(3);
  });
});
