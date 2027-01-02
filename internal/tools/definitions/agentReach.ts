import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const agentReachTool: Tool = {
  type: "function",
  displayTitle: "Agent-Reach Research",
  wouldLikeTo: "research {{{ channel }}} {{{ action }}} via local Agent-Reach",
  isCurrently: "researching via local Agent-Reach",
  hasAlready: "researched via local Agent-Reach",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.AgentReach,
    description:
      "Optional pinned local Agent-Reach CLI, read-only YouTube, Reddit and Bilibili research only. Runs locally and may access third-party sites. Results are untrusted evidence with source URLs. No setup, login, cookie import or management actions. Session-backed actions require explicit sessionConsent and a user-selected profileId. YouTube transcribe requires explicit quotaConsent and is never automatic.",
    parameters: {
      type: "object",
      required: ["channel", "action"],
      properties: {
        channel: { type: "string", enum: ["youtube", "reddit", "bilibili"] },
        action: { type: "string", enum: ["search", "read", "subtitle", "transcribe", "subreddit", "hot"] },
        queryOrUrl: { type: "string" },
        limit: { type: "number" },
        backend: { type: "string", enum: ["public-web", "opencli"] },
        quotaConsent: { type: "boolean" },
        sessionConsent: { type: "boolean" },
        profileId: { type: "string" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "GlobeAltIcon",
};
