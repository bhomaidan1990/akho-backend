import { connect } from "@lancedb/lancedb";
import { expect, test, vi } from "vitest";

import type { ILLM, IndexTag } from "../index";
import { getLanceDbPath } from "../util/paths";
import { LanceDbIndex } from "./LanceDbIndex";
import { SqliteDb } from "./refreshIndex";
import { IndexResultType, type RefreshIndexResults } from "./types";

vi.mock("../llm/countTokens", () => ({ countTokensAsync: async () => 1 }));

async function setup(embeddingId: string) {
  const model = {
    embeddingId,
    maxEmbeddingChunkSize: 512,
    embed: async (texts: string[]) => texts.map(() => [1, 2]),
  } as ILLM;
  const index = await LanceDbIndex.create(model, async (path) => path);
  if (!index) throw new Error("LanceDB unavailable");
  const files = ["a", "b", "c"].map((cacheKey) => ({
    path: `file:///workspace/${cacheKey}.txt`,
    cacheKey,
  }));
  const tag = {
    directory: "file:///workspace",
    branch: "main",
    artifactId: index.artifactId,
  };
  const branch = { ...tag, branch: "feature" };
  const markComplete = vi.fn();
  const update = async (
    target: IndexTag,
    changes: Partial<RefreshIndexResults>,
  ) => {
    const batch = {
      compute: [],
      addTag: [],
      del: [],
      removeTag: [],
      ...changes,
    };
    for await (const _ of index.update(
      target,
      batch,
      markComplete,
      undefined,
    )) {
    }
  };
  return { index, files, tag, branch, update, markComplete };
}

test("cached files share one fragment per batch and compact without losing rows", async () => {
  const { index, files, tag, branch, update } = await setup("fragment-test");
  await update(tag, { compute: files });
  await update(branch, { addTag: files.slice(0, 2) });
  const db = await connect(getLanceDbPath());
  const table = await db.openTable(index.tableNameForTag(branch));
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  await update(branch, { addTag: files.slice(2) });
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(2);
  await index.optimize(branch);
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  const rows = await table.query().toArray();
  expect(rows.map((row) => row.path).sort()).toEqual(
    files.map((file) => file.path),
  );
  table.close();
  db.close();
});

test("one unavailable pinned repository does not suppress another repository's vector results", async () => {
  const { index, files, tag, branch, update } = await setup(
    "partial-reference-failure-test",
  );
  await update(tag, { compute: files.slice(0, 2) });
  await update(branch, { compute: files.slice(2) });

  const originalRetrieve = (index as any)._retrieveForTag.bind(index);
  const retrieveForTag = vi
    .spyOn(index as any, "_retrieveForTag")
    .mockImplementation(async (target: IndexTag, ...args: any[]) => {
      if (target.branch === "unavailable@commit") {
        throw new Error("stale reference index");
      }
      return originalRetrieve(target, ...args);
    });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const results = await index.retrieve(
      "reference test",
      4,
      [
        {
          directory: tag.directory,
          branch: "unavailable@commit",
          artifactId: index.artifactId,
        },
        { ...tag, artifactId: index.artifactId },
        { ...branch, artifactId: index.artifactId },
      ],
      undefined,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.filepath.startsWith(tag.directory))).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("unavailable@commit"),
      expect.any(Error),
    );
  } finally {
    warn.mockRestore();
    retrieveForTag.mockRestore();
  }
});

test("pinned repository and commit tags isolate same-relative-path vector chunks", async () => {
  const { index, update } = await setup("pinned-reference-collision-test");
  const repositoryA = "file:///references/repo-a";
  const repositoryB = "file:///references/repo-b";
  const commitA = "a".repeat(40);
  const commitB = "b".repeat(40);
  const tagA: IndexTag = {
    directory: repositoryA,
    branch: "main@" + commitA,
    artifactId: index.artifactId,
  };
  const tagB: IndexTag = {
    directory: repositoryB,
    branch: "main@" + commitB,
    artifactId: index.artifactId,
  };
  const pathA = repositoryA + "/src/shared.ts";
  const pathB = repositoryB + "/src/shared.ts";
  await update(tagA, {
    compute: [{ path: pathA, cacheKey: "pinned-ref-a" }],
  });
  await update(tagB, {
    compute: [{ path: pathB, cacheKey: "pinned-ref-b" }],
  });

  const query = (tags: IndexTag[]) =>
    index.retrieve("pinned reference collision", 10, tags, undefined);
  const onlyA = await query([tagA]);
  const onlyB = await query([tagB]);
  const both = await query([tagA, tagB]);
  expect(onlyA.map(({ filepath }) => filepath)).toEqual([pathA]);
  expect(onlyB.map(({ filepath }) => filepath)).toEqual([pathB]);
  expect(both.map(({ filepath }) => filepath).sort()).toEqual(
    [pathA, pathB].sort(),
  );

  const stale = await query([
    {
      ...tagA,
      branch: "main@" + "c".repeat(40),
    },
  ]);
  expect(stale).toEqual([]);

  await update(tagA, {
    del: [{ path: pathA, cacheKey: "pinned-ref-a" }],
  });
  expect(await query([tagA])).toEqual([]);
  expect(await query([tagB])).toHaveLength(1);
});

test("each branch keeps its own rows until the file is deleted", async () => {
  const { index, files, tag, branch, update, markComplete } =
    await setup("lifecycle-test");
  const [file] = files;
  const db = await connect(getLanceDbPath());
  const sqlite = await SqliteDb.get();
  const counts = async () => {
    const rows = async (target: IndexTag) => {
      const name = index.tableNameForTag(target);
      if (!(await db.tableNames()).includes(name)) return 0;
      const table = await db.openTable(name);
      const count = await table.countRows();
      table.close();
      return count;
    };
    const cached = await sqlite.all(
      "SELECT uuid FROM lance_db_cache WHERE artifact_id = ?",
      [index.artifactId],
    );
    return [await rows(tag), await rows(branch), cached.length];
  };

  await update(tag, { compute: [file] });
  expect(await counts()).toEqual([1, 0, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.Compute);

  await update(branch, { addTag: [file] });
  expect(await counts()).toEqual([1, 1, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.AddTag);

  await update(branch, { removeTag: [file] });
  expect(await counts()).toEqual([1, 0, 1]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.RemoveTag);

  await update(tag, { del: [file] });
  expect(await counts()).toEqual([0, 0, 0]);
  expect(markComplete).toHaveBeenCalledWith([file], IndexResultType.Delete);
  db.close();
});
