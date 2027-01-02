import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { WorkerJournal } from "../../subagents/journal";
import { productionAgentExecutor } from "./adapter";
import { validateTaskGraph } from "./graph";
import { recoverRuns } from "./recovery";
import { transitionExecution } from "./transitions";

import { blockedTaskIds, readyTaskIds } from "./scheduling";
import type { AgentTask } from "./types";
import { verifyAgentResult } from "./verification";

const task = (id: string, dependencies: string[] = []): AgentTask => ({
  id,
  title: id,
  prompt: id,
  dependencies,
  acceptanceCriteria: [],
  requiredCapabilities: [],
});

describe("orchestration foundation", () => {
  it("scheduler admits only dependency-ready tasks", () => {
    const tasks = [task("a"), task("b", ["a"]), task("c", ["b"])];
    expect(readyTaskIds(tasks, new Set(), new Set())).toEqual(["a"]);
    expect(readyTaskIds(tasks, new Set(["a"]), new Set(["a"]))).toEqual(["b"]);
    expect(blockedTaskIds(tasks, new Set(["a"]))).toEqual(["b", "c"]);
  });

  it("verification rejects completed without evidence or with blockers", () => {
    const base = { taskId: "a", attemptId: "1", status: "completed" as const };
    expect(
      verifyAgentResult({ ...base, evidence: [], blockers: [] }).accepted,
    ).toBe(false);
    expect(
      verifyAgentResult({ ...base, evidence: ["file.ts:1"], blockers: ["x"] })
        .accepted,
    ).toBe(false);
    expect(
      verifyAgentResult({ ...base, evidence: ["file.ts:1"], blockers: [] })
        .accepted,
    ).toBe(true);
  });
});

