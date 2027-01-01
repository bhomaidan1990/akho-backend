import { describe, expect, it } from "vitest";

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
    expect(blockedTaskIds(tasks, new Set(["a"]))).toEqual(["b"]);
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
