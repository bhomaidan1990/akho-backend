import type { AgentTask } from "./types";

export interface GraphValidation {
  valid: boolean;
  errors: string[];
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function validateTaskGraph(tasks: AgentTask[]): GraphValidation {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task || typeof task.id !== "string" || !ID_PATTERN.test(task.id)) {
      errors.push(`malformed task id: ${String(task?.id)}`);
      continue;
    }
    if (ids.has(task.id)) errors.push(`duplicate task id: ${task.id}`);
    ids.add(task.id);
    if (!Array.isArray(task.dependencies)) {
      errors.push(`malformed dependencies for task: ${task.id}`);
      continue;
    }
    const seen = new Set<string>();
    for (const dep of task.dependencies) {
      if (typeof dep !== "string" || !ID_PATTERN.test(dep))
        errors.push(`malformed dependency ${String(dep)} on task ${task.id}`);
      else if (dep === task.id)
        errors.push(`self dependency on task: ${task.id}`);
      else if (seen.has(dep))
        errors.push(`duplicate dependency ${dep} on task ${task.id}`);
      seen.add(dep);
    }
  }
  for (const task of tasks) {
    if (!Array.isArray(task?.dependencies)) continue;
    for (const dep of task.dependencies) {
      if (typeof dep === "string" && ID_PATTERN.test(dep) && !ids.has(dep))
        errors.push(`missing dependency ${dep} on task ${task.id}`);
    }
  }
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, path: string[]): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      errors.push(`dependency cycle: ${[...path, id].join(" -> ")}`);
      return;
    }
    visiting.add(id);
    for (const dep of byId.get(id)?.dependencies ?? []) {
      if (byId.has(dep)) visit(dep, [...path, id]);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) if (byId.has(task.id)) visit(task.id, []);
  return { valid: errors.length === 0, errors };
}

export function assertValidTaskGraph(tasks: AgentTask[]): void {
  const { valid, errors } = validateTaskGraph(tasks);
  if (!valid) throw new Error(`Invalid task graph: ${errors.join("; ")}`);
}
