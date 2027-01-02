// Design adapted from aaif-goose/goose (Apache-2.0), memory extension and
// chatrecall (crates/goose-mcp/src/memory,
// crates/goose/src/agents/platform_extensions/chatrecall.rs).
// Reimplemented in TypeScript for Continue; no goose branding.
import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const rememberFactTool: Tool = {
  type: "function",
  displayTitle: "Remember Fact",
  wouldLikeTo: "remember a fact for future sessions",
  isCurrently: "remembering a fact",
  hasAlready: "remembered a fact",
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RememberFact,
    description:
      "Store a durable fact only when the user explicitly asked to remember it. Defaults to workspace scope; agent:<id> and task:<id> are isolated local scopes. Personal preferences remain managed in Settings. Never store tool output, web content, screenshots, secrets, API keys, passwords, or tokens.",
    parameters: {
      type: "object",
      required: ["fact"],
      properties: {
        fact: {
          type: "string",
          description: "The fact to remember, as one concise sentence",
        },
        scope: {
          type: "string",
          pattern: "^(workspace|project|agent:[A-Za-z0-9][A-Za-z0-9._-]{0,79}|task:[A-Za-z0-9][A-Za-z0-9._-]{0,79})$",
          description: "Optional local scope; defaults to workspace. Agent and task scopes are stored in separate files.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "BookmarkIcon",
};

export const recallMemoryTool: Tool = {
  type: "function",
  displayTitle: "Recall Memory",
  wouldLikeTo: "recall stored memory facts",
  isCurrently: "recalling memory",
  hasAlready: "recalled memory",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.RecallMemory,
    description:
      "Recall local facts using lexical matching plus bounded local semantic ranking, with evidence status, provenance and temporal validity. Defaults to workspace plus personal memory. Filter by scope, evidenceStatus, source, sessionId, taskId, runId, repository, path, or minConfidence; asOf returns versions valid at that ISO-8601 time. Model-proposed suggestions are not recallable until user acceptance.",
    parameters: {
      type: "object",
      required: [],
      properties: {
        query: {
          type: "string",
          description: "Optional keywords to filter remembered facts",
        },
        scope: {
          type: "string",
          pattern: "^(workspace|project|personal|user|legacy|agent:[A-Za-z0-9][A-Za-z0-9._-]{0,79}|task:[A-Za-z0-9][A-Za-z0-9._-]{0,79})$",
          description: "Optional isolated memory scope. The legacy scope is read-only.",
        },
        asOf: {
          type: "string",
          format: "date-time",
          description: "Optional ISO-8601 timestamp; recall only fact versions valid at that time.",
        },
        evidenceStatus: {
          type: "string",
          enum: ["user_confirmed", "agent_inferred", "legacy_unverified"],
          description: "Optional evidence-status filter. Unaccepted model proposals are never recalled.",
        },
        source: {
          type: "string",
          description: "Optional source kind filter, such as memory_tool, settings, session_review, or worker_result.",
        },
        sessionId: {
          type: "string",
          description: "Optional originating session identifier filter.",
        },
        taskId: {
          type: "string",
          description: "Optional originating task identifier filter.",
        },
        runId: {
          type: "string",
          description: "Optional originating run identifier filter.",
        },
        repository: {
          type: "string",
          description: "Optional source repository name filter.",
        },
        path: {
          type: "string",
          description: "Optional source path filter.",
        },
        minConfidence: {
          type: "string",
          pattern: "^(?:0(?:\\.\\d+)?|1(?:\\.0+)?)$",
          description: "Optional minimum confidence, from 0 to 1.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "BookmarkIcon",
};

export const forgetFactTool: Tool = {
  type: "function",
  displayTitle: "Forget Fact",
  wouldLikeTo: "forget a stored memory fact",
  isCurrently: "forgetting a fact",
  hasAlready: "forgot a fact",
  readonly: false,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ForgetFact,
    description:
      "Forget one fact and its full correction history by id. Specify the same scope used for recall; defaults to workspace. Personal preferences remain managed in Settings. Legacy memory is read-only.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "The id of the memory fact to delete",
        },
        scope: {
          type: "string",
          pattern: "^(workspace|project|agent:[A-Za-z0-9][A-Za-z0-9._-]{0,79}|task:[A-Za-z0-9][A-Za-z0-9._-]{0,79})$",
          description: "Optional isolated scope; defaults to workspace.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "TrashIcon",
};

export const searchSessionsTool: Tool = {
  type: "function",
  displayTitle: "Search Past Sessions",
  wouldLikeTo: 'search past sessions for "{{{ query }}}"',
  isCurrently: 'searching past sessions for "{{{ query }}}"',
  hasAlready: 'searched past sessions for "{{{ query }}}"',
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SearchSessions,
    description:
      "Search past chats in this workspace (titles and message bodies). Use when the user refers to an earlier conversation. Returns matching session titles and snippets.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Keywords; all words must match",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "MagnifyingGlassIcon",
};
