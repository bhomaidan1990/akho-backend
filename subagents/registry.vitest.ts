import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { WorkerRunSnapshot } from "../internal/subagents/workerResult";
import { deriveAttemptId } from "../internal/subagents/workerResult";
import { describe, expect, test } from "vitest";

import { AsyncRunRef, AsyncRunRegistry, claimDispatch } from "./registry";
import { WorkerJournal } from "./journal";

function snapshot(status: string): WorkerRunSnapshot {
  return {
    runId: "run-1",
    createdAt: 1,
    workers: [
      {
        workerId: "w1",
        title: "t",
        status: status as never,
        modelTitle: "m",
        modelLocation: "Local",
        elapsedMs: 0,
        tokensUsed: 0,
        contextTokens: 0,
        toolsAllowed: [],
        toolsCalled: [],
        validationFailures: 0,
      },
    ],
  };
}

function fakeJournal(events: any[]) {
  return {
    append: (e: any) => { events.push(e); return e; },
    readAll: () => events,
    appendIfAbsent: (e: any, present: (events: any[]) => boolean) =>
      present(events) ? { appended: false, events } : (events.push(e), { appended: true, event: e, events }),
  };
}

describe("durable claim concurrency and crash", () => {
  test("two journal instances, one winner, crash after claim never redispatches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-race-"));
    const a = new WorkerJournal(dir);
    const b = new WorkerJournal(dir);
    const results = await Promise.all([
      Promise.resolve().then(() => claimDispatch(a, { idempotencyKey: "k", runRef: "run-a", workerIds: ["w1"] })),
      Promise.resolve().then(() => claimDispatch(b, { idempotencyKey: "k", runRef: "run-b", workerIds: ["w1"] })),
    ]);
    expect(results.filter((r) => r.appended)).toHaveLength(1);
    const restarted = new WorkerJournal(dir);
    const dup = claimDispatch(restarted, { idempotencyKey: "k", runRef: "run-c", workerIds: ["w1"] });
    expect(dup.appended).toBe(false);
    expect(dup.winner?.claim.payload.runRef).toMatch(/^run-[ab]$/);
    expect(restarted.readAll().filter((e) => e.type === "dispatch_claim")).toHaveLength(1);
  });
});