describe("orchestration review fixes", () => {
  it("graph validation rejects duplicate missing self and cyclic dependencies", () => {
    expect(validateTaskGraph([task("a"), task("a")]).valid).toBe(false);
    expect(validateTaskGraph([task("a", ["missing"])]).errors.join()).toContain(
      "missing dependency",
    );
    expect(validateTaskGraph([task("a", ["a"])]).errors.join()).toContain(
      "self dependency",
    );
    expect(
      validateTaskGraph([task("a", ["b"]), task("b", ["a"])]).errors.join(),
    ).toContain("cycle");
    expect(() =>
      readyTaskIds([task("a", ["b"]), task("b", ["a"])], new Set(), new Set()),
    ).toThrow("Invalid task graph");
  });

  it("blocked propagation reconciles terminal tasks", () => {
    const tasks = [
      task("a"),
      task("b", ["a"]),
      task("c", ["b"]),
      task("d", ["a"]),
    ];
    expect(blockedTaskIds(tasks, new Set(["a"]), new Set(["d"]))).toEqual([
      "b",
      "c",
    ]);
  });

  it("verification rejects task and attempt identity mismatch", () => {
    const result = {
      taskId: "a",
      attemptId: "1",
      status: "completed" as const,
      evidence: ["f:1"],
      blockers: [],
    };
    expect(
      verifyAgentResult(result, { taskId: "b", attemptId: "1" }).accepted,
    ).toBe(false);
    expect(
      verifyAgentResult(result, { taskId: "a", attemptId: "2" }).accepted,
    ).toBe(false);
    expect(
      verifyAgentResult(result, { taskId: "a", attemptId: "1" }).accepted,
    ).toBe(true);
  });

  it("transitions are explicit and terminal states are closed", () => {
    expect(transitionExecution("pending", "running")).toBe("running");
    expect(transitionExecution("running", "verifying")).toBe("verifying");
    expect(() => transitionExecution("completed", "running")).toThrow(
      "Invalid execution transition",
    );
    expect(() => transitionExecution("pending", "completed")).toThrow(
      "Invalid execution transition",
    );
  });

  it("production adapter delegates to the existing subtask runner", async () => {
    const runner = vi.fn(async () => ({
      result: {
        schemaVersion: 1 as const,
        status: "completed" as const,
        summary: "done",
        findings: [
          {
            claim: "x",
            evidence: [{ path: "a.ts", line: 3, observation: "seen" }],
          },
        ],
        filesRead: ["a.ts"],
        blockers: [],
      },
      usage: { inputTokens: 1, outputTokens: 1 },
    }));
    const executor = productionAgentExecutor(runner as never);
    const result = await executor.execute(task("a"), {
      runId: "r1",
      planVersion: 1,
      attemptId: "r1:a:2",
      attempt: 2,
    });
    expect(runner).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      taskId: "a",
      attemptId: "r1:a:2",
      status: "completed",
    });
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 2 }),
    );
    expect(result.evidence[0]).toContain("a.ts:3");
    expect(await executor.getStatus("r1:a:r1:a:2")).toBe("completed");
  });

  it("recovery reconciles from the durable worker journal", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-recovery-"));
    const journal = new WorkerJournal(dir);
    journal.append({ runId: "r1", type: "run_created" });
    const runs = recoverRuns(journal);
    expect(runs.map((run) => run.runId)).toContain("r1");
  });

  it("adapter refuses mismatched attempt identity without dispatch", async () => {
    const runner = vi.fn(async () => {
      throw new Error("must not run");
    });
    const executor = productionAgentExecutor(runner as never);
    const result = await executor.execute(task("a"), {
      runId: "r1",
      planVersion: 1,
      attemptId: "r1:a:1",
      attempt: 2,
    });
    expect(result.status).toBe("blocked");
    expect(runner).not.toHaveBeenCalled();
  });

  it("adapter preserves write and vision capabilities, rejects unsupported explicitly", async () => {
    const seen: unknown[] = [];
    const runner = vi.fn(async (input: { subtask: unknown }) => {
      seen.push(input.subtask);
      return {
        result: {
          schemaVersion: 1 as const,
          status: "completed" as const,
          summary: "done",
          findings: [
            {
              claim: "x",
              evidence: [{ path: "a.ts", line: 1, observation: "seen" }],
            },
          ],
          filesRead: ["a.ts"],
          blockers: [],
        },
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });
    const executor = productionAgentExecutor(runner as never);
    const writeTask: AgentTask = {
      ...task("impl"),
      kind: "write",
      requiredCapabilities: ["read_file", "edit_file", "vision"],
    };
    const result = await executor.execute(writeTask, {
      runId: "r2",
      planVersion: 1,
      attemptId: "1",
      attempt: 1,
    });
    expect(result.status).toBe("completed");
    expect(seen[0]).toMatchObject({
      kind: "write",
      mode: "write",
      writeCapabilities: ["edit_file"],
      requiredReadCapabilities: ["read_file"],
      requiresVision: true,
    });
    const unsupported = await executor.execute(
      { ...task("bad"), requiredCapabilities: ["run_terminal_command"] },
      { runId: "r2", planVersion: 1, attemptId: "1", attempt: 1 },
    );
    expect(unsupported.status).toBe("blocked");
    expect(unsupported.blockers.join()).toContain(
      "unsupported capability: run_terminal_command",
    );
    expect(runner).toHaveBeenCalledOnce();
  });

  it("cancellation rejection is stored as cancelled, not failed", async () => {
    let reject!: (error: Error) => void;
    const gate = new Promise<never>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    const runner = vi.fn(async () => gate);
    const executor = productionAgentExecutor(runner as never);
    const pending = executor.execute(task("a"), {
      runId: "r4",
      planVersion: 1,
      attemptId: "1",
      attempt: 1,
    });
    await executor.cancel("r4:a:1");
    reject(new Error("runner aborted"));
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(await executor.getStatus("r4:a:1")).toBe("cancelled");
  });

  it("cancellation is authoritative even if the runner returns success", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = vi.fn(async () => {
      await gate;
      return {
        result: {
          schemaVersion: 1 as const,
          status: "completed" as const,
          summary: "done",
          findings: [
            {
              claim: "x",
              evidence: [{ path: "a.ts", line: 1, observation: "seen" }],
            },
          ],
          filesRead: ["a.ts"],
          blockers: [],
        },
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });
    const executor = productionAgentExecutor(runner as never);
    const pending = executor.execute(task("a"), {
      runId: "r3",
      planVersion: 1,
      attemptId: "1",
      attempt: 1,
    });
    await executor.cancel("r3:a:1");
    release();
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(await executor.getStatus("r3:a:1")).toBe("cancelled");
  });
});
