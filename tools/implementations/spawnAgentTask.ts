import { ToolImpl } from ".";
import { delegateResearchImpl } from "./delegateResearch";

export interface SpawnAgentTaskArgs {
  title?: unknown;
  prompt?: unknown;
  execution?: unknown;
}

export function normalizeSpawnAgentTask(args: SpawnAgentTaskArgs): {
  tasks: [{ title: string; prompt: string }];
} {
  const title = typeof args?.title === "string" ? args.title.trim() : "";
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
  if (!title) throw new Error("spawn_agent_task requires a non-empty title");
  if (!prompt) throw new Error("spawn_agent_task requires a non-empty prompt");
  if (title.length > 200) throw new Error("spawn_agent_task title is too long");
  if (prompt.length > 20000)
    throw new Error("spawn_agent_task prompt is too long");
  if (args.execution !== undefined && args.execution !== "research") {
    throw new Error(
      "spawn_agent_task runs native read-only research only. Use delegate_write for implementation work, it carries the isolated worktree and human Apply contract.",
    );
  }
  return { tasks: [{ title, prompt }] };
}

export function createSpawnAgentTaskImpl(runner: ToolImpl): ToolImpl {
  return async (args, extras) =>
    runner(normalizeSpawnAgentTask(args ?? {}), extras);
}

export const spawnAgentTaskImpl: ToolImpl =
  createSpawnAgentTaskImpl(delegateResearchImpl);