describe("AsyncRunRegistry (issue 442)", () => {
  test("durable idempotency claim survives restart gap-C", () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const first = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: "s:t", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(events[0].type).toBe("dispatch_claim");
    const restarted = new AsyncRunRegistry({ journal: journal as never });
    const dup = restarted.launch({ idempotencyKey: "s:t", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe(first.runRef);
    expect(starts).toBe(1);
  });

  test("write claim restart duplicate, research key distinct gap-C", async () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const first = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: "delegate_write:s:t", workerIds: ["w1"], start, cancelWorker: () => true });
    const restarted = new AsyncRunRegistry({ journal: journal as never });
    const dup = restarted.launch({ idempotencyKey: "delegate_write:s:t", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe(first.runRef);
    const snap = await restarted.promiseFor(dup.runRef);
    expect(snap?.workers[0].status).toBe("unknown");
    const research = restarted.launch({ idempotencyKey: "s:t", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(research.duplicate).toBe(false);
    expect(starts).toBe(2);
  });

  test("sync startup failure resolves claim so retry succeeds gap-C", () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => {
      starts++;
      if (starts === 1) throw new Error("startup boom");
      return new Promise<WorkerRunSnapshot>(() => undefined);
    };
    const first = new AsyncRunRegistry({ journal: journal as never });
    expect(() => first.launch({ idempotencyKey: "s:fail", workerIds: ["w1"], start, cancelWorker: () => true })).toThrow("startup boom");
    expect(events.map((e) => e.type)).toEqual(["dispatch_claim", "dispatch_claim_resolved"]);
    expect(events[1].payload.state).toBe("startup_failed");
    expect(events[1].payload.runRef).toBe(events[0].payload.runRef);
    const restarted = new AsyncRunRegistry({ journal: journal as never });
    const retry = restarted.launch({ idempotencyKey: "s:fail", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(retry.duplicate).toBe(false);
    expect(retry.runRef).not.toBe(events[0].payload.runRef);
    expect(starts).toBe(2);
  });

  test("sync cancellation resolves claim so retry succeeds gap-C", () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => {
      starts++;
      if (starts === 1) {
        const error = new Error("cancelled before dispatch");
        error.name = "AbortError";
        throw error;
      }
      return new Promise<WorkerRunSnapshot>(() => undefined);
    };
    const registry = new AsyncRunRegistry({ journal: journal as never });
    expect(() => registry.launch({ idempotencyKey: "s:cancel", workerIds: ["w1"], start, cancelWorker: () => true })).toThrow("cancelled");
    expect(events[1].payload.state).toBe("cancelled");
    const retry = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: "s:cancel", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(retry.duplicate).toBe(false);
    expect(starts).toBe(2);
  });

  test("recovery after real runId assigned preserves runRef and runId gap-C", async () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const first = new AsyncRunRegistry({ journal: journal as never });
    const ref = first.launch({ idempotencyKey: "s:real", workerIds: ["w1"], start, cancelWorker: () => true });
    first.update(ref.runRef, snapshot("running"));
    const resolved = events.find((e) => e.type === "dispatch_claim_resolved");
    expect(resolved?.payload.state).toBe("started");
    expect(resolved?.payload.runRef).toBe(ref.runRef);
    expect(resolved?.payload.actualRunId).toBe("run-1");
    const restarted = new AsyncRunRegistry({ journal: journal as never });
    const dup = restarted.launch({ idempotencyKey: "s:real", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe(ref.runRef);
    expect(dup.runId).toBe("run-1");
    expect(dup.runId).not.toBe(dup.runRef);
    const snap = await restarted.promiseFor(dup.runRef);
    expect(snap?.runId).toBe("run-1");
    expect(snap?.workers[0].status).toBe("unknown");
    expect(snap?.workers[0].attemptId).toBe(deriveAttemptId("run-1", "w1", 1));
    expect(starts).toBe(1);
  });

  test("latest claim state wins over first claim gap-C", () => {
    const claim = (runRef: string) => ({ runId: runRef, attempt: 1, ts: 1, type: "dispatch_claim", payload: { idempotencyKey: "s:latest", runRef, workerIds: ["w1"] } });
    const resolved = (runRef: string, state: string) => ({ runId: runRef, attempt: 1, ts: 2, type: "dispatch_claim_resolved", payload: { idempotencyKey: "s:latest", runRef, state } });
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const blockedEvents: any[] = [claim("ref-1"), resolved("ref-1", "cancelled"), claim("ref-2")];
    const blockedJournal = fakeJournal(blockedEvents);
    const dup = new AsyncRunRegistry({ journal: blockedJournal as never }).launch({ idempotencyKey: "s:latest", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe("ref-2");
    expect(dup.runId).toBeUndefined();
    expect(starts).toBe(0);
    const freeEvents: any[] = [claim("ref-1"), resolved("ref-1", "startup_failed"), claim("ref-2"), resolved("ref-2", "cancelled")];
    const freeJournal = fakeJournal(freeEvents);
    const fresh = new AsyncRunRegistry({ journal: freeJournal as never }).launch({ idempotencyKey: "s:latest", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(fresh.duplicate).toBe(false);
    expect(starts).toBe(1);
  });

  test("unresolved claim stays fail closed unknown with no duplicate start gap-C", async () => {
    const events: any[] = [{ runId: "ref-only", attempt: 1, ts: 1, type: "dispatch_claim", payload: { idempotencyKey: "s:unknown", runRef: "ref-only", workerIds: ["w1"] } }];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const registry = new AsyncRunRegistry({ journal: journal as never });
    const dup = registry.launch({ idempotencyKey: "s:unknown", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe("ref-only");
    expect(dup.runId).toBeUndefined();
    const snap = await registry.promiseFor(dup.runRef);
    expect(snap?.workers[0].status).toBe("unknown");
    expect(starts).toBe(0);
  });

  test("journal without atomic claim fails closed gap-C", () => {
    const events: any[] = [];
    const journal = { append: (e: any) => { events.push(e); return e; }, readAll: () => events };
    let starts = 0;
    expect(() => new AsyncRunRegistry({ journal: journal as never }).launch({
      idempotencyKey: "s:noatomic", workerIds: ["w1"],
      start: () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); },
      cancelWorker: () => true,
    })).toThrow(/appendIfAbsent/);
    expect(starts).toBe(0);
    expect(events).toHaveLength(0);
  });

  test("required durable claim without key or journal fails closed gap-C", () => {
    const events: any[] = [];
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    expect(() => new AsyncRunRegistry({ journal: fakeJournal(events) as never }).launch({
      requireDurableClaim: true, workerIds: ["w1"], start, cancelWorker: () => true,
    })).toThrow(/durable idempotency key/);
    expect(() => new AsyncRunRegistry().launch({
      requireDurableClaim: true, idempotencyKey: "s:t", workerIds: ["w1"], start, cancelWorker: () => true,
    })).toThrow(/without a journal/);
    expect(starts).toBe(0);
    expect(events).toHaveLength(0);
  });

  test("cross-process race claims idempotency key exactly once gap-C", async () => {
    const { execFile, execFileSync } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "registry-xp-"));
    const here = path.dirname(new URL(import.meta.url).pathname);
    const esbuild = path.join(process.cwd(), "node_modules", ".bin", "esbuild");
    const bundle = path.join(dir, "registry.cjs");
    execFileSync(esbuild, [path.join(here, "registry.ts"), "--bundle", "--platform=node", "--format=cjs", `--outfile=${bundle}`]);
    const child = path.join(dir, "child.cjs");
    fs.writeFileSync(child, `
      const fs = require("node:fs");
      const path = require("node:path");
      const { AsyncRunRegistry } = require(process.argv[2]);
      const { WorkerJournal } = require(process.argv[3]);
      const dir = process.argv[4];
      fs.writeFileSync(path.join(dir, "ready-" + process.pid), "");
      while (!fs.existsSync(path.join(dir, "go"))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
      const registry = new AsyncRunRegistry({ journal: new WorkerJournal(path.join(dir, "journal")) });
      const ref = registry.launch({
        idempotencyKey: "race:key",
        workerIds: ["w1"],
        start: () => {
          fs.writeFileSync(path.join(dir, "started-" + process.pid), "");
          return new Promise(() => undefined);
        },
        cancelWorker: () => true,
      });
      process.stdout.write(JSON.stringify(ref));
      process.exit(0);
    `);
    const journalBundle = path.join(dir, "journal.cjs");
    execFileSync(esbuild, [path.join(here, "journal.ts"), "--bundle", "--platform=node", "--format=cjs", `--outfile=${journalBundle}`]);
    const runs = Array.from({ length: 8 }, () => new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [child, bundle, journalBundle, dir], (error, stdout) => error ? reject(error) : resolve(stdout));
    }));
    while (fs.readdirSync(dir).filter((name) => name.startsWith("ready-")).length < 8) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    fs.writeFileSync(path.join(dir, "go"), "");
    const refs = (await Promise.all(runs)).map((out) => JSON.parse(out));
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("started-"))).toHaveLength(1);
    expect(refs.filter((ref) => !ref.duplicate)).toHaveLength(1);
    expect(new Set(refs.map((ref) => ref.runRef)).size).toBe(1);
    const events = fs.readFileSync(path.join(dir, "journal", "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === "dispatch_claim")).toHaveLength(1);
  }, 60_000);

  test("launch returns refs immediately without waiting for workers", async () => {
    const registry = new AsyncRunRegistry();
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () =>
        new Promise<WorkerRunSnapshot>((resolve) => {
          resolveRun = resolve;
        }),
      cancelWorker: () => true,
    });
    expect(ref.runRef).toBeTruthy();
    expect(ref.workerIds).toEqual(["w1"]);
    expect(registry.inspect(ref.runRef)?.settled).toBe(false);
    resolveRun(snapshot("completed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.settled).toBe(true);
    expect(registry.inspect("run-1")?.snapshot?.workers[0].attempt).toBe(1);
  });

  test("duplicate launch with same key does not start twice", () => {
    const registry = new AsyncRunRegistry();
    let starts = 0;
    const start = () => {
      starts++;
      return new Promise<WorkerRunSnapshot>(() => undefined);
    };
    const first = registry.launch({
      idempotencyKey: "s1:t1",
      workerIds: ["w1"],
      start,
      cancelWorker: () => true,
    });
    const second = registry.launch({
      idempotencyKey: "s1:t1",
      workerIds: ["w1"],
      start,
      cancelWorker: () => true,
    });
    expect(starts).toBe(1);
    expect(second.duplicate).toBe(true);
    expect(second.runRef).toBe(first.runRef);
  });

  test("two independent runs coexist and cancel touches only its worker", () => {
    const registry = new AsyncRunRegistry();
    const cancelled: string[] = [];
    const make = (name: string) =>
      registry.launch({
        workerIds: ["w1", "w2"],
        start: () => new Promise<WorkerRunSnapshot>(() => undefined),
        cancelWorker: (workerId) => {
          cancelled.push(`${name}:${workerId}`);
          return true;
        },
      });
    const a = make("a");
    const b = make("b");
    expect(registry.size).toBe(2);
    expect(registry.cancel(a.runRef, "w2")).toBe(true);
    expect(cancelled).toEqual(["a:w2"]);
    expect(registry.inspect(b.runRef)?.settled).toBe(false);
  });

  test("retry creates a distinct attempt and preserves the previous one", async () => {
    const registry = new AsyncRunRegistry();
    let attempt = 1;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () => Promise.resolve(snapshot("failed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const first = launchAttempt();
    await Promise.resolve();
    const second = registry.retry(first.runRef);
    expect(second?.attempt).toBe(2);
    expect(second?.runRef).not.toBe(first.runRef);
    expect(registry.inspect(first.runRef)?.ref.attempt).toBe(1);
  });

  test("terminal worker snapshot is immutable against late updates", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    registry.update(ref.runRef, snapshot("completed"));
    registry.update(ref.runRef, snapshot("running"));
    expect(registry.inspect(ref.runRef)?.snapshot?.workers[0].status).toBe(
      "completed",
    );
  });
});

describe("AsyncRunRegistry review fixes", () => {
  test("concurrent duplicate launch starts exactly one orchestrator, same ref", async () => {
    const registry = new AsyncRunRegistry();
    let starts = 0;
    const launch = () =>
      registry.launch({
        idempotencyKey: "s:t",
        workerIds: ["w1"],
        start: () => {
          starts++;
          return new Promise<WorkerRunSnapshot>(() => undefined);
        },
        cancelWorker: () => true,
      });
    const refs = await Promise.all([
      Promise.resolve().then(launch),
      Promise.resolve().then(launch),
      Promise.resolve().then(launch),
    ]);
    expect(starts).toBe(1);
    expect(new Set(refs.map((r) => r.runRef)).size).toBe(1);
    expect(refs.filter((r) => r.duplicate)).toHaveLength(2);
  });

  test("reservation exists before start runs, duplicate inside start reuses it", () => {
    const registry = new AsyncRunRegistry();
    let innerDuplicate: boolean | undefined;
    const ref = registry.launch({
      idempotencyKey: "k",
      workerIds: ["w1"],
      start: (reserved) => {
        const again = registry.launch({
          idempotencyKey: "k",
          workerIds: ["w1"],
          start: () => Promise.resolve(snapshot("completed")),
          cancelWorker: () => true,
        });
        innerDuplicate = again.duplicate && again.runRef === reserved.runRef;
        return new Promise<WorkerRunSnapshot>(() => undefined);
      },
      cancelWorker: () => true,
    });
    expect(innerDuplicate).toBe(true);
    expect(registry.size).toBe(1);
    expect(ref.duplicate).toBe(false);
  });

  test("failed startup leaves no stale entry and key can launch again", () => {
    const registry = new AsyncRunRegistry();
    expect(() =>
      registry.launch({
        idempotencyKey: "k",
        workerIds: ["w1"],
        start: () => {
          throw new Error("boom");
        },
        cancelWorker: () => true,
      }),
    ).toThrow("boom");
    expect(registry.size).toBe(0);
    expect(registry.lookupByKey("k")).toBeUndefined();
    const ref = registry.launch({
      idempotencyKey: "k",
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("completed")),
      cancelWorker: () => true,
    });
    expect(ref.duplicate).toBe(false);
  });

  test("retry while running rejected, concurrent retries one attempt, completed not retryable", async () => {
    const registry = new AsyncRunRegistry();
    let attempt = 1;
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () =>
          attempt === 1
            ? new Promise<WorkerRunSnapshot>((resolve) => {
                resolveRun = resolve;
              })
            : Promise.resolve(snapshot("completed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const first = launchAttempt();
    expect(registry.retry(first.runRef)).toBeUndefined();
    expect(registry.retryEligibility(first.runRef).eligible).toBe(false);
    resolveRun(snapshot("failed"));
    await Promise.resolve();
    await Promise.resolve();
    const retries = [
      registry.retry(first.runRef),
      registry.retry(first.runRef),
    ];
    expect(retries[0]?.runRef).toBeTruthy();
    expect(retries[1]?.runRef).toBe(retries[0]?.runRef);
    expect(attempt).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    // Attempt 2 completed: explicitly not retryable.
    expect(registry.retry(retries[0]!.runRef)).toBeUndefined();
    expect(registry.retryEligibility(retries[0]!.runRef).reason).toMatch(
      /completed/,
    );
    // Previous attempt remains inspectable.
    expect(registry.inspect(first.runRef)?.snapshot?.workers[0].status).toBe(
      "failed",
    );
  });

  test("retention bounds terminal runs, never evicts active, preserves retry parent", async () => {
    const registry = new AsyncRunRegistry({ maxTerminalRuns: 3 });
    const active = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    let attempt = 1;
    const launchAttempt = (): ReturnType<AsyncRunRegistry["launch"]> =>
      registry.launch({
        workerIds: ["w1"],
        attempt,
        start: () => Promise.resolve(snapshot("failed")),
        cancelWorker: () => false,
        relaunch: () => {
          attempt++;
          return launchAttempt();
        },
      });
    const parent = launchAttempt();
    await Promise.resolve();
    await Promise.resolve();
    const child = registry.retry(parent.runRef)!;
    for (let i = 0; i < 10; i++) {
      registry.launch({
        workerIds: ["w1"],
        start: () => Promise.resolve(snapshot("completed")),
        cancelWorker: () => false,
      });
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(registry.inspect(active.runRef)).toBeTruthy();
    expect(registry.inspect(parent.runRef)).toBeTruthy();
    expect(registry.inspect(child.runRef)).toBeTruthy();
    // Bounded: active + at most cap terminal + preserved parent.
    expect(registry.size).toBeLessThanOrEqual(5);
  });

  test("restored runs are inspectable, settled, and reject cancel and retry", () => {
    const registry = new AsyncRunRegistry();
    registry.restoreReconciled([
      {
        runId: "run-restored",
        runRef: "ref-restored",
        attempt: 1,
        createdAt: 1,
        workers: [{ workerId: "w1", title: "t", status: "running" }],
        settled: false,
        classification: "unrecoverable",
        reason: "No valid checkpoint.",
        unresolvedOperations: [],
        planVersions: [],
        checkProvenanceRefs: [],
        checkRecords: [],
        repairHistory: [],
        replanCount: 0,
        pendingApproval: false,
        unresolvedDiffIds: [],
      },
    ]);
    const found = registry.inspect("ref-restored");
    expect(found?.settled).toBe(true);
    expect(found?.snapshot?.workers[0].status).toBe("unknown");
    expect(found?.snapshot?.workers[0].result?.status).toBe("blocked");
    expect(registry.cancel("ref-restored", "w1")).toBe(false);
    expect(registry.retry("ref-restored")).toBeUndefined();
    const reconciled = (status: string) => [
      {
        runId: "run-restored",
        runRef: "ref-restored",
        attempt: 1,
        createdAt: 1,
        workers: [{ workerId: "w1", title: "t", status }],
        settled: status === "completed",
        classification: "unrecoverable" as const,
        reason: "No valid checkpoint.",
        unresolvedOperations: [],
        planVersions: [],
        checkProvenanceRefs: [],
        checkRecords: [],
        repairHistory: [],
        replanCount: 0,
        pendingApproval: false,
        unresolvedDiffIds: [],
      },
    ];
    registry.restoreReconciled(reconciled("queued") as never);
    expect(registry.size).toBe(1);
    expect(registry.inspect("ref-restored")?.snapshot?.workers[0].status).toBe(
      "unknown",
    );
    registry.restoreReconciled(reconciled("completed") as never);
    expect(registry.size).toBe(1);
    expect(registry.inspect("ref-restored")?.snapshot?.workers[0].status).toBe(
      "completed",
    );
    registry.restoreReconciled(reconciled("running") as never);
    expect(registry.inspect("ref-restored")?.snapshot?.workers[0].status).toBe(
      "completed",
    );
    const currentBoot = new AsyncRunRegistry();
    currentBoot.restoreReconciled([
      {
        ...reconciled("running")[0],
        runId: "run-current",
        runRef: "ref-current",
        createdAt: Date.now() + 1000,
      },
    ] as never);
    expect(currentBoot.size).toBe(0);
    expect(currentBoot.inspect("ref-current")).toBeUndefined();
  });
});

describe("AsyncRunRegistry review round 2", () => {
  function mixedSnapshot(): WorkerRunSnapshot {
    const base = snapshot("completed");
    return {
      ...base,
      workers: [
        { ...base.workers[0], workerId: "w1", status: "completed" as never },
        { ...base.workers[0], workerId: "w2", status: "failed" as never },
        { ...base.workers[0], workerId: "w3", status: "interrupted" as never },
      ],
    };
  }

  test("retry relaunches only failed or interrupted workers, completed preserved", async () => {
    const registry = new AsyncRunRegistry();
    const relaunchedWith: string[][] = [];
    const first = registry.launch({
      workerIds: ["w1", "w2", "w3"],
      start: () => Promise.resolve(mixedSnapshot()),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        relaunchedWith.push(retryWorkerIds);
        return registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          parentRunRef: first.runRef,
          start: () =>
            Promise.resolve({
              ...mixedSnapshot(),
              workers: mixedSnapshot().workers.filter((w) =>
                retryWorkerIds.includes(w.workerId),
              ),
            }),
          cancelWorker: () => false,
        });
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.retryEligibility(first.runRef).retryWorkerIds).toEqual([
      "w2",
      "w3",
    ]);
    const second = registry.retry(first.runRef);
    expect(relaunchedWith).toEqual([["w2", "w3"]]);
    expect(second?.workerIds).toEqual(["w2", "w3"]);
    expect(second?.attempt).toBe(2);
    // Completed worker result preserved in the previous attempt.
    const previous = registry.inspect(first.runRef)?.snapshot;
    expect(previous?.workers.find((w) => w.workerId === "w1")?.status).toBe(
      "completed",
    );
    // Repeated retry returns the same attempt, launches nothing new.
    const again = registry.retry(first.runRef);
    expect(again?.runRef).toBe(second?.runRef);
    expect(again?.duplicate).toBe(true);
    expect(relaunchedWith).toHaveLength(1);
  });

  test("retry startup failure rolls back reservation and partial entries", async () => {
    const registry = new AsyncRunRegistry();
    let shouldFail = true;
    const first = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("failed")),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        // Partially register a new attempt, then fail startup.
        const ref = registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          parentRunRef: first.runRef,
          start: () => {
            if (shouldFail) {
              throw new Error("startup boom");
            }
            return Promise.resolve(snapshot("completed"));
          },
          cancelWorker: () => false,
        });
        return ref;
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const sizeBefore = registry.size;
    expect(() => registry.retry(first.runRef)).toThrow(/startup boom/);
    expect(registry.size).toBe(sizeBefore);
    expect(registry.inspect(first.runRef)?.snapshot?.workers[0].status).toBe(
      "failed",
    );
    // Reservation rolled back: a later retry can succeed.
    shouldFail = false;
    const second = registry.retry(first.runRef);
    expect(second?.attempt).toBe(2);
    expect(registry.size).toBe(sizeBefore + 1);
  });

  test("reentrant retry during relaunch cannot launch a second attempt", async () => {
    const registry = new AsyncRunRegistry();
    let inner: unknown = "not called";
    let relaunches = 0;
    const first = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("failed")),
      cancelWorker: () => false,
      relaunch: (retryWorkerIds) => {
        relaunches++;
        inner = registry.retry(first.runRef);
        return registry.launch({
          workerIds: retryWorkerIds,
          attempt: 2,
          start: () => Promise.resolve(snapshot("completed")),
          cancelWorker: () => false,
        });
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const second = registry.retry(first.runRef);
    expect(second).toBeTruthy();
    expect(inner).toBeUndefined();
    expect(relaunches).toBe(1);
  });
});

describe("AsyncRunRegistry issue 15 lifecycle gaps", () => {
  test("parent session identity is on the stable ref before completion", async () => {
    const registry = new AsyncRunRegistry();
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const ref = registry.launch({
      workerIds: ["w1"],
      parentSessionId: "session-1",
      start: () =>
        new Promise<WorkerRunSnapshot>((resolve) => {
          resolveRun = resolve;
        }),
      cancelWorker: () => true,
    });
    expect(ref.parentSessionId).toBe("session-1");
    expect(registry.inspect(ref.runRef)?.settled).toBe(false);
    expect(registry.inspect(ref.runRef)?.ref.parentSessionId).toBe("session-1");
    resolveRun({ ...snapshot("completed"), sessionId: "session-1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.snapshot?.sessionId).toBe("session-1");
  });

  test("settled run snapshot is immutable against late updates", async () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.resolve(snapshot("cancelled")),
      cancelWorker: () => false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.inspect(ref.runRef)?.settled).toBe(true);
    registry.update(ref.runRef, snapshot("completed"));
    expect(registry.inspect(ref.runRef)?.snapshot?.workers[0].status).toBe(
      "cancelled",
    );
  });

  test("late update after rejection cannot invent a snapshot", async () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => Promise.reject(new Error("boom")),
      cancelWorker: () => false,
    });
    await Promise.resolve();
    await Promise.resolve();
    registry.update(ref.runRef, snapshot("completed"));
    expect(registry.inspect(ref.runRef)?.snapshot).toBeUndefined();
    expect(registry.inspect(ref.runRef)?.error).toBe("boom");
  });

  test("update with a different run identity is ignored", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    registry.update(ref.runRef, snapshot("running"));
    registry.update(ref.runRef, {
      ...snapshot("completed"),
      runId: "run-2",
    });
    const found = registry.inspect(ref.runRef);
    expect(found?.ref.runId).toBe("run-1");
    expect(found?.snapshot?.workers[0].status).toBe("running");
    expect(registry.inspect("run-2")).toBeUndefined();
  });

  test("update cannot add unknown workers or drop known ones", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1", "w2"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    const first = snapshot("running");
    first.workers.push({ ...first.workers[0], workerId: "w2" });
    registry.update(ref.runRef, first);
    const second = snapshot("completed");
    second.workers.push({ ...second.workers[0], workerId: "w9" });
    registry.update(ref.runRef, second);
    const workers = registry.inspect(ref.runRef)?.snapshot?.workers ?? [];
    expect(workers.map((w) => w.workerId)).toEqual(["w1", "w2"]);
    expect(workers[0].status).toBe("completed");
    expect(workers[1].status).toBe("running");
  });

  test("returned refs are copies, caller mutation cannot corrupt identity", () => {
    const registry = new AsyncRunRegistry();
    const ref = registry.launch({
      workerIds: ["w1"],
      start: () => new Promise<WorkerRunSnapshot>(() => undefined),
      cancelWorker: () => true,
    });
    ref.workerIds.push("evil");
    const listed = registry.list();
    listed[0].workerIds.push("evil2");
    expect(registry.inspect(ref.runRef)?.ref.workerIds).toEqual(["w1"]);
  });
});

