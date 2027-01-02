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
  let current: AgentTask | undefined;
  for (const line of lines) {
    const match = line.match(/^- \[([ xX])\]\s+(.+)$/);
    if (!match) {
      const detail = line.match(
        /^\s+-\s+(acceptance|capabilities|kind|context|vision):\s*(.+)$/i,
      );
      if (detail && current) {
        const value = detail[2].trim();
        switch (detail[1].toLowerCase()) {
          case "acceptance":
            current.acceptanceCriteria.push(
              ...value
                .split(";")
                .map((item) => item.trim())
                .filter(Boolean),
            );
            break;
          case "capabilities":
            current.requiredCapabilities.push(
              ...value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            );
            break;
          case "kind":
            if (value !== "read" && value !== "write") {
              throw new Error(`invalid task kind for ${current.id}: ${value}`);
            }
            current.kind = value;
            break;
          case "context":
            current.prompt = `${current.prompt}\n${value}`;
            break;
          case "vision":
            current.requiresVision = value.toLowerCase() === "true";
            break;
        }
      }
      continue;
    }
    const text = match[2].trim();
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
    current = {
      id,
      title: taskTitle,
      prompt: taskTitle,
      dependencies,
      acceptanceCriteria: [],
      requiredCapabilities: [],
      status: match[1].toLowerCase() === "x" ? "completed" : "pending",
    };
    tasks.push(current);
  }
  if (tasks.length === 0) throw new Error("Plan markdown contains no tasks");
  assertValidTaskGraph(tasks);
  return { title, tasks };
}
