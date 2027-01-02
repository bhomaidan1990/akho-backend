import { rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { openedFilesLruCache } from "../../autocomplete/util/openedFilesLruCache";
import type { ILLM } from "../..";
import {
  CodebaseRetrievalExtras,
  retrieveContextItemsFromEmbeddings,
} from "./retrieval";
import { isSupportedLanceDbCpuTargetForLinux } from "../../config/util";
import type { IContinueServerClient } from "../../continueServer/interface";
import { ChunkCodebaseIndex } from "../../indexing/chunk/ChunkCodebaseIndex";
import { FullTextSearchCodebaseIndex } from "../../indexing/FullTextSearchCodebaseIndex";
import { LanceDbIndex } from "../../indexing/LanceDbIndex";
import { SqliteDb } from "../../indexing/refreshIndex";
import type { CodebaseIndex, RefreshIndexResults } from "../../indexing/types";
import { LLMReranker } from "../../llm/llms/llm";
import MockLLM from "../../llm/llms/Mock";
import FileSystemIde from "../../util/filesystem";

// paths.ts captures the global directory at import time.
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "retrieval-"));
  vi.stubEnv("CONTINUE_GLOBAL_DIR", dir);
  vi.stubEnv("IS_BINARY", "true"); // use the in-process tokenizer
  return dir;
});

const tag = { directory: "file:///project", branch: "main" };
const folder = `${tag.directory}/src_lib`;
const inside = `${folder}/parser.txt`;
const outside = `${folder}_old/legacy.txt`;
const contents = new Map([
  [inside, "zirconium current parser"],
  [outside, "zirconium zirconium zirconium legacy parser"],
  ...Array.from({ length: 8 }, (_, i): [string, string] => [
    `${tag.directory}/other${i}.txt`,
    `unrelated document ${i}`,
  ]),
]);
const readFile = async (uri: string) => contents.get(uri)!;
const files = Array.from(contents.keys(), (path, i) => ({
  path,
  cacheKey: `digest${i}`,
}));
const chunks = new ChunkCodebaseIndex(
  readFile,
  { connected: false } as IContinueServerClient,
  384,
);
const fts = new FullTextSearchCodebaseIndex();

async function update(
  index: CodebaseIndex,
  changes: Partial<RefreshIndexResults>,
) {
  for await (const _ of index.update(
    { ...tag, artifactId: index.artifactId },
    { compute: [], addTag: [], removeTag: [], del: [], ...changes },
    async () => {},
    undefined,
  )) {
    // Consume the entire indexing operation.
  }
}

async function updateForTag(
  index: CodebaseIndex,
  target: { directory: string; branch: string },
  changes: Partial<RefreshIndexResults>,
) {
  for await (const _ of index.update(
    { ...target, artifactId: index.artifactId },
    { compute: [], addTag: [], removeTag: [], del: [], ...changes },
    async () => {},
    undefined,
  )) {
    // Consume the entire indexing operation.
  }
}

beforeAll(async () => {
  await update(chunks, { compute: files });
  await update(fts, { compute: files });
});