describe("attempt identity (issue #45)", () => {
  test("duplicate launch same attemptId, retry distinct for same task", async () => {
    const registry = new AsyncRunRegistry();
    let starts = 0;
    const launchAttempt = (attempt: number, runId: string): AsyncRunRef => registry.launch({
      idempotencyKey: attempt === 1 ? "dup-key" : undefined,
      workerIds: ["w1"], attempt,
      start: async () => { starts++; return { ...snapshot("failed"), runId }; },
      cancelWorker: () => true,
      relaunch: () => launchAttempt(2, "run-2"),
    });
    const first = launchAttempt(1, "run-1");
    await registry.promiseFor(first.runRef);
    const duplicate = launchAttempt(1, "run-1");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.attemptIds.w1).toBeTruthy();
    expect(duplicate.attemptIds.w1).toBe(registry.inspect(first.runRef)?.ref.attemptIds.w1);
    expect(registry.inspect(first.runRef)?.snapshot?.workers[0].attemptId).toBe(duplicate.attemptIds.w1);
    const retry = registry.retry(first.runRef);
    await registry.promiseFor(retry!.runRef);
    const retryRef = registry.inspect(retry!.runRef)?.ref;
    expect(retryRef?.attempt).toBe(2);
    expect(retryRef?.attemptIds.w1).toBeTruthy();
    expect(retryRef?.attemptIds.w1).not.toBe(duplicate.attemptIds.w1);
    expect(starts).toBe(2);
  });
  test("stale attempt result cannot overwrite current attempt gap-B", async () => {
    const registry = new AsyncRunRegistry();
    let resolveRun: (s: WorkerRunSnapshot) => void = () => undefined;
    const ref = registry.launch({ workerIds: ["w1"], attempt: 2, start: () => new Promise<WorkerRunSnapshot>((resolve) => { resolveRun = resolve; }), cancelWorker: () => true });
    const current = snapshot("running"); current.workers[0].attempt = 2; current.workers[0].attemptId = deriveAttemptId("run-1", "w1", 2);
    registry.update(ref.runRef, current);
    const stale = snapshot("completed"); stale.workers[0].attempt = 1; stale.workers[0].attemptId = deriveAttemptId("run-1", "w1", 1);
    registry.update(ref.runRef, stale);
    const seen = registry.inspect(ref.runRef)?.snapshot?.workers[0];
    expect(seen?.status).toBe("running");
    expect(seen?.attemptId).toBe(deriveAttemptId("run-1", "w1", 2));
    resolveRun(current);
  });

  test("journal recovery unknown-operation and verifying restore unknown, not interrupted gap-B", () => {
    const registry = new AsyncRunRegistry();
    const run = (runId: string, classification: string, status: string) => ({ runId, attempt: 1, createdAt: 1, settled: false, classification, reason: "test reason", unresolvedOperations: [], planVersions: [], checkProvenanceRefs: [], checkRecords: [], repairHistory: [], replanCount: 0, pendingApproval: false, unresolvedDiffIds: [], workers: [{ workerId: "w1", title: "t", status }] }) as never;
    registry.restoreReconciled([run("run-unknown-op", "unknown-operation", "running"), run("run-verifying", "unrecoverable", "verifying"), run("run-resumable", "interrupted-resumable", "running")]);
    expect(registry.inspect("run-unknown-op")?.snapshot?.workers[0].status).toBe("unknown");
    expect(registry.inspect("run-verifying")?.snapshot?.workers[0].status).toBe("unknown");
    expect(registry.inspect("run-resumable")?.snapshot?.workers[0].status).toBe("interrupted");
    expect(registry.retryEligibility("run-unknown-op").eligible).toBe(false);
  });

  test("async startup failure before snapshot resolves claim gap-C", async () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    let starts = 0;
    const start = () => { starts++; return starts === 1 ? Promise.reject(new Error("async startup boom")) : new Promise<WorkerRunSnapshot>(() => undefined); };
    const registry = new AsyncRunRegistry({ journal: journal as never });
    const ref = registry.launch({ idempotencyKey: "s:async-fail", workerIds: ["w1"], start, cancelWorker: () => true });
    await expect(registry.promiseFor(ref.runRef)).rejects.toThrow("async startup boom");
    expect(events.map((e) => e.type)).toEqual(["dispatch_claim", "dispatch_claim_resolved"]);
    expect(events[1].payload.state).toBe("startup_failed");
    const retry = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: "s:async-fail", workerIds: ["w1"], start, cancelWorker: () => true });
    expect(retry.duplicate).toBe(false);
    expect(starts).toBe(2);
  });

  test("long idempotency key claim survives payload cap gap-C", () => {
    const events: any[] = [];
    const journal = fakeJournal(events);
    const key = `session:plan:${"x".repeat(5000)}`;
    let starts = 0;
    const start = () => { starts++; return new Promise<WorkerRunSnapshot>(() => undefined); };
    const first = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: key, workerIds: ["w1"], start, cancelWorker: () => true });
    expect(JSON.stringify(events[0].payload).length).toBeLessThan(2000);
    const dup = new AsyncRunRegistry({ journal: journal as never }).launch({ idempotencyKey: key, workerIds: ["w1"], start, cancelWorker: () => true });
    expect(dup.duplicate).toBe(true);
    expect(dup.runRef).toBe(first.runRef);
    expect(starts).toBe(1);
  });

});
