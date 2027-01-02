import { expect, test, vi } from "vitest";
import type { IContinueServerClient } from "../../continueServer/interface";
import { getComputeDeleteAddRemove, SqliteDb } from "../refreshIndex";
import { ChunkCodebaseIndex } from "./ChunkCodebaseIndex";

vi.mock("../../llm/countTokens", () => ({ countTokensAsync: async () => 1 }));
vi.mock("./code", () => ({ codeChunker: async function* () {} }));

test("chunkless syntax trees fall back to text and delete by path and branch", async () => {
  const directory = "file:///workspace";
  const first = `${directory}/constants.ts`;
  const copy = `${directory}/copy.ts`;
  const read = async () => "one\ntwo\nthree\nfour";
  const index = new ChunkCodebaseIndex(
    read,
    { connected: false } as IContinueServerClient,
    8,
  );
  const refresh = async (branch: string, paths: string[]) => {
    const tag = { directory, branch, artifactId: index.artifactId };
    const stats = Object.fromEntries(
      paths.map((path) => [path, { size: 18, lastModified: 1 }]),
    );
    const [results, , complete] = await getComputeDeleteAddRemove(
      tag,
      stats,
      read,
      undefined,
    );
    for await (const _ of index.update(tag, results, complete, undefined)) {
    }
  };
  await refresh("main", [first]);
  const previous = await SqliteDb.get();
  await previous.run(
    `INSERT INTO tag_catalog (dir, branch, artifactId, path, cacheKey, lastUpdated)
     SELECT dir, branch, artifactId, ?, cacheKey, lastUpdated FROM tag_catalog WHERE path = ?`,
    [copy, first],
  );
  await SqliteDb.close();
  const db = await SqliteDb.get();
  expect(await db.all("SELECT path FROM tag_catalog")).toEqual([
    { path: first },
  ]);
  await refresh("main", [first, copy]);
  expect(
    await db.get("SELECT COUNT(*) AS n FROM chunks WHERE path = ?", copy),
  ).toEqual({ n: 2 });
  await refresh("feature", [first]);
  await refresh("main", []);
  expect(await db.all("SELECT path, content FROM chunks ORDER BY idx")).toEqual(
    [
      { path: first, content: "one\ntwo\n" },
      { path: first, content: "three\nfour\n" },
    ],
  );
  await refresh("feature", []);
  expect(await db.all("SELECT * FROM chunks")).toEqual([]);
  expect(await db.all("SELECT * FROM chunk_tags")).toEqual([]);
});


test("local-only reference indexing bypasses the remote chunk cache", async () => {
  const directory = "file:///references/backend";
  const filepath = `${directory}/src/reference.txt`;
  const client = {
    connected: true,
    getFromIndexCache: vi.fn(async () => ({
      files: {
        localReference: [
          {
            filepath,
            digest: "localReference",
            index: 0,
            startLine: 0,
            endLine: 1,
            content: "REMOTE CACHE CONTENT MUST NOT BE USED",
          },
        ],
      },
    })),
  } as unknown as IContinueServerClient;
  const read = async () => "local repository source\nwith two lines";
  const index = new ChunkCodebaseIndex(read, client, 64);
  const tag = {
    directory,
    branch: "main@" + "a".repeat(40),
    artifactId: index.artifactId,
  };
  const results = {
    compute: [{ path: filepath, cacheKey: "localReference" }],
    addTag: [],
    removeTag: [],
    del: [],
  };
  for await (const _ of index.update(
    tag,
    results,
    async () => {},
    undefined,
    { localOnly: true },
  )) {
    // Consume the complete local indexing operation.
  }

  expect(client.getFromIndexCache).not.toHaveBeenCalled();
  const db = await SqliteDb.get();
  const stored = await db.all(
    "SELECT content FROM chunks WHERE path = ?",
    filepath,
  );
  expect(stored.map(({ content }) => content).join("\\n")).toContain(
    "local repository source",
  );
  expect(stored.map(({ content }) => content).join("\\n")).not.toContain(
    "REMOTE CACHE CONTENT",
  );
});

test("local-only reference refresh bypasses the connected remote chunk cache", async () => {
  const directory = "file:///references/local-only";
  const filepath = directory + "/src/reference.ts";
  const getFromIndexCache = vi.fn(async () => ({
    files: {},
  }));
  const client = {
    connected: true,
    getFromIndexCache,
  } as unknown as IContinueServerClient;
  const readFile = vi.fn(async () => "const localReference = true;\n");
  const index = new ChunkCodebaseIndex(readFile, client, 128);
  const tag = {
    directory,
    branch: "main@" + "d".repeat(40),
    artifactId: index.artifactId,
  };
  const markComplete = vi.fn(async () => {});
  const results = {
    compute: [{ path: filepath, cacheKey: "local-only-reference" }],
    addTag: [],
    removeTag: [],
    del: [],
  };

  for await (const _ of index.update(
    tag,
    results,
    markComplete,
    "reference-library",
    { localOnly: true },
  )) {
    // Consume the local indexing operation.
  }

  expect(getFromIndexCache).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledWith(filepath);
  expect(markComplete).toHaveBeenCalledWith(
    results.compute,
    expect.anything(),
  );
});

