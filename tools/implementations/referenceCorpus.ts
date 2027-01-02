import type { ToolExtras } from "../..";
import { resolvePinnedReferenceCorpora } from "../../context/retrieval/referenceCorpora";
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
    { localOnly: true },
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
        "Only local Git metadata and files were read; no clone, fetch, pull, checkout, or remote request was performed.",
      ].join("\\n"),
    },
  ];
};

export const cancelReferenceCorpusRefreshImpl: ToolImpl = async (
  _args,
  extras: ToolExtras,
) => {
  if (!extras.codeBaseIndexer) {
    throw new Error("The codebase indexer is unavailable in this runtime.");
  }
  const cancelled = extras.codeBaseIndexer.cancelCodebaseIndexRefresh();
  return [
    {
      name: "Reference corpus refresh cancellation",
      description: "Cancel the currently active local codebase indexing operation",
      content: cancelled
        ? "Cancellation requested for the active codebase indexing operation."
        : "No codebase indexing operation is currently active.",
    },
  ];
};
