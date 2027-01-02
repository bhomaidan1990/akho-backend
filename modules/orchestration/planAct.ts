import { assertValidTaskGraph } from "./graph";
import type { AgentTask } from "./types";

export interface ParsedPlan {
  title: string;
  tasks: AgentTask[];
}

export function parsePlanMarkdown(markdown: string): ParsedPlan {
  const lines = markdown.split(/\r?\n/);
  const title =
    lines
      .find((line) => line.startsWith("# "))
      ?.slice(2)
      .trim() ?? "Plan";
  const tasks: AgentTask[] = [];
  for (const line of lines) {
    const match = line.match(/^- \[[ xX]\]\s+(.+)$/);
    if (!match) continue;
    const text = match[1].trim();
    const depMatch = text.match(/\(depends:\s*([^)]+)\)\s*$/i);
    const dependencies = depMatch
      ? depMatch[1]
          .split(",")
          .map((dep) => dep.trim())
          .filter(Boolean)
      : [];
    const clean = depMatch ? text.slice(0, depMatch.index).trim() : text;
    const idMatch = clean.match(/^([A-Za-z0-9_-]+):\s+(.+)$/);
    const id = idMatch ? idMatch[1] : `task-${tasks.length + 1}`;
    const taskTitle = idMatch ? idMatch[2].trim() : clean;
    tasks.push({
      id,
      title: taskTitle,
      prompt: taskTitle,
      dependencies,
      acceptanceCriteria: [],
      requiredCapabilities: [],
    });
  }
  if (tasks.length === 0) throw new Error("Plan markdown contains no tasks");
  assertValidTaskGraph(tasks);
  return { title, tasks };
}