afterAll(async () => {
  await SqliteDb.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const search = { text: "zirconium", tags: [tag], n: 2, bm25Threshold: 0 };

it("preserves BM25 order and chunk indices when reading matching text", async () => {
  const results = await fts.retrieve(search);
  expect(results.map((r) => r.filepath)).toEqual([outside, inside]);
  expect(results.map((r) => r.index)).toEqual([0, 0]);
  expect(
    await fts.retrieve({ ...search, tags: [{ ...tag, branch: "dev" }] }),
  ).toEqual([]);
});

it("applies folder and exact path filters before limiting FTS results", async () => {
  const results = await fts.retrieve({ ...search, n: 1, directory: folder });
  expect(results.map((r) => r.filepath)).toEqual([inside]);
  expect(
    await fts.retrieve({
      ...search,
      directory: `${folder}/`,
      filterPaths: [outside],
    }),
  ).toEqual([]);
});

function extras(rerank: ILLM | null): CodebaseRetrievalExtras {
  const ide = new FileSystemIde(tag.directory);
  vi.spyOn(ide, "getBranch").mockResolvedValue(tag.branch);
  vi.spyOn(ide, "getOpenFiles").mockResolvedValue([]);
  return {
    ide,
    llm: new MockLLM({ model: "local" }),
    fullInput: search.text,
    config: {
      selectedModelByRole: { embed: null, rerank },
    } as CodebaseRetrievalExtras["config"],
    reranker: rerank,
    embeddingsProvider: null,
    fetch: vi.fn(),
  };
}

it("retrieves only explicitly pinned clean local reference repositories", async () => {
  const options = extras(null);
  const localPath = "/work/reference-library";
  const commit = "b".repeat(40);
  const repositoryUrl = "https://github.com/example/reference-library.git";
  options.config = {
    ...options.config,
    disableIndexing: true,
    experimental: {
      referenceCorpora: [
        {
          name: "Reference library",
          repositoryUrl,
          localPath,
          commit,
          license: "Apache-2.0",
          refreshPolicy: "manual",
        },
      ],
    },
  };
  vi.spyOn(options.ide, "subprocess").mockImplementation(async (command) => {
    if (command.includes("--show-toplevel")) return [localPath, ""];
    if (command.endsWith("rev-parse HEAD")) return [commit, ""];
    if (command.includes("remote get-url")) return [repositoryUrl, ""];
    if (command.includes("status --porcelain")) return ["", ""];
    if (command.includes("branch --show-current")) return ["devel", ""];
    return ["", "unexpected command"];
  });
  const searches = vi
    .spyOn(options.ide, "getSearchResults")
    .mockImplementation(async (_query, _max, directory) =>
      directory === `file://${localPath}`
        ? "./src/reference.ts\n  42: export const pinned = true;"
        : "",
    );

  const result = await retrieveContextItemsFromEmbeddings(
    options,
    { useReranking: false, nFinal: 4 },
    undefined,
  );
  const pinned = result.find((item) => item.name === "Pinned repository references");
  expect(pinned?.content).toContain(repositoryUrl + "@" + commit);
  expect(pinned?.content).toContain("Apache-2.0");
  expect(pinned?.content).toContain("src/reference.ts");
  expect(pinned?.content).toContain("42: export const pinned = true;");
  expect(searches).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(Number),
    `file://${localPath}`,
  );
  expect(options.ide.subprocess).toHaveBeenCalledTimes(5);
  expect(options.ide.subprocess).not.toHaveBeenCalledWith(
    expect.stringMatching(/clone|fetch|pull|checkout/),
    expect.anything(),
  );
});

it("does not search pinned repositories through an explicit directory filter", async () => {
  const options = extras(null);
  const localPath = "/work/reference-library";
  options.config = {
    ...options.config,
    disableIndexing: true,
    experimental: {
      referenceCorpora: [
        {
          name: "Reference library",
          repositoryUrl: "https://github.com/example/reference-library",
          localPath,
          commit: "c".repeat(40),
          license: "Apache-2.0",
        },
      ],
    },
  };
  const subprocess = vi.spyOn(options.ide, "subprocess");
  await retrieveContextItemsFromEmbeddings(
    options,
    { useReranking: false, nFinal: 4 },
    folder,
  );
  expect(subprocess).not.toHaveBeenCalled();
});

it("isolates reference FTS tags and same-relative-path repositories, including moved files", async () => {
  const repositoryA = "file:///references/repo-a";
  const repositoryB = "file:///references/repo-b";
  const commitA = "a".repeat(40);
  const commitB = "b".repeat(40);
  const tagA = { directory: repositoryA, branch: "main@" + commitA };
  const tagB = { directory: repositoryB, branch: "main@" + commitB };
  const pathA = repositoryA + "/src/shared.ts";
  const pathB = repositoryB + "/src/shared.ts";
  const movedA = repositoryA + "/src/renamed.ts";
  contents.set(pathA, "zirconium repository alpha cross reference");
  contents.set(pathB, "zirconium repository beta collision check");

  await updateForTag(chunks, tagA, {
    compute: [{ path: pathA, cacheKey: "reference-a" }],
  });
  await updateForTag(fts, tagA, {
    compute: [{ path: pathA, cacheKey: "reference-a" }],
  });
  await updateForTag(chunks, tagB, {
    compute: [{ path: pathB, cacheKey: "reference-b" }],
  });
  await updateForTag(fts, tagB, {
    compute: [{ path: pathB, cacheKey: "reference-b" }],
  });

  const query = {
    text: "zirconium",
    n: 10,
    bm25Threshold: 0,
  };
  const onlyA = await fts.retrieve({
    ...query,
    tags: [{ ...tagA, artifactId: chunks.artifactId }],
  });
  const onlyB = await fts.retrieve({
    ...query,
    tags: [{ ...tagB, artifactId: chunks.artifactId }],
  });
  const both = await fts.retrieve({
    ...query,
    tags: [
      { ...tagA, artifactId: chunks.artifactId },
      { ...tagB, artifactId: chunks.artifactId },
    ],
  });
  expect(onlyA.map(({ filepath }) => filepath)).toEqual([pathA]);
  expect(onlyB.map(({ filepath }) => filepath)).toEqual([pathB]);
  expect(both.map(({ filepath }) => filepath).sort()).toEqual([pathA, pathB].sort());

  await updateForTag(chunks, tagA, {
    compute: [{ path: movedA, cacheKey: "reference-a-moved" }],
    del: [{ path: pathA, cacheKey: "reference-a" }],
  });
  await updateForTag(fts, tagA, {
    compute: [{ path: movedA, cacheKey: "reference-a-moved" }],
    del: [{ path: pathA, cacheKey: "reference-a" }],
  });
  const afterMove = await fts.retrieve({
    ...query,
    tags: [{ ...tagA, artifactId: chunks.artifactId }],
  });
  expect(afterMove.map(({ filepath }) => filepath)).toEqual([movedA]);

  const staleCommit = await fts.retrieve({
    ...query,
    tags: [
      {
        directory: repositoryA,
        branch: "main@" + "c".repeat(40),
        artifactId: chunks.artifactId,
      },
    ],
  });
  expect(staleCommit).toEqual([]);

  await updateForTag(chunks, tagB, {
    del: [{ path: pathB, cacheKey: "reference-b" }],
  });
  await updateForTag(fts, tagB, {
    del: [{ path: pathB, cacheKey: "reference-b" }],
  });
  expect(
    await fts.retrieve({
      ...query,
      tags: [{ ...tagB, artifactId: chunks.artifactId }],
    }),
  ).toEqual([]);
});

it("returns indexed pinned evidence when the active workspace has no hits", async () => {
  const localPath = "/references/approved-library";
  const indexDirectory = "file:///references/approved-library";
  const repositoryUrl = "https://github.com/example/approved-library.git";
  const commit = "e".repeat(40);
  const referenceTag = {
    directory: indexDirectory,
    branch: "main@" + commit,
  };
  const filepath = indexDirectory + "/docs/architecture.ts";
  contents.set(filepath, "zirconium pinned cross repository architecture evidence");

  await updateForTag(chunks, referenceTag, {
    compute: [{ path: filepath, cacheKey: "approved-library-architecture" }],
  });
  await updateForTag(fts, referenceTag, {
    compute: [{ path: filepath, cacheKey: "approved-library-architecture" }],
  });

  const options = extras(null);
  options.config = {
    ...options.config,
    experimental: {
      referenceCorpora: [
        {
          name: "Approved library",
          repositoryUrl,
          localPath,
          commit,
          license: "Apache-2.0",
          refreshPolicy: "manual",
        },
      ],
    },
  };
  vi.spyOn(options.ide, "subprocess").mockImplementation(async (command) => {
    if (command.includes("--show-toplevel")) return [localPath, ""];
    if (command.endsWith("rev-parse HEAD")) return [commit, ""];
    if (command.includes("remote get-url")) return [repositoryUrl, ""];
    if (command.includes("status --porcelain")) return ["", ""];
    if (command.includes("branch --show-current")) return ["main", ""];
    return ["", "unexpected command"];
  });
  const liveSearch = vi
    .spyOn(options.ide, "getSearchResults")
    .mockResolvedValue("");

  const result = await retrieveContextItemsFromEmbeddings(
    options,
    { useReranking: false, nFinal: 8 },
    undefined,
  );
  const external = result.find((item) =>
    item.name.includes("(reference: Approved library)"),
  );
  expect(result.some((item) => item.name === "Live code search")).toBe(false);
  expect(external?.content).toContain(repositoryUrl + "@" + commit);
  expect(external?.content).toContain("docs/architecture.ts");
  expect(external?.content).toContain("License: Apache-2.0");
  expect(external?.content).toContain("advisory only");
  expect(external?.content).toContain("zirconium pinned cross repository");
  expect(liveSearch).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(Number),
    undefined,
  );
  expect(liveSearch.mock.calls.every(([, , directory]) => directory !== indexDirectory)).toBe(true);
});

