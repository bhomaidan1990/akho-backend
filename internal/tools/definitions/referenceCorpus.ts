import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const refreshReferenceCorpusTool: Tool = {
  type: "function",
  displayTitle: "Refresh Reference Corpus",
  wouldLikeTo: 'refresh the pinned reference corpus "{{{ name }}}"',
  isCurrently: 'refreshing the pinned reference corpus "{{{ name }}}"',
  hasAlready: 'refreshed the pinned reference corpus "{{{ name }}}"',
  readonly: false,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RefreshReferenceCorpus,
    description:
      "Manually incrementally index one explicitly configured reference repository. It requires a clean local checkout at the exact configured HTTPS origin and commit. It never clones, fetches, pulls, checks out, or updates a remote. The configured license and source identity are retained in retrieval metadata.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Exact name of one configured reference corpus.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "ArrowPathIcon",
};

export const cancelReferenceCorpusRefreshTool: Tool = {
  type: "function",
  displayTitle: "Cancel Reference Indexing",
  wouldLikeTo: 'cancel the reference corpus refresh for "{{{ name }}}"',
  isCurrently: 'cancelling the reference corpus refresh for "{{{ name }}}"',
  hasAlready: 'cancelled the reference corpus refresh for "{{{ name }}}"',
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.CancelReferenceCorpusRefresh,
    description:
      "Cancel only an active or queued indexing operation for one named, configured pinned reference corpus. This does not cancel unrelated workspace indexing.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Exact name of the configured reference corpus.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "StopIcon",
};
