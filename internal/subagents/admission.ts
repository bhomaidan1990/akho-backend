import type { CapacitySnapshot } from "./capacityTelemetry";

/**
 * Dependency-aware admission and resource reservations
 * (issue #22, M4.S2).
 *
 * Pure module: atomic all-or-nothing reservations across named
 * resource pools (model/provider, host, MCP tool-server, per-run,
 * global). Acquisition is synchronous with no await between the
 * capacity check and the increment, so concurrent launches in one
 * process cannot oversubscribe a pool: the event loop serializes
 * each tryAcquire call. A failed acquisition changes nothing and
 * returns an explicit wait reason, the work stays queued.
 * Reservations release idempotently, so every terminal path
 * (completion, failure, cancellation, timeout, startup failure,
 * exception) can release in a finally block without double-free.
 * Capacities come from issue #21 snapshots: missing or untrusted
 * telemetry is already capacity one there, so local and unknown
 * capacity stay serial here without special cases.
 */

export interface PoolRequirement {
  poolKey: string;
  capacity: number;
}

export interface Reservation {
  id: string;
  holderId: string;
  pools: string[];
  generation: number;
  leaseMs?: number;
  leaseExpiresAt?: number;
  expired: boolean;
  priority?: "interactive" | "background";
  isCurrent: () => boolean;
  checkGeneration: (generation: number) => boolean;
  renew: () => boolean;
  release: () => boolean;
}

export type AcquireResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; blockedPool: string; waitReason: string };

export interface PoolState {
  poolKey: string;
  capacity: number;
  active: number;
  holders: string[];
}

const MAX_POOLS_PER_ACQUIRE = 16;
export const DEFAULT_WORKER_LEASE_MS = 120_000;

function saneCapacity(value: number): number {
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 64) : 1;
}

export function requirementFromSnapshot(
  snapshot: CapacitySnapshot,
): PoolRequirement {
  return {
    poolKey: snapshot.poolKey,
    // Defense in depth: only trusted telemetry may exceed one,
    // matching parseCapacitySnapshot on replay.
    capacity:
      snapshot.status === "trusted" ? saneCapacity(snapshot.capacity) : 1,
  };
}

export class ReservationManager {
  private readonly pools = new Map<
    string,
    { capacity: number; holders: Set<string> }
  >();
  private readonly reservations = new Map<
    string,
    { reservation: Reservation; expire: () => boolean }
  >();
  private readonly releaseListeners = new Set<() => void>();
  private sequence = 0;
  private readonly leaseMs?: number;
  private readonly now: () => number;
  private readonly onExpire?: (holderId: string) => void;

  constructor(options?: {
    leaseMs?: number;
    now?: () => number;
    onExpire?: (holderId: string) => void;
  }) {
    this.leaseMs =
      options?.leaseMs && options.leaseMs > 0 ? options.leaseMs : undefined;
    this.now = options?.now ?? Date.now;
    this.onExpire = options?.onExpire;
  }

  expireLeases(): string[] {
    const now = this.now();
    const due = [...this.reservations.values()].filter(
      ({ reservation }) =>
        !reservation.expired &&
        reservation.leaseExpiresAt !== undefined &&
        reservation.leaseExpiresAt <= now,
    );
    return due
      .filter((entry) => entry.expire())
      .map((entry) => entry.reservation.holderId);
  }

