import { describe, expect, it, vi } from "vitest";

import { callTool } from "../../../tools/callTool";

import { authorizeCapabilityTool } from "./ToolAuthorization";
import { decodeMCPToolUri, encodeMCPToolUri } from "./ToolDispatcher";
import { executeTool } from "./ToolExecutor";
import { capMcpErrorText, isAbortFailure } from "./ToolResultProcessor";

describe("tool execution module", () => {
  it("round trips MCP tool URIs", () => {
    const uri = encodeMCPToolUri("server 1", "tool/name");
    expect(decodeMCPToolUri(uri)).toEqual(["server 1", "tool/name"]);
  });

  it("caps MCP error text", () => {
    expect(capMcpErrorText("x".repeat(5000))).toContain("truncated");
  });

  it("abort failure only from caller signal", () => {
    const controller = new AbortController();
    expect(isAbortFailure(controller.signal)).toBe(false);
    controller.abort();
    expect(isAbortFailure(controller.signal)).toBe(true);
  });

  it("autonomous authorization allows without prompt", () => {
    const gate = authorizeCapabilityTool({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "read_file",
      args: {},
      basePolicy: "allowedWithoutPermission",
      sessionMode: "agent",
    });
    expect(gate.allowed).toBe(true);
  });

  it("observer failures never change execution or mask the original error", async () => {
    for (const observe of [
      () => {
        throw new Error("observer boom");
      },
      () => Promise.reject(new Error("async observer boom")),
    ]) {
      const run = vi.fn(async () => 7);
      await expect(
        executeTool("read_file", run, observe as never),
      ).resolves.toBe(7);
      expect(run).toHaveBeenCalledOnce();
      const original = new Error("tool boom");
      await expect(
        executeTool(
          "read_file",
          async () => {
            throw original;
          },
          observe as never,
        ),
      ).rejects.toBe(original);
    }
  });

  it("executor emits start and result events", async () => {
    const stages: string[] = [];
    const value = await executeTool(
      "read_file",
      async () => 7,
      (event) => stages.push(event.stage),
    );
    expect(value).toBe(7);
    expect(stages).toEqual(["start", "result"]);
  });
});


describe("production callTool traversal", () => {
  it("routes through ToolExecutor observability and preserves error result", async () => {
    const events: string[] = [];
    const tool = {
      type: "function" as const,
      function: { name: "no_such_tool", description: "", parameters: {} },
      displayTitle: "No such tool",
    };
    const result = await callTool(
      tool as never,
      {
        id: "call-x",
        type: "function",
        function: { name: "no_such_tool", arguments: "{}" },
      } as never,
      {
        tool,
        config: { tools: [tool] },
        onToolExecutionEvent: (event: { stage: string }) =>
          events.push(event.stage),
      } as never,
    );
    expect(events).toEqual(["start", "result"]);
    expect(result.errorMessage).toContain("no_such_tool");
  });
});
