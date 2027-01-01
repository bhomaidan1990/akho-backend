import { describe, expect, it } from "vitest";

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