  /**
   * Atomically acquire every required pool or none of them.
   * Duplicate pool keys collapse to the smallest capacity, the
   * conservative reading of inconsistent limits.
   */
  tryAcquire(holderId: string, requirements: PoolRequirement[], options?: { leaseMs?: number; priority?: "interactive" | "background"; onExpire?: (reservation: Reservation) => void }): AcquireResult {
    this.expireLeases();
    const wanted = new Map<string, number>();
    for (const requirement of requirements.slice(0, MAX_POOLS_PER_ACQUIRE)) {
      const poolKey = requirement.poolKey.slice(0, 256);
      const capacity = saneCapacity(requirement.capacity);
      const existing = wanted.get(poolKey);
      wanted.set(
        poolKey,
        existing === undefined ? capacity : Math.min(existing, capacity),
      );
    }
    if (wanted.size === 0) {
      wanted.set("global:workers", 1);
    }
    for (const [poolKey, capacity] of wanted) {
      const pool = this.pools.get(poolKey);
      const active = pool?.holders.size ?? 0;
      // Conservative while holders are active: inconsistent limits
      // resolve to the smallest. Once the pool is empty its stored
      // capacity must not stick, or one conservative run would
      // serialize the pool for the process lifetime (issue #10).
      const effectiveCapacity =
        pool && active > 0 ? Math.min(pool.capacity, capacity) : capacity;
      if (active >= effectiveCapacity) {
        return {
          ok: false,
          blockedPool: poolKey,
          waitReason:
            `Waiting for capacity: pool ${poolKey} is at capacity ` +
            `${effectiveCapacity} (${active} active). ` +
            "Queued, not started.",
        };
      }
    }
    // No await between check and increment: this is the atomic step.
    const id = `reservation-${++this.sequence}`;
    for (const [poolKey, capacity] of wanted) {
      const pool = this.pools.get(poolKey) ?? {
        capacity,
        holders: new Set<string>(),
      };
      pool.capacity =
        pool.holders.size === 0 ? capacity : Math.min(pool.capacity, capacity);
      pool.holders.add(id);
      this.pools.set(poolKey, pool);
    }
    let released = false;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const leaseMs = options?.leaseMs === undefined ? this.leaseMs : options.leaseMs > 0 ? options.leaseMs : undefined;
    const releaseInternal = (): boolean => {
      if (released) return false;
      released = true;
      if (expiryTimer) clearTimeout(expiryTimer);
      this.reservations.delete(id);
      for (const poolKey of reservation.pools) {
        this.pools.get(poolKey)?.holders.delete(id);
      }
      for (const listener of [...this.releaseListeners]) {
        try {
          listener();
        } catch {
          // A broken waiter must not block release.
        }
      }
      return true;
    };
    const expire = (): boolean => {
      if (released || reservation.expired) return false;
      reservation.expired = true;
      try {
        options?.onExpire?.(reservation);
      } catch {
        // Fencing must not block capacity release.
      }
      try {
        this.onExpire?.(holderId);
      } catch {
        // Expiry notification must not block capacity release.
      }
      releaseInternal();
      return true;
    };
    const reservation: Reservation = {
      id,
      holderId,
      pools: [...wanted.keys()],
      generation: this.sequence,
      leaseMs,
      priority: options?.priority,
      leaseExpiresAt: leaseMs ? this.now() + leaseMs : undefined,
      expired: false,
      isCurrent: () =>
        !released &&
        !reservation.expired &&
        (reservation.leaseExpiresAt === undefined ||
          reservation.leaseExpiresAt > this.now()),
      // Commit and external-submit fence: the generation captured
      // at grant must still be the live, unexpired reservation.
      checkGeneration: (generation: number) =>
        generation === reservation.generation && reservation.isCurrent(),
      renew: () => {
        if (released || reservation.expired || !leaseMs) return false;
        if (
          reservation.leaseExpiresAt !== undefined &&
          reservation.leaseExpiresAt <= this.now()
        ) {
          expire();
          return false;
        }
        reservation.leaseExpiresAt = this.now() + leaseMs;
        return true;
      },
      release: () => (reservation.expired ? false : releaseInternal()),
    };
    this.reservations.set(id, { reservation, expire });
    if (leaseMs) {
      const armExpiry = () => {
        const remaining = (reservation.leaseExpiresAt ?? 0) - this.now();
        expiryTimer = setTimeout(() => {
          if (released || reservation.expired) return;
          if ((reservation.leaseExpiresAt ?? 0) <= this.now()) expire();
          else armExpiry();
        }, Math.max(1, Math.min(remaining, leaseMs)));
        expiryTimer.unref?.();
      };
      armExpiry();
    }
    return { ok: true, reservation };
  }

  /** Notify on any release, so queued work can retry admission. */
  onRelease(listener: () => void): () => void {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  activeCount(poolKey?: string): number {
    this.expireLeases();
    if (poolKey !== undefined) {
      return this.pools.get(poolKey)?.holders.size ?? 0;
    }
    return this.reservations.size;
  }

  snapshot(): PoolState[] {
    this.expireLeases();
    return [...this.pools.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([poolKey, pool]) => ({
        poolKey,
        capacity: pool.capacity,
        active: pool.holders.size,
        holders: [...pool.holders]
          .map((id) => this.reservations.get(id)?.reservation.holderId ?? id)
          .slice(0, 64),
      }));
  }
}

export const globalAdmissionManager = new ReservationManager({ leaseMs: DEFAULT_WORKER_LEASE_MS });
