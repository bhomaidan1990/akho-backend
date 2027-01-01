import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { blockedTaskIds, readyTaskIds } from "./scheduling";
import type { AgentExecutor, AgentResult, AgentTask } from "./types";
import { verifyAgentResult } from "./verification";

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
  return { title, tasks };
}

export interface PlanRunState {
  runId: string;
  planVersion: number;
  results: Record<string, AgentResult>;
}

export interface PlanActInput {
  markdown: string;
  runId: string;
  planVersion: number;
  stateDir: string;
  executor: AgentExecutor;
  maxParallel?: number;
}

export interface PlanActResult {
  runId: string;
  planVersion: number;
  status: "completed" | "blocked" | "failed";
  results: AgentResult[];
  duplicate: boolean;
}

function statePath(stateDir: string, runId: string): string {
  return join(stateDir, `${runId}.json`);
}

function loadState(stateDir: string, runId: string): PlanRunState | undefined {
  const path = statePath(stateDir, runId);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PlanRunState;
  } catch {
    return undefined;
  }
}

function saveState(stateDir: string, state: PlanRunState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    statePath(stateDir, state.runId),
    JSON.stringify(state, null, 2) + "\n",
  );
}

export async function executePlanAct(
  input: PlanActInput,
): Promise<PlanActResult> {
  const plan = parsePlanMarkdown(input.markdown);
  mkdirSync(input.stateDir, { recursive: true });
  writeFileSync(join(input.stateDir, "PLAN.md"), input.markdown);
  const existing = loadState(input.stateDir, input.runId);
  const duplicate = Boolean(
    existing && existing.planVersion === input.planVersion,
  );
  const state: PlanRunState = duplicate
    ? existing!
    : { runId: input.runId, planVersion: input.planVersion, results: {} };
  const completed = new Set(
    Object.values(state.results)
      .filter((result) => result.status === "completed")
      .map((result) => result.taskId),
  );
  const failed = new Set(
    Object.values(state.results)
      .filter(
        (result) => result.status === "failed" || result.status === "blocked",
      )
      .map((result) => result.taskId),
  );
  const started = new Set(Object.keys(state.results));
  const maxParallel = Math.max(1, input.maxParallel ?? 1);

  while (completed.size + failed.size < plan.tasks.length) {
    const ready = readyTaskIds(plan.tasks, completed, started).slice(
      0,
      maxParallel,
    );
    if (ready.length === 0) {
      for (const id of blockedTaskIds(plan.tasks, failed)) {
        if (state.results[id]) continue;
        state.results[id] = {
          taskId: id,
          attemptId: `${input.runId}:${id}:1`,
          status: "blocked",
          evidence: [],
          blockers: ["dependency failed or blocked"],
        };
        failed.add(id);
        started.add(id);
      }
      saveState(input.stateDir, state);
      break;
    }
    await Promise.all(
      ready.map(async (id) => {
        const task = plan.tasks.find((candidate) => candidate.id === id)!;
        started.add(id);
        const dependencyEvidence = task.dependencies.flatMap(
          (dep) => state.results[dep]?.evidence ?? [],
        );
        const contextTask: AgentTask = {
          ...task,
          prompt:
            dependencyEvidence.length > 0
              ? `${task.prompt}\nDependency evidence: ${dependencyEvidence.join(", ")}`
              : task.prompt,
        };
        const result = await input.executor.execute(contextTask, {
          runId: input.runId,
          planVersion: input.planVersion,
          attemptId: `${input.runId}:${id}:1`,
        });
        const verification = verifyAgentResult(result);
        const finalResult: AgentResult = verification.accepted
          ? result
          : {
              ...result,
              status: "blocked",
              blockers: [...result.blockers, verification.reason],
            };
        state.results[id] = finalResult;
        if (finalResult.status === "completed") completed.add(id);
        else failed.add(id);
        saveState(input.stateDir, state);
      }),
    );
  }

  const results = plan.tasks
    .map((task) => state.results[task.id])
    .filter((result): result is AgentResult => Boolean(result));
  const status = results.every((result) => result.status === "completed")
    ? "completed"
    : results.some((result) => result.status === "failed")
      ? "failed"
      : "blocked";
  return {
    runId: input.runId,
    planVersion: input.planVersion,
    status,
    results,
    duplicate,
  };
}
