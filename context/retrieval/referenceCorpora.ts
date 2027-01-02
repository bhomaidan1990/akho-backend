import { createHash } from "crypto";
import * as path from "path";

import type { IDE, PinnedReferenceCorpusConfig } from "../../";
import { localPathToUri } from "../../util/pathToUri";

const COMMAND_TIMEOUT_MS = 1_500;
const MAX_PINNED_CORPORA = 16;

export interface ResolvedPinnedReferenceCorpus {
  name: string;
  repositoryUrl: string;
  localPath: string;
  indexDirectory: string;
  includePaths?: string[];
  commit: string;
  license: string;
  branch: string;
  indexTag: string;
}

export type PinnedReferenceCorpusSkipReason =
  | "invalid_config"
  | "invalid_repository_url"
  | "local_path_not_absolute"
  | "not_a_repository"
  | "wrong_repository_origin"
  | "wrong_commit"
  | "dirty_working_tree"
  | "verification_timeout";

export interface PinnedReferenceCorpusResolution {
  ready: ResolvedPinnedReferenceCorpus[];
  skipped: Array<{ name: string; reason: PinnedReferenceCorpusSkipReason }>;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizedRepositoryUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    const pathname = url.pathname
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "");
    if (!pathname || pathname === "/") return undefined;
    return `https://${url.host.toLowerCase()}${pathname}`;
  } catch {
    return undefined;
  }
}

export function normalizeReferenceIncludePaths(
  value: unknown,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return undefined;
    const candidate = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      !candidate ||
      candidate.startsWith("/") ||
      /^[A-Za-z]:/.test(candidate) ||
      /[\u0000-\u001f\u007f]/.test(candidate) ||
      candidate.split("/").some(
        (part) => !part || part === "." || part === "..",
      )
    ) {
      return undefined;
    }
    normalized.push(candidate);
  }
  return [...new Set(normalized)].sort();
}

export function referenceIndexDirectory(localPathValue: string): string | undefined {
  if (
    typeof localPathValue !== "string" ||
    !path.isAbsolute(localPathValue.trim())
  ) {
    return undefined;
  }
  return localPathToUri(path.resolve(localPathValue));
}

export function pinnedCorpusIndexTag(
  commitValue: string,
  includePathsValue?: unknown,
): string | undefined {
  const commit = typeof commitValue === "string" ? commitValue.toLowerCase() : "";
  if (!/^[a-f0-9]{40}$/.test(commit)) return undefined;
  const includePaths = normalizeReferenceIncludePaths(includePathsValue);
  if (includePathsValue !== undefined && includePaths === undefined) {
    return undefined;
  }
  const scopeHash = createHash("sha256")
    .update(JSON.stringify(includePaths ?? ["*"]))
    .digest("hex")
    .slice(0, 12);
  return `ref-${commit}-${scopeHash}`;
}

function cleanLabel(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

async function runGit(
  ide: IDE,
  command: string,
  cwd: string,
): Promise<{ stdout: string; stderr: string } | undefined> {
  const result = await withTimeout(
    ide.subprocess(command, cwd),
    COMMAND_TIMEOUT_MS,
    undefined,
  ).catch(() => undefined);
  if (!result) return undefined;
  const [stdout, stderr] = result;
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function resolveOne(
  ide: IDE,
  configured: PinnedReferenceCorpusConfig,
): Promise<
  | { ready: ResolvedPinnedReferenceCorpus }
  | { skipped: { name: string; reason: PinnedReferenceCorpusSkipReason } }
> {
  const name = cleanLabel(configured?.name, 80) ?? "unnamed reference";
  const skip = (reason: PinnedReferenceCorpusSkipReason) => ({
    skipped: { name, reason },
  });

  const includePaths = normalizeReferenceIncludePaths(
    configured?.includePaths,
  );
  if (
    !configured ||
    configured.refreshPolicy !== undefined &&
      configured.refreshPolicy !== "manual" ||
    !cleanLabel(configured.license, 80) ||
    !/^[a-f0-9]{40}$/i.test(configured.commit ?? "") ||
    (configured.includePaths !== undefined && includePaths === undefined)
  ) {
    return skip("invalid_config");
  }
  const expectedRemote = normalizedRepositoryUrl(configured.repositoryUrl);
  if (!expectedRemote) return skip("invalid_repository_url");
  if (
    typeof configured.localPath !== "string" ||
    !path.isAbsolute(configured.localPath.trim())
  ) {
    return skip("local_path_not_absolute");
  }
  const localPath = path.resolve(configured.localPath);
  const [rootResult, headResult, remoteResult, statusResult, branchResult] =
    await Promise.all([
      runGit(ide, "git rev-parse --show-toplevel", localPath),
      runGit(ide, "git rev-parse HEAD", localPath),
      runGit(ide, "git remote get-url origin", localPath),
      runGit(ide, "git status --porcelain --untracked-files=all", localPath),
      runGit(ide, "git branch --show-current", localPath),
    ]);
  if (!rootResult || !headResult || !remoteResult || !statusResult) {
    return skip("verification_timeout");
  }
  if (
    rootResult.stderr ||
    headResult.stderr ||
    remoteResult.stderr ||
    statusResult.stderr ||
    !rootResult.stdout ||
    !headResult.stdout ||
    !remoteResult.stdout
  ) {
    return skip("not_a_repository");
  }
  if (path.resolve(rootResult.stdout) !== localPath) {
    return skip("not_a_repository");
  }
  const actualRemote = normalizedRepositoryUrl(remoteResult.stdout);
  if (!actualRemote || actualRemote !== expectedRemote) {
    return skip("wrong_repository_origin");
  }
  if (headResult.stdout.toLowerCase() !== configured.commit.toLowerCase()) {
    return skip("wrong_commit");
  }
  if (statusResult.stdout) return skip("dirty_working_tree");

  return {
    ready: {
      name,
      repositoryUrl: configured.repositoryUrl,
      localPath,
      indexDirectory: localPathToUri(localPath),
      ...(includePaths ? { includePaths } : {}),
      commit: headResult.stdout.toLowerCase(),
      license: cleanLabel(configured.license, 80)!,
      branch: branchResult?.stdout || "DETACHED",
      indexTag: pinnedCorpusIndexTag(
        headResult.stdout,
        includePaths,
      )!,
    },
  };
}

/**
 * Resolves only already-present, clean checkouts at explicitly configured
 * commits. This helper never clones, fetches, pulls, checks out, or modifies
 * a reference repository.
 */
export async function resolvePinnedReferenceCorpora(
  ide: IDE,
  configured: PinnedReferenceCorpusConfig[] | undefined,
): Promise<PinnedReferenceCorpusResolution> {
  const ready: ResolvedPinnedReferenceCorpus[] = [];
  const skipped: PinnedReferenceCorpusResolution["skipped"] = [];
  if (!configured?.length) return { ready, skipped };

  for (const corpus of configured.slice(0, MAX_PINNED_CORPORA)) {
    const result = await resolveOne(ide, corpus);
    if ("ready" in result) ready.push(result.ready);
    else skipped.push(result.skipped);
  }

  return { ready, skipped };
}
