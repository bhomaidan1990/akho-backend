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
  wouldLikeTo: "cancel the active codebase indexing operation",
  isCurrently: "cancelling codebase indexing",
  hasAlready: "cancelled codebase indexing",
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.CancelReferenceCorpusRefresh,
    description:
      "Cancel the currently active codebase indexing operation, including a manual pinned-reference refresh.",
    parameters: {
      type: "object",
      required: [],
      properties: {},
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "StopIcon",
};
