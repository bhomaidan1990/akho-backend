import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const spawnAgentTaskTool: Tool = {
  type: "function",
  displayTitle: "Spawn Agent Task",
  wouldLikeTo: "spawn a native read-only agent task",
  isCurrently: "running a native agent task",
  hasAlready: "spawned a native agent task",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.SpawnAgentTask,
    description:
      "Native Akho replacement for the local-swarm-mcp spawn_agent_task tool, which stays withheld because local-swarm-mcp is a bounded execution engine. Spawns one native read-only research worker through the same capacity-queued delegate_research engine, with isolated context and typed evidence. It cannot edit files, run commands, browse, or delegate further. For implementation work use delegate_write, which carries the isolated worktree and human Apply contract. Give a self-contained prompt naming exact files, symbols, or checks and the evidence to return.",
    parameters: {
      type: "object",
      required: ["title", "prompt"],
      properties: {
        title: { type: "string", description: "Short worker title." },
        prompt: {
          type: "string",
          description:
            "Self-contained task with exact files, symbols, or checks.",
        },
        execution: {
          type: "string",
          enum: ["research"],
          description:
            "Only research runs here. Write work must use delegate_write.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "MagnifyingGlassIcon",
};