it("abstains from stale pinned references rather than serving an old commit index", async () => {
  const localPath = "/references/stale-library";
  const repositoryUrl = "https://github.com/example/stale-library.git";
  const expectedCommit = "f".repeat(40);
  const options = extras(null);
  options.config = {
    ...options.config,
    experimental: {
      referenceCorpora: [
        {
          name: "Stale library",
          repositoryUrl,
          localPath,
          commit: expectedCommit,
          license: "MIT",
        },
      ],
    },
  };
  const subprocess = vi.spyOn(options.ide, "subprocess").mockImplementation(
    async (command) => {
      if (command.includes("--show-toplevel")) return [localPath, ""];
      if (command.endsWith("rev-parse HEAD")) return ["1".repeat(40), ""];
      if (command.includes("remote get-url")) return [repositoryUrl, ""];
      if (command.includes("status --porcelain")) return ["", ""];
      if (command.includes("branch --show-current")) return ["main", ""];
      return ["", "unexpected command"];
    },
  );
  const result = await retrieveContextItemsFromEmbeddings(
    options,
    { useReranking: false, nFinal: 8 },
    undefined,
  );
  const abstention = result.find((item) =>
    item.name.includes("Pinned repositories not searched"),
  );
  expect(abstention?.content).toContain("Stale library: wrong_commit");
  expect(subprocess).toHaveBeenCalledTimes(5);
  expect(result.some((item) => item.content.includes("reference: Stale library"))).toBe(false);
});

