import { createHash } from "crypto";
import * as path from "path";

import type { IDE, PinnedReferenceCorpusConfig } from "../../";
import { localPathToUri } from "../../util/pathToUri";

const MAX_PINNED_CORPORA = 16;
const MAX_PINNED_INCLUDE_PATHS = 16;

export interface ResolvedPinnedReferenceCorpus {
  name: string;
  repositoryUrl: string;
  localPath: string;
  indexDirectory: string;
  /** Root-relative directory allowlist; entries are normalized without trailing separators. */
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
  | "inspection_unavailable"
  | "inspection_failed"
  | "duplicate_corpus";

export interface PinnedReferenceCorpusResolution {
  ready: ResolvedPinnedReferenceCorpus[];
  skipped: Array<{ name: string; reason: PinnedReferenceCorpusSkipReason }>;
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
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_PINNED_INCLUDE_PATHS
  ) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !/[\\/]$/.test(raw.trim())) {
      return undefined;
    }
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
  const unique = [...new Set(normalized)].sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  );
  // A parent directory already covers all of its descendants.
  const minimal = unique.filter(
    (candidate, index) =>
      !unique
        .slice(0, index)
        .some((parent) => candidate.startsWith(parent + "/")),
  );
  return minimal.sort((left, right) => left.localeCompare(right));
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
  if (!ide.inspectPinnedReferenceRepository) {
    return skip("inspection_unavailable");
  }
  let metadata;
  try {
    metadata = await ide.inspectPinnedReferenceRepository(
      localPathToUri(localPath),
    );
  } catch {
    // Includes an explicit user denial of the external read-only root.
    return skip("inspection_failed");
  }
  if (path.resolve(metadata.rootPath) !== localPath) {
    return skip("not_a_repository");
  }
  const actualRemote = normalizedRepositoryUrl(metadata.origin);
  if (!actualRemote || actualRemote !== expectedRemote) {
    return skip("wrong_repository_origin");
  }
  if (metadata.commit.toLowerCase() !== configured.commit.toLowerCase()) {
    return skip("wrong_commit");
  }
  if (metadata.status) return skip("dirty_working_tree");

  return {
    ready: {
      name,
      repositoryUrl: configured.repositoryUrl,
      localPath,
      indexDirectory: localPathToUri(localPath),
      ...(includePaths ? { includePaths } : {}),
      commit: metadata.commit.toLowerCase(),
      license: cleanLabel(configured.license, 80)!,
      branch: metadata.branch || "DETACHED",
      indexTag: pinnedCorpusIndexTag(
        metadata.commit,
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

  const seenNames = new Set<string>();
  const seenIdentities = new Set<string>();
  for (const corpus of configured.slice(0, MAX_PINNED_CORPORA)) {
    const normalizedName = cleanLabel(corpus?.name, 80)?.toLowerCase();
    if (normalizedName && seenNames.has(normalizedName)) {
      skipped.push({
        name: cleanLabel(corpus?.name, 80) ?? "unnamed reference",
        reason: "duplicate_corpus",
      });
      continue;
    }
    if (normalizedName) seenNames.add(normalizedName);

    const result = await resolveOne(ide, corpus);
    if ("ready" in result) {
      const identity = result.ready.indexDirectory + "@" + result.ready.indexTag;
      if (seenIdentities.has(identity)) {
        skipped.push({ name: result.ready.name, reason: "duplicate_corpus" });
        continue;
      }
      seenIdentities.add(identity);
      ready.push(result.ready);
    } else {
      skipped.push(result.skipped);
    }
  }

  return { ready, skipped };
}
