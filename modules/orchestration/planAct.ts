import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

import { assertValidTaskGraph } from "./graph";
import { blockedTaskIds, readyTaskIds } from "./scheduling";
import { transitionExecution } from "./transitions";
import type {
  AgentExecutor,
  AgentResult,
  AgentTask,
  ExecutionStatus,
} from "./types";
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
  assertValidTaskGraph(tasks);
  return { title, tasks };
}

export interface PlanTaskState {
  status: ExecutionStatus;
  attemptId: string;
  result?: AgentResult;
  startedAt?: string;
  updatedAt: string;
}

export interface PlanRunState {
  runId: string;
  planVersion: number;
  planHash: string;
  tasks: Record<string, PlanTaskState>;
  results: Record<string, AgentResult>;
}

export interface PlanActInput {
  markdown: string;
  runId: string;
  planVersion: number;
  stateDir: string;
  executor: AgentExecutor;
  maxParallel?: number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

export interface PlanActResult {
  runId: string;
  planVersion: number;
  status: "completed" | "blocked" | "failed";
  results: AgentResult[];
  duplicate: boolean;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function assertValidId(kind: string, value: string): void {
  if (!ID_PATTERN.test(value))
    throw new Error(`Invalid ${kind}: ${JSON.stringify(value)}`);
}

function containedPath(stateDir: string, fileName: string): string {
  const root = resolve(stateDir);
  const path = resolve(root, fileName);
  if (path !== root && !path.startsWith(root + sep))
    throw new Error(`Path escapes state directory: ${fileName}`);
  return path;
}

function statePath(stateDir: string, runId: string): string {
  assertValidId("runId", runId);
  return containedPath(stateDir, `${runId}.json`);
}

function atomicWrite(path: string, content: string): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const dirFd = openSync(resolve(path, ".."), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function loadState(stateDir: string, runId: string): PlanRunState | undefined {
  const path = statePath(stateDir, runId);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as PlanRunState;
  if (parsed.runId !== runId || typeof parsed.planHash !== "string")
    throw new Error(`Corrupt plan run state for run ${runId}`);
  parsed.tasks ??= {};
  parsed.results ??= {};
  return parsed;
}

function saveState(stateDir: string, state: PlanRunState): void {
  mkdirSync(stateDir, { recursive: true });
  atomicWrite(
    statePath(stateDir, state.runId),
    JSON.stringify(state, null, 2) + "\n",
  );
}

async function acquireRunLock(
  input: PlanActInput,
): Promise<{ release: () => void; assertOwned: () => void; waited: boolean }> {
  const lockPath = containedPath(input.stateDir, `${input.runId}.lock`);
  const deadline = Date.now() + (input.lockTimeoutMs ?? 30_000);
  const staleMs = input.staleLockMs ?? 120_000;
  const token = `${process.pid}:${randomUUID()}`;
  let waited = false;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, token + "\n");
      fsyncSync(fd);
      closeSync(fd);
      const heartbeat = setInterval(
        () => {
          try {
            if (readFileSync(lockPath, "utf8").trim() === token) {
              const now = new Date();
              utimesSync(lockPath, now, now);
            }
          } catch {}
        },
        Math.max(10, Math.floor(staleMs / 3)),
      );
      heartbeat.unref?.();
      return {
        waited,
        assertOwned: () => {
          let owner = "";
          try {
            owner = readFileSync(lockPath, "utf8").trim();
          } catch {}
          if (owner !== token)
            throw new Error(
              `Plan run ${input.runId} lock ownership lost; refusing to persist`,
            );
        },
        release: () => {
          clearInterval(heartbeat);
          try {
            if (readFileSync(lockPath, "utf8").trim() === token)
              rmSync(lockPath, { force: true });
          } catch {}
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      waited = true;
      try {
        const observed = readFileSync(lockPath, "utf8");
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          const stalePath = `${lockPath}.stale-${randomUUID()}`;
          renameSync(lockPath, stalePath);
          if (readFileSync(stalePath, "utf8") !== observed) {
            try {
              renameSync(stalePath, lockPath);
            } catch {}
            continue;
          }
          rmSync(stalePath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline)
        throw new Error(`Plan run ${input.runId} is already claimed`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
  }
}

function setTaskStatus(
  state: PlanRunState,
  taskId: string,
  status: ExecutionStatus,
  result?: AgentResult,
): void {
  assertValidId("taskId", taskId);
  const current = state.tasks[taskId];
  if (current && current.status !== status)
    transitionExecution(current.status, status);
  state.tasks[taskId] = {
    status,
    attemptId: current?.attemptId ?? `${state.runId}:${taskId}:1`,
    startedAt:
      status === "running" ? new Date().toISOString() : current?.startedAt,
    updatedAt: new Date().toISOString(),
    result: result ?? current?.result,
  };
  if (result) state.results[taskId] = result;
}

export async function executePlanAct(
  input: PlanActInput,
): Promise<PlanActResult> {
  assertValidId("runId", input.runId);
  const plan = parsePlanMarkdown(input.markdown);
  for (const task of plan.tasks) assertValidId("taskId", task.id);
  const planHash = createHash("sha256").update(input.markdown).digest("hex");
  mkdirSync(input.stateDir, { recursive: true });
  const lock = await acquireRunLock(input);
  try {
    const existing = loadState(input.stateDir, input.runId);
    if (existing) {
      if (existing.planVersion !== input.planVersion)
        throw new Error(
          `Plan version mismatch for run ${input.runId}: stored ${existing.planVersion}, got ${input.planVersion}`,
        );
      if (existing.planHash !== planHash)
        throw new Error(`Plan hash mismatch for run ${input.runId}`);
    }
    lock.assertOwned();
    atomicWrite(containedPath(input.stateDir, "PLAN.md"), input.markdown);
    const state: PlanRunState = existing ?? {
      runId: input.runId,
      planVersion: input.planVersion,
      planHash,
      tasks: {},
      results: {},
    };
    let recovered = false;
    for (const task of plan.tasks) {
      const taskState = state.tasks[task.id];
      if (!taskState) {
        if (state.results[task.id]) {
          setTaskStatus(
            state,
            task.id,
            state.results[task.id].status,
            state.results[task.id],
          );
        } else {
          setTaskStatus(state, task.id, "pending");
        }
      } else if (
        taskState.status === "running" ||
        taskState.status === "verifying" ||
        taskState.status === "unknown"
      ) {
        const result: AgentResult = {
          taskId: task.id,
          attemptId: taskState.attemptId,
          status: "blocked",
          evidence: [],
          blockers: [
            "task started but its outcome was not persisted; not re-executed without evidence",
          ],
        };
        if (taskState.status !== "unknown")
          setTaskStatus(state, task.id, "unknown");
        setTaskStatus(state, task.id, "blocked", result);
        recovered = true;
      }
    }
    lock.assertOwned();
    saveState(input.stateDir, state);
    const duplicate =
      Boolean(existing) &&
      !recovered &&
      plan.tasks.every((task) =>
        ["completed", "blocked", "failed", "cancelled"].includes(
          state.tasks[task.id]?.status ?? "",
        ),
      );
    if (duplicate) {
      return finish(input, plan.tasks, state, true);
    }

    const completed = new Set(
      plan.tasks
        .filter((task) => state.tasks[task.id]?.status === "completed")
        .map((task) => task.id),
    );
    const failed = new Set(
      plan.tasks
        .filter((task) =>
          ["blocked", "failed", "cancelled"].includes(
            state.tasks[task.id]?.status ?? "",
          ),
        )
        .map((task) => task.id),
    );
    const started = new Set([...completed, ...failed]);
    const maxParallel = Math.max(1, input.maxParallel ?? 1);

    while (completed.size + failed.size < plan.tasks.length) {
      const ready = readyTaskIds(plan.tasks, completed, started).slice(
        0,
        maxParallel,
      );
      if (ready.length === 0) {
        for (const id of blockedTaskIds(
          plan.tasks,
          failed,
          new Set([...completed, ...failed]),
        )) {
          if (started.has(id)) continue;
          const result: AgentResult = {
            taskId: id,
            attemptId: `${input.runId}:${id}:1`,
            status: "blocked",
            evidence: [],
            blockers: ["dependency failed or blocked"],
          };
          setTaskStatus(state, id, "blocked", result);
          failed.add(id);
          started.add(id);
        }
        lock.assertOwned();
        saveState(input.stateDir, state);
        break;
      }
      for (const id of ready) {
        setTaskStatus(state, id, "running");
        started.add(id);
      }
      lock.assertOwned();
      saveState(input.stateDir, state);
      await Promise.all(
        ready.map(async (id) => {
          const task = plan.tasks.find((candidate) => candidate.id === id)!;
          const attemptId = `${input.runId}:${id}:1`;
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
          let result: AgentResult;
          try {
            result = await input.executor.execute(contextTask, {
              runId: input.runId,
              planVersion: input.planVersion,
              attemptId,
              attempt: 1,
            });
          } catch (error) {
            result = {
              taskId: id,
              attemptId,
              status: "failed",
              evidence: [],
              blockers: [
                error instanceof Error ? error.message : String(error),
              ],
            };
          }
          setTaskStatus(state, id, "verifying");
          lock.assertOwned();
          saveState(input.stateDir, state);
          const verification = verifyAgentResult(result, {
            taskId: id,
            attemptId,
          });
          const finalResult: AgentResult = verification.accepted
            ? result
            : {
                ...result,
                taskId: id,
                attemptId,
                status: "blocked",
                blockers: [...result.blockers, verification.reason],
              };
          const terminal: ExecutionStatus =
            finalResult.status === "completed"
              ? "completed"
              : finalResult.status === "failed"
                ? "failed"
                : "blocked";
          setTaskStatus(state, id, terminal, {
            ...finalResult,
            status: terminal,
          });
          if (terminal === "completed") completed.add(id);
          else failed.add(id);
          lock.assertOwned();
          saveState(input.stateDir, state);
        }),
      );
    }
    return finish(input, plan.tasks, state, lock.waited && Boolean(existing));
  } finally {
    lock.release();
  }
}

function finish(
  input: PlanActInput,
  tasks: AgentTask[],
  state: PlanRunState,
  duplicate: boolean,
): PlanActResult {
  const results = tasks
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
