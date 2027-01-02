import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";

import {
  clearBranchTagCache,
  resolveBranchTags,
} from "../context/retrieval/branchTags";
import { createCoalescedRunner } from "../util/coalesce";

import { sleepAbortable, waitWhilePaused } from "./cancelTimers";
import { CodebaseIndexer } from "./CodebaseIndexer";
import { IndexLock, SqliteDb } from "./refreshIndex";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("SqliteDb open race", () => {
  test("concurrent get() callers share one connection", async () => {
    const [a, b, c] = await Promise.all([
      SqliteDb.get(),
      SqliteDb.get(),
      SqliteDb.get(),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });
});

describe("IndexLock owner token", () => {
  afterEach(async () => {
    const row = await IndexLock.isLocked();
    if (row?.owner) {
      await IndexLock.unlock(row.owner);
    }
  });

  test("second tryLock fails; non-owner unlock/heartbeat are no-ops", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    expect(owner).toBeTruthy();

    expect(await IndexLock.tryLock("/ws-b")).toBeNull();
    expect(await IndexLock.unlock("not-the-owner")).toBe(false);
    expect(await IndexLock.updateTimestamp("not-the-owner")).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(owner);

    expect(await IndexLock.updateTimestamp(owner!)).toBe(true);
    expect(await IndexLock.unlock(owner!)).toBe(true);
    expect(await IndexLock.isLocked()).toBeUndefined();
  });

  test("steal only after stale margin, keyed on observed row", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    const fresh = await IndexLock.isLocked();
    expect(await IndexLock.stealIfStale(fresh!)).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(owner);

    // Age the heartbeat past the stale margin.
    const db = await SqliteDb.get();
    await db.run(
      "UPDATE indexing_lock SET timestamp = ? WHERE owner = ?",
      Date.now() - IndexLock.STALE_AFTER_MS - 1000,
      owner,
    );
    const stale = await IndexLock.isLocked();
    // A waiter holding an outdated observation (fresh timestamp) cannot
    // delete the row.
    expect(await IndexLock.stealIfStale(fresh!)).toBe(false);
    expect(await IndexLock.stealIfStale(stale!)).toBe(true);
    expect(await IndexLock.isLocked()).toBeUndefined();

    // The victim's late unlock cannot delete the thief's lock.
    const thief = await IndexLock.tryLock("/ws-b");
    expect(await IndexLock.unlock(owner!)).toBe(false);
    expect((await IndexLock.isLocked())?.owner).toBe(thief);
  });

  test("a lock left by an exited process is reclaimed without waiting", async () => {
    const owner = await IndexLock.tryLock("/ws-a");
    const live = await IndexLock.isLocked();
    expect(live?.pid).toBe(process.pid);
    expect(await IndexLock.stealIfStale(live!)).toBe(false);

    const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const db = await SqliteDb.get();
    await db.run(
      "UPDATE indexing_lock SET pid = ? WHERE owner = ?",
      exitedPid,
      owner,
    );
    const orphaned = await IndexLock.isLocked();
    expect(Date.now() - orphaned!.timestamp).toBeLessThan(
      IndexLock.STALE_AFTER_MS,
    );
    expect(await IndexLock.stealIfStale(orphaned!)).toBe(true);
    expect(await IndexLock.tryLock("/ws-b")).toBeTruthy();
  });
});

