import type { AgentTask } from "./types";

export function readyTaskIds(
  tasks: AgentTask[],
  completed: ReadonlySet<string>,
  started: ReadonlySet<string>,
): string[] {
  return tasks
    .filter((task) => !started.has(task.id) && !completed.has(task.id))
    .filter((task) => task.dependencies.every((dep) => completed.has(dep)))
    .map((task) => task.id);
}

export function blockedTaskIds(
  tasks: AgentTask[],
  failed: ReadonlySet<string>,
): string[] {
  return tasks
    .filter((task) => task.dependencies.some((dep) => failed.has(dep)))
    .map((task) => task.id);
}
