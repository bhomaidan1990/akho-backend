import { assertValidTaskGraph } from "./graph";
import type { AgentTask } from "./types";

export function readyTaskIds(
  tasks: AgentTask[],
  completed: ReadonlySet<string>,
  started: ReadonlySet<string>,
): string[] {
  assertValidTaskGraph(tasks);
  return tasks
    .filter((task) => !started.has(task.id) && !completed.has(task.id))
    .filter((task) => task.dependencies.every((dep) => completed.has(dep)))
    .map((task) => task.id);
}

export function blockedTaskIds(
  tasks: AgentTask[],
  failed: ReadonlySet<string>,
  terminal: ReadonlySet<string> = new Set(),
): string[] {
  assertValidTaskGraph(tasks);
  const blocked = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (failed.has(task.id) || terminal.has(task.id) || blocked.has(task.id))
        continue;
      if (
        task.dependencies.some((dep) => failed.has(dep) || blocked.has(dep))
      ) {
        blocked.add(task.id);
        changed = true;
      }
    }
  }
  return tasks.filter((task) => blocked.has(task.id)).map((task) => task.id);
}