describe("cancel timers", () => {
  test("sleepAbortable resolves early on abort", async () => {
    const controller = new AbortController();
    const start = Date.now();
    const promise = sleepAbortable(10_000, controller.signal);
    controller.abort();
    expect(await promise).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test("waitWhilePaused returns on abort instead of hanging (pause+cancel)", async () => {
    const controller = new AbortController();
    const promise = waitWhilePaused(() => true, controller.signal, 10);
    setTimeout(() => controller.abort(), 30);
    expect(await promise).toBe(false);
  });
});

describe("branch tags", () => {
  afterEach(() => clearBranchTagCache());

  test("slow getBranch for multiple dirs never yields undefined", async () => {
    const tags = await resolveBranchTags(
      ["/ws-a", "/ws-b"],
      async () => {
        await delay(100);
        return "main";
      },
      10,
    );
    expect(tags).toEqual([
      { directory: "/ws-a", branch: "NONE" },
      { directory: "/ws-b", branch: "NONE" },
    ]);
  });

  test("timeout falls back to last-known branch per dir", async () => {
    await resolveBranchTags(["/ws-a", "/ws-b"], async (dir) =>
      dir === "/ws-a" ? "feat/a" : "feat/b",
    );
    const tags = await resolveBranchTags(
      ["/ws-a", "/ws-b"],
      async () => {
        await delay(100);
        return "other";
      },
      10,
    );
    expect(tags.map((t) => t.branch)).toEqual(["feat/a", "feat/b"]);
  });
});

describe("coalesced runner (one init promise per workspace)", () => {
  test("concurrent calls serialize and collapse to latest queued arg", async () => {
    let active = 0;
    let maxActive = 0;
    const seen: string[] = [];
    const run = createCoalescedRunner(async (arg: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      seen.push(arg);
      active--;
      return arg;
    });

    const results = await Promise.all([run("a"), run("b"), run("c")]);
    expect(maxActive).toBe(1);
    expect(seen).toEqual(["a", "c"]); // b collapsed into c, not dropped rerun
    expect(results).toEqual(["a", "c", "c"]);
  });
});

describe("pinned repository index identity and cancellation", () => {
  test("refreshCodebaseIndex preserves an exact commit-scoped branch tag", async () => {
    const seen: Array<{ dirs: string[]; tags?: Record<string, string> }> = [];
    class TaggedIndexer extends CodebaseIndexer {
      async *refreshDirs(
        dirs: string[],
        _signal: AbortSignal,
        branchOverrides?: Record<string, string>,
      ) {
        seen.push({ dirs, tags: branchOverrides });
        yield {
          progress: 1,
          desc: "Indexed exact pinned reference",
          status: "done" as const,
        };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new TaggedIndexer(configHandler, ide);
    await indexer.initPromise;

    const path = "file:///references/backend";
    const tag = "main@" + "a".repeat(40);
    await indexer.refreshCodebaseIndex([path], { [path]: tag });

    expect(seen).toEqual([{ dirs: [path], tags: { [path]: tag } }]);
    expect(indexer.currentIndexingState.status).toBe("done");
  });

  test("passes path allowlists through explicit manual refresh", async () => {
    let seen:
      | {
          dirs: string[];
          branchOverrides?: Record<string, string>;
          options?: { localOnly?: boolean; includePaths?: string[] };
        }
      | undefined;
    class ScopedIndexer extends CodebaseIndexer {
      async *refreshDirs(
        dirs: string[],
        _signal: AbortSignal,
        branchOverrides?: Record<string, string>,
        options?: { localOnly?: boolean; includePaths?: string[] },
      ) {
        seen = { dirs, branchOverrides, options };
        yield {
          progress: 1,
          desc: "Indexed permitted paths",
          status: "done" as const,
        };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new ScopedIndexer(configHandler, ide);
    await indexer.initPromise;
    const directory = "file:///references/scoped";
    const includePaths = ["docs", "src/vision"];
    const indexTag = "ref-aaaaaaaaaaaa-" + "a".repeat(40) + "-bbbbbbbbbbbb";
    await indexer.refreshCodebaseIndex(
      [directory],
      { [directory]: indexTag },
      { localOnly: true, requireIdle: true, includePaths },
    );
    expect(seen).toEqual({
      dirs: [directory],
      branchOverrides: { [directory]: indexTag },
      options: { localOnly: true, requireIdle: true, includePaths },
    });
  });

  test("targeted cancellation does not abort an unrelated workspace index run", async () => {
    let signal: AbortSignal | undefined;
    class WorkspaceIndexer extends CodebaseIndexer {
      async *refreshDirs(_dirs: string[], active: AbortSignal) {
        signal = active;
        yield { progress: 0.1, desc: "Workspace indexing", status: "indexing" as const };
        await new Promise<void>((resolve) => {
          active.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { progress: 0, desc: "Cancelled", status: "cancelled" as const };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new WorkspaceIndexer(configHandler, ide);
    await indexer.initPromise;
    const run = indexer.refreshCodebaseIndex(["file:///workspace/active"]);
    await delay(20);

    expect(
      indexer.cancelCodebaseIndexRefresh(["file:///references/unrelated"]),
    ).toBe(false);
    expect(signal?.aborted).toBe(false);
    expect(
      indexer.cancelCodebaseIndexRefresh(["file:///workspace/active"]),
    ).toBe(true);
    await run;
    expect(signal?.aborted).toBe(true);
  });

  test("reference cancellation matches local-only mode when the configured pin has changed", async () => {
    let signal: AbortSignal | undefined;
    class ReferenceIndexer extends CodebaseIndexer {
      async *refreshDirs(_dirs: string[], active: AbortSignal) {
        signal = active;
        yield { progress: 0.1, desc: "Pinned reference indexing", status: "indexing" as const };
        await new Promise<void>((resolve) => {
          active.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { progress: 0, desc: "Cancelled", status: "cancelled" as const };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new ReferenceIndexer(configHandler, ide);
    await indexer.initPromise;
    const directory = "file:///references/changed-pin";
    const originalTag = "ref-" + "a".repeat(40) + "-bbbbbbbbbbbb";
    const active = indexer.refreshCodebaseIndex(
      [directory],
      { [directory]: originalTag },
      { localOnly: true },
    );
    await delay(20);

    expect(
      indexer.cancelCodebaseIndexRefresh(
        [directory],
        undefined,
        { localOnly: false },
      ),
    ).toBe(false);
    expect(signal?.aborted).toBe(false);
    expect(
      indexer.cancelCodebaseIndexRefresh(
        [directory],
        undefined,
        { localOnly: true },
      ),
    ).toBe(true);
    await active;
    expect(signal?.aborted).toBe(true);
  });

  test("targeted cancellation requires the exact pinned index identity when supplied", async () => {
    let signal: AbortSignal | undefined;
    class IdentityIndexer extends CodebaseIndexer {
      async *refreshDirs(_dirs: string[], active: AbortSignal) {
        signal = active;
        yield { progress: 0.1, desc: "Reference indexing", status: "indexing" as const };
        await new Promise<void>((resolve) => {
          active.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { progress: 0, desc: "Cancelled", status: "cancelled" as const };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new IdentityIndexer(configHandler, ide);
    await indexer.initPromise;
    const directory = "file:///references/shared-path";
    const expectedTag = "ref-" + "a".repeat(40) + "-bbbbbbbbbbbb";
    const active = indexer.refreshCodebaseIndex(
      [directory],
      { [directory]: expectedTag },
      { localOnly: true },
    );
    await delay(20);

    expect(
      indexer.cancelCodebaseIndexRefresh(
        [directory],
        { [directory]: "ref-" + "c".repeat(40) + "-dddddddddddd" },
      ),
    ).toBe(false);
    expect(signal?.aborted).toBe(false);
    expect(
      indexer.cancelCodebaseIndexRefresh(
        [directory],
        { [directory]: expectedTag },
      ),
    ).toBe(true);
    await active;
    expect(signal?.aborted).toBe(true);
  });

  test("requireIdle refuses a manual corpus refresh without interrupting active indexing", async () => {
    let signal: AbortSignal | undefined;
    class BusyIndexer extends CodebaseIndexer {
      async *refreshDirs(_dirs: string[], active: AbortSignal) {
        signal = active;
        yield { progress: 0.1, desc: "Workspace indexing", status: "indexing" as const };
        await new Promise<void>((resolve) => {
          active.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { progress: 0, desc: "Cancelled", status: "cancelled" as const };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new BusyIndexer(configHandler, ide);
    await indexer.initPromise;
    const active = indexer.refreshCodebaseIndex(["file:///workspace/active"]);
    await delay(20);

    expect(() =>
      indexer.refreshCodebaseIndex(
        ["file:///references/pinned"],
        { "file:///references/pinned": "main@" + "a".repeat(40) },
        { localOnly: true, requireIdle: true },
      ),
    ).toThrow(/indexer is busy/i);
    expect(signal?.aborted).toBe(false);

    indexer.cancelCodebaseIndexRefresh(["file:///workspace/active"]);
    await active;
  });

  test("manual cancellation aborts the active index operation and discards queued work", async () => {
    let calls = 0;
    let activeSignal: AbortSignal | undefined;
    class CancellableIndexer extends CodebaseIndexer {
      async *refreshDirs(dirs: string[], signal: AbortSignal) {
        calls++;
        activeSignal = signal;
        yield { progress: 0.1, desc: "Indexing", status: "indexing" as const };
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield {
          progress: 0,
          desc: "Cancelled",
          status: "cancelled" as const,
        };
      }
    }
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new CancellableIndexer(configHandler, ide);
    await indexer.initPromise;

    const first = indexer.refreshCodebaseIndex(["file:///references/first"]);
    await delay(20);
    const queued = indexer.refreshCodebaseIndex(["file:///references/queued"]);
    expect(indexer.cancelCodebaseIndexRefresh()).toBe(true);
    await Promise.all([first, queued]);

    expect(activeSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(indexer.currentIndexingState.status).toBe("cancelled");
    expect(indexer.cancelCodebaseIndexRefresh()).toBe(false);
  });
});

describe("CodebaseIndexer refresh serialization", () => {
  test("second refresh aborts first, awaits its settle, then runs latest", async () => {
    let active = 0;
    let maxActive = 0;
    const runs: string[] = [];

    class TestIndexer extends CodebaseIndexer {
      async *refreshDirs(dirs: string[], signal: AbortSignal) {
        active++;
        maxActive = Math.max(maxActive, active);
        runs.push(dirs.join(","));
        yield { progress: 0, desc: "indexing", status: "indexing" as const };
        // First run blocks until aborted; queued run finishes quickly.
        const deadline = Date.now() + (runs.length === 1 ? 5000 : 30);
        while (!signal.aborted && Date.now() < deadline) {
          await delay(5);
        }
        active--;
        yield {
          progress: 1,
          desc: signal.aborted ? "cancelled" : "done",
          status: signal.aborted ? ("cancelled" as const) : ("done" as const),
        };
      }
    }

    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => ["/ws-a"],
      getBranch: async () => "main",
    };
    const indexer = new TestIndexer(configHandler, ide);
    await indexer.initPromise;

    const first = indexer.refreshCodebaseIndex(["/ws-a"]);
    await delay(30); // first run is inside refreshDirs, holding the lock
    const second = indexer.refreshCodebaseIndex(["/ws-b"]);
    const third = indexer.refreshCodebaseIndex(["/ws-c"]); // latest wins

    await Promise.all([first, second, third]);
    expect(maxActive).toBe(1);
    expect(runs).toEqual(["/ws-a", "/ws-c"]);
    expect(await IndexLock.isLocked()).toBeUndefined();
  });

  test("pause + cancel does not hang in yieldUpdateAndPause", async () => {
    const configHandler: any = {
      loadConfig: async () => ({ config: undefined }),
      onConfigUpdate: () => undefined,
    };
    const ide: any = {
      getIdeSettings: async () => ({}),
      getWorkspaceDirs: async () => [],
      getBranch: async () => "main",
    };
    const indexer = new CodebaseIndexer(configHandler, ide, undefined, true);
    await indexer.initPromise;

    const controller = new AbortController();
    const gen = (indexer as any).yieldUpdateAndPause(controller.signal);
    const first = await gen.next();
    expect(first.value.status).toBe("paused");
    controller.abort();
    const done = await Promise.race([
      gen.next(),
      delay(1000).then(() => "hung" as const),
    ]);
    expect(done).not.toBe("hung");
    expect((done as IteratorResult<unknown>).done).toBe(true);
  });
});
