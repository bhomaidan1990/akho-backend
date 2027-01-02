import { describe, expect, it, vi } from "vitest";

import type { IDE, PinnedReferenceCorpusConfig } from "../../";
import { resolvePinnedReferenceCorpora } from "./referenceCorpora";

const commit = "a".repeat(40);
const corpus: PinnedReferenceCorpusConfig = {
  name: "Akho backend",
  repositoryUrl: "https://github.com/example/akho-backend.git",
  localPath: "/work/akho-backend",
  commit,
  license: "Apache-2.0",
  refreshPolicy: "manual",
};

function createIde(overrides: Record<string, string> = {}) {
  const inspectPinnedReferenceRepository = vi.fn(async (uri: string) => ({
    rootPath: overrides.root ?? uri.replace("file://", ""),
    commit: overrides.head ?? commit,
    origin:
      overrides.remote ??
      "https://github.com/example/" + uri.split("/").pop() + ".git",
    status: overrides.status ?? "",
    branch: overrides.branch ?? "devel",
  }));
  return {
    inspectPinnedReferenceRepository,
  } as unknown as IDE & {
    inspectPinnedReferenceRepository: typeof inspectPinnedReferenceRepository;
  };
}

describe("pinned reference corpora", () => {
  it("accepts only a clean local checkout at the exact HTTPS origin and commit", async () => {
    const ide = createIde();
    const result = await resolvePinnedReferenceCorpora(ide, [corpus]);

    expect(result).toEqual({
      ready: [
        {
          name: "Akho backend",
          repositoryUrl: corpus.repositoryUrl,
          localPath: "/work/akho-backend",
          indexDirectory: "file:///work/akho-backend",
          commit,
          license: "Apache-2.0",
          branch: "devel",
          indexTag: expect.stringMatching(new RegExp("^ref-" + commit + "-[a-f0-9]{12}$")),
        },
      ],
      skipped: [],
    });
    expect(ide.inspectPinnedReferenceRepository).toHaveBeenCalledTimes(1);
    expect(ide.inspectPinnedReferenceRepository).toHaveBeenCalledWith(
      "file:///work/akho-backend",
    );
  });

  it.each([
    [{ head: "b".repeat(40) }, "wrong_commit"],
    [{ remote: "https://github.com/example/other.git" }, "wrong_repository_origin"],
    [{ status: " M src/index.ts" }, "dirty_working_tree"],
    [{ root: "/work/other" }, "not_a_repository"],
  ])("rejects changed or mismatched checkout metadata", async (overrides, reason) => {
    const result = await resolvePinnedReferenceCorpora(
      createIde(overrides),
      [corpus],
    );
    expect(result.ready).toEqual([]);
    expect(result.skipped).toEqual([
      { name: corpus.name, reason },
    ]);
  });

  it("normalizes directory allowlists and binds them to a distinct index identity", async () => {
    const result = await resolvePinnedReferenceCorpora(
      createIde(),
      [
        {
          ...corpus,
          includePaths: ["src/vision/", "docs/", "src/vision/private/"],
        },
      ],
    );
    expect(result.ready[0].includePaths).toEqual(["docs", "src/vision"]);
    expect(result.ready[0].indexTag).toMatch(
      new RegExp("^ref-" + commit + "-[a-f0-9]{12}$"),
    );

    const unrestricted = await resolvePinnedReferenceCorpora(
      createIde(),
      [corpus],
    );
    expect(unrestricted.ready[0].indexTag).not.toBe(result.ready[0].indexTag);
  });

  it.each([
    ["../secrets"],
    ["/etc"],
    ["src//private"],
    ["src/./private"],
    ["src/../private"],
    ["C:/Users"],
    ["docs/readme.md"],
    ["docs\\..\\private/"],
  ])("rejects unsafe include path %s", async (includePath) => {
    const result = await resolvePinnedReferenceCorpora(
      createIde(),
      [{ ...corpus, includePaths: [includePath] }],
    );
    expect(result.ready).toEqual([]);
    expect(result.skipped[0].reason).toBe("invalid_config");
  });

  it("treats repository URL path casing as significant", async () => {
    const result = await resolvePinnedReferenceCorpora(
      createIde({
        remote: "https://github.com/Example/Repo.git",
      }),
      [
        {
          ...corpus,
          repositoryUrl: "https://github.com/example/repo.git",
        },
      ],
    );
    expect(result.ready).toEqual([]);
    expect(result.skipped[0].reason).toBe("wrong_repository_origin");
  });

  it("rejects invalid URLs, non-absolute paths and mutable revisions", async () => {
    const unsafe = [
      { ...corpus, repositoryUrl: "git@github.com:example/repo.git" },
      { ...corpus, repositoryUrl: "https://user:pass@example.com/repo.git" },
      { ...corpus, localPath: "../repo" },
      { ...corpus, commit: "main" },
      { ...corpus, refreshPolicy: "automatic" as never },
    ];
    const ide = createIde();
    for (const value of unsafe) {
      const result = await resolvePinnedReferenceCorpora(
        ide,
        [value as PinnedReferenceCorpusConfig],
      );
      expect(result.ready).toEqual([]);
    }
    expect(ide.inspectPinnedReferenceRepository).not.toHaveBeenCalled();
  });

  it("fails closed when git verification times out or returns an error", async () => {
    const timeoutIde = {
      inspectPinnedReferenceRepository: vi.fn(() =>
        Promise.reject(new Error("Git inspection timed out")),
      ),
    } as unknown as IDE;
    const timeout = await resolvePinnedReferenceCorpora(timeoutIde, [corpus]);
    expect(timeout.ready).toEqual([]);
    expect(timeout.skipped[0].reason).toBe("inspection_failed");

    const broken = createIde();
    vi.mocked(broken.inspectPinnedReferenceRepository).mockRejectedValue(
      new Error("fatal: not a git repository"),
    );
    const failed = await resolvePinnedReferenceCorpora(broken, [corpus]);
    expect(failed.ready).toEqual([]);
    expect(failed.skipped[0].reason).toBe("inspection_failed");
  });

  it("fails closed when the host does not expose approved external-root inspection", async () => {
    const result = await resolvePinnedReferenceCorpora(
      {} as IDE,
      [corpus],
    );
    expect(result.ready).toEqual([]);
    expect(result.skipped).toEqual([
      { name: corpus.name, reason: "inspection_unavailable" },
    ]);
  });

  it("rejects duplicate corpus names and duplicate pinned checkout identities", async () => {
    const sameName = await resolvePinnedReferenceCorpora(
      createIde(),
      [corpus, { ...corpus, name: "akho BACKEND" }],
    );
    expect(sameName.ready).toHaveLength(1);
    expect(sameName.skipped).toEqual([
      { name: "akho BACKEND", reason: "duplicate_corpus" },
    ]);

    const sameIdentity = await resolvePinnedReferenceCorpora(
      createIde(),
      [
        corpus,
        {
          ...corpus,
          name: "Same checkout",
        },
      ],
    );
    expect(sameIdentity.ready).toHaveLength(1);
    expect(sameIdentity.skipped).toEqual([
      { name: "Same checkout", reason: "duplicate_corpus" },
    ]);
  });

  it("caps configured repositories and never executes remote update commands", async () => {
    const ide = createIde();
    const oversized = Array.from({ length: 20 }, (_, index) => ({
      ...corpus,
      name: `corpus-${index}`,
      repositoryUrl: `https://github.com/example/corpus-${index}.git`,
      localPath: `/work/corpus-${index}`,
    }));
    const result = await resolvePinnedReferenceCorpora(ide, oversized);
    expect(result.ready).toHaveLength(16);
    expect(ide.inspectPinnedReferenceRepository).toHaveBeenCalledTimes(16);
  });
});
