import { describe, expect, it } from "vitest";

import { spawnAgentTaskTool } from "../../internal/tools/definitions/spawnAgentTask";
import {
  createSpawnAgentTaskImpl,
  normalizeSpawnAgentTask,
} from "./spawnAgentTask";

describe("spawn_agent_task native replacement", () => {
  it("is advertised as a built-in read-only tool, not an MCP tool", () => {
    expect(spawnAgentTaskTool.function.name).toBe("spawn_agent_task");
    expect(spawnAgentTaskTool.readonly).toBe(true);
    expect(spawnAgentTaskTool.function.description).toContain(
      "Native Akho replacement",
    );
    expect(spawnAgentTaskTool.function.description).toContain("delegate_write");
  });

  it("dispatches exactly one native research worker task", async () => {
    const calls: unknown[] = [];
    const impl = createSpawnAgentTaskImpl(async (args) => {
      calls.push(args);
      return [{ name: "worker", description: "", content: "evidence" }];
    });
    const result = await impl(
      {
        title: " Trace callers ",
        prompt: " Find callTool callers with lines. ",
      },
      {} as never,
    );
    expect(calls).toEqual([
      {
        tasks: [
          {
            title: "Trace callers",
            prompt: "Find callTool callers with lines.",
          },
        ],
      },
    ]);
    expect(result[0].content).toBe("evidence");
  });

  it("strips indirect write, MCP, and nested delegation arguments", async () => {
    const calls: unknown[] = [];
    const impl = createSpawnAgentTaskImpl(async (args) => {
      calls.push(args);
      return [{ name: "worker", description: "", content: "evidence" }];
    });
    await impl(
      { title: "t", prompt: "p", execution: "research", tools: ["edit_file"], mcpServer: "x", tasks: [{ title: "nested", prompt: "write" }] } as never,
      {} as never,
    );
    expect(calls).toEqual([{ tasks: [{ title: "t", prompt: "p" }] }]);
  });

  it("fails closed on empty input and write execution, never silently", () => {
    expect(() => normalizeSpawnAgentTask({ title: "", prompt: "x" })).toThrow(
      /title/,
    );
    expect(() => normalizeSpawnAgentTask({ title: "x", prompt: " " })).toThrow(
      /prompt/,
    );
    expect(() =>
      normalizeSpawnAgentTask({ title: "x", prompt: "y", execution: "write" }),
    ).toThrow(/delegate_write/);
  });
});
