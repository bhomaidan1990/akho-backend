import type { ToolExtras } from "../..";
import {
  pinnedCorpusIndexTag,
  referenceIndexDirectory,
  resolvePinnedReferenceCorpora,
} from "../../context/retrieval/referenceCorpora";
import type { ToolImpl } from "./index";

export const refreshReferenceCorpusImpl: ToolImpl = async (
  args,
  extras: ToolExtras,
) => {
  const name =
    args && typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    throw new Error("name must identify one configured reference corpus.");
  }
  const configured = extras.config.experimental?.referenceCorpora ?? [];
  const corpus = configured.find((item) => item.name === name);
  if (!corpus) {
    throw new Error(`No configured reference corpus named "${name}".`);
  }
  if (!extras.codeBaseIndexer) {
    throw new Error("The codebase indexer is unavailable in this runtime.");
  }
  if (extras.config.disableIndexing) {
    throw new Error("Codebase indexing is disabled. Enable it before refreshing references.");
  }

  const before = await resolvePinnedReferenceCorpora(extras.ide, [corpus]);
  const resolved = before.ready[0];
  if (!resolved) {
    const reason = before.skipped[0]?.reason ?? "verification_failed";
    throw new Error(
      `Reference corpus "${name}" was not refreshed because its checkout did not pass pin verification (${reason}).`,
    );
  }

  await extras.codeBaseIndexer.refreshCodebaseIndex(
    [resolved.indexDirectory],
    { [resolved.indexDirectory]: resolved.indexTag },
    {
      localOnly: true,
      requireIdle: true,
      includePaths: resolved.includePaths,
    },
  );
  const state = extras.codeBaseIndexer.currentIndexingState;
  if (state.status === "failed" || state.status === "disabled") {
    throw new Error(
      `Reference corpus indexing did not complete: ${state.desc}`,
    );
  }
  if (state.status === "cancelled") {
    return [
      {
        name: "Reference corpus refresh",
        description: "Manual reference index refresh",
        content: `Refresh of "${name}" was cancelled. No remote update was attempted.`,
      },
    ];
  }

  const after = await resolvePinnedReferenceCorpora(extras.ide, [corpus]);
  if (!after.ready.length) {
    throw new Error(
      `The checkout for "${name}" changed during indexing; retrieval will ignore it until the configured pin is restored and revalidated.`,
    );
  }

  return [
    {
      name: "Reference corpus refresh",
      description: "Manual incremental refresh of a verified local reference",
      content: [
        `Indexed reference corpus: ${resolved.name}`,
        `Repository: ${resolved.repositoryUrl}`,
        `Commit: ${resolved.commit}`,
        `Branch: ${resolved.branch}`,
        `License: ${resolved.license}`,
        "Refresh policy: manual",
        resolved.includePaths?.length
          ? "Allowed paths: " + resolved.includePaths.join(", ")
          : "Allowed paths: entire pinned checkout",
        state.warnings?.length
          ? "Indexing warnings:\n" + state.warnings.join("\n")
          : "",
        "Only local Git metadata and permitted files were read; no clone, fetch, pull, checkout, or remote request was performed.",
      ].join("\n"),
    },
  ];
};

export const cancelReferenceCorpusRefreshImpl: ToolImpl = async (
  args,
  extras: ToolExtras,
) => {
  const name =
    args && typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    throw new Error("name must identify the configured reference corpus to cancel.");
  }
  const configured = extras.config.experimental?.referenceCorpora ?? [];
  const corpus = configured.find((item) => item.name === name);
  if (!corpus) {
    throw new Error(`No configured reference corpus named "${name}".`);
  }
  if (!extras.codeBaseIndexer) {
    throw new Error("The codebase indexer is unavailable in this runtime.");
  }
  const directory = referenceIndexDirectory(corpus.localPath);
  if (!directory) {
    throw new Error(
      `Cannot cancel "${name}" because its configured local path is not absolute and safe.`,
    );
  }
  const indexTag = pinnedCorpusIndexTag(corpus.commit, corpus.includePaths);
  if (!indexTag) {
    throw new Error(
      `Cannot cancel "${name}" because its configured commit or include-path scope is invalid.`,
    );
  }
  const cancelled = extras.codeBaseIndexer.cancelCodebaseIndexRefresh(
    [directory],
    { [directory]: indexTag },
  );
  return [
    {
      name: "Reference corpus refresh cancellation",
      description: "Cancel only the named pinned reference index operation",
      content: cancelled
        ? `Cancellation requested for reference corpus "${name}". Other workspace indexing operations are not targeted.`
        : `No active or queued indexing operation matches reference corpus "${name}".`,
    },
  ];
};
