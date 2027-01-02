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
  const subprocess = vi.fn(async (command: string) => {
    if (command.includes("--show-toplevel")) {
      return [overrides.root ?? "/work/akho-backend", ""] as [string, string];
    }
    if (command.endsWith("rev-parse HEAD")) {
      return [overrides.head ?? commit, ""] as [string, string];
    }
    if (command.includes("remote get-url")) {
      return [
        overrides.remote ?? "https://github.com/example/akho-backend.git",
        "",
      ] as [string, string];
    }
    if (command.includes("status --porcelain")) {
      return [overrides.status ?? "", ""] as [string, string];
    }
    if (command.includes("branch --show-current")) {
      return [overrides.branch ?? "devel", ""] as [string, string];
    }
    return ["", "unsupported command"];
  });
  return { subprocess } as unknown as IDE & { subprocess: typeof subprocess };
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
          indexTag: expect.stringMatching(new RegExp("^ref-[a-f0-9]{12}-" + commit + "-[a-f0-9]{12}$")),
        },
      ],
      skipped: [],
    });
    expect(ide.subprocess).toHaveBeenCalledTimes(5);
    expect(ide.subprocess).not.toHaveBeenCalledWith(
      expect.stringMatching(/fetch|pull|clone|checkout/),
      expect.anything(),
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
          includePaths: ["src/vision/", "docs", "src/vision"],
        },
      ],
    );
    expect(result.ready[0].includePaths).toEqual(["docs", "src/vision"]);
    expect(result.ready[0].indexTag).toMatch(
      new RegExp("^ref-[a-f0-9]{12}-" + commit + "-[a-f0-9]{12}$"),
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
    expect(ide.subprocess).not.toHaveBeenCalled();
  });

  it("fails closed when git verification times out or returns an error", async () => {
    const timeoutIde = {
      subprocess: vi.fn(() => new Promise<[string, string]>(() => {})),
    } as unknown as IDE;
    const timeout = await resolvePinnedReferenceCorpora(timeoutIde, [corpus]);
    expect(timeout.ready).toEqual([]);
    expect(timeout.skipped[0].reason).toBe("verification_timeout");

    const broken = createIde();
    vi.mocked(broken.subprocess).mockResolvedValue(["", "fatal: not a git repository"]);
    const failed = await resolvePinnedReferenceCorpora(broken, [corpus]);
    expect(failed.ready).toEqual([]);
    expect(failed.skipped[0].reason).toBe("not_a_repository");
  });

  it("caps configured repositories and never executes remote update commands", async () => {
    const ide = createIde();
    const oversized = Array.from({ length: 20 }, (_, index) => ({
      ...corpus,
      name: `corpus-${index}`,
    }));
    const result = await resolvePinnedReferenceCorpora(ide, oversized);
    expect(result.ready).toHaveLength(16);
    expect(ide.subprocess).toHaveBeenCalledTimes(16 * 5);
  });
});