it("selects the reranked file through codebase retrieval", async () => {
  const reranker = new LLMReranker({ model: "local" });
  const complete = vi
    .spyOn(reranker, "complete")
    .mockImplementation(async (prompt) =>
      prompt.includes("current parser") ? "Yes" : "No",
    );
  const result = await retrieveContextItemsFromEmbeddings(
    extras(reranker),
    { nRetrieve: 2, nFinal: 1 },
    undefined,
  );
  expect(complete).toHaveBeenCalledTimes(2);
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    inside,
  ]);
});

it("keeps folder results when reranking is requested without a model", async () => {
  const result = await retrieveContextItemsFromEmbeddings(
    extras(null),
    { useReranking: true, nFinal: 4 },
    folder,
  );
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    inside,
  ]);
});

it("can retrieve one lexical result with reranking disabled", async () => {
  const reranker = new MockLLM({ model: "local" });
  const rerank = vi.spyOn(reranker, "rerank");
  const result = await retrieveContextItemsFromEmbeddings(
    extras(reranker),
    { useReranking: false, nFinal: 1 },
    undefined,
  );
  expect(rerank).not.toHaveBeenCalled();
  expect(result.map((item) => item.uri?.value).filter(Boolean)).toEqual([
    outside,
  ]);
});

it("adds the most recently opened file, not the oldest", async () => {
  const older = `${tag.directory}/other0.txt`;
  const newest = `${tag.directory}/other1.txt`;
  openedFilesLruCache.set(older, older);
  openedFilesLruCache.set(newest, newest);
  const options = extras(null);
  vi.spyOn(options.ide, "readFile").mockImplementation(readFile);
  try {
    const result = await retrieveContextItemsFromEmbeddings(
      options,
      { useReranking: false, nFinal: 4 },
      undefined,
    );
    const uris = result.map((item) => item.uri?.value);
    expect(uris).toContain(newest);
    expect(uris).not.toContain(older);
  } finally {
    openedFilesLruCache.clear();
  }
});

it("deletes every chunk and tag for one file, leaving its neighbors intact", async () => {
  const item = { path: `${folder}/long.txt`, cacheKey: "long" };
  const copy = { ...item, path: `${folder}/copy.txt` };
  contents.set(item.path, "line of plain text\n".repeat(120));
  contents.set(copy.path, contents.get(item.path)!);
  await update(chunks, { compute: [copy, item] });
  const db = await SqliteDb.get();
  const rows = await db.all("SELECT id FROM chunks WHERE path = ?", item.path);
  expect(rows.length).toBeGreaterThan(1);
  await update(chunks, { del: [item] });
  expect(
    await db.all("SELECT id FROM chunks WHERE path = ?", copy.path),
  ).toHaveLength(rows.length);
  expect(
    await db.all("SELECT id FROM chunks WHERE path = ?", item.path),
  ).toEqual([]);
  expect(
    await db.all(
      "SELECT * FROM chunk_tags WHERE chunkId NOT IN (SELECT id FROM chunks)",
    ),
  ).toEqual([]);
  expect(await fts.retrieve(search)).toHaveLength(2);
});

it.skipIf(!isSupportedLanceDbCpuTargetForLinux())(
  "retains nearest-first order and scopes vector search before top-k",
  async () => {
    const model = new MockLLM({ model: "local" });
    vi.spyOn(model, "embed").mockImplementation(async (texts) =>
      texts.map((text) => (text.includes("current") ? [1, 0] : [0, 1])),
    );
    const vectors = await LanceDbIndex.create(model, readFile);
    expect.assert(vectors);
    const compute = files.slice(0, 2);
    await update(vectors, { compute });
    const query = (n: number, directory?: string) =>
      vectors.retrieve(search.text, n, [tag], directory);
    expect((await query(2)).map((r) => r.filepath)).toEqual([outside, inside]);
    const reversed = await vectors.retrieve("current", 2, [tag], undefined);
    expect(reversed.map((r) => r.filepath)).toEqual([inside, outside]);
    expect((await query(1, folder)).map((r) => r.filepath)).toEqual([inside]);
    const alias = { ...compute[1], path: `${folder}/copy.txt` };
    await update(vectors, { addTag: [alias] });
    expect((await query(1, `${folder}/`)).map((r) => r.filepath)).toEqual([
      alias.path,
    ]);
    await update(vectors, { removeTag: [alias] });
    expect((await query(1, folder)).map((r) => r.filepath)).toEqual([inside]);
    await update(vectors, { del: compute });
    expect(await query(2)).toEqual([]);
  },
);
