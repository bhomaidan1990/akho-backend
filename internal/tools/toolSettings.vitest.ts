import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOOL_MODE_ACCESS,
  TOOL_MODES,
  TOOL_SETTINGS,
  isToolAvailableInMode,
  toolAccess,
  toolModeGuidance,
  toolRisk,
} from "./toolSettings";

function tool(name: string, readonly: boolean) {
  return { function: { name }, readonly };
}

describe("generated matrix", () => {
  for (const mode of TOOL_MODES) {
    it(`matches defaults for mode ${mode}`, () => {
      for (const [name, setting] of Object.entries(TOOL_SETTINGS)) {
        if (setting.transport) continue;
        expect(
          isToolAvailableInMode(
            tool(name, setting.access === "read"),
            mode,
            undefined,
            { hasPlan: true },
          ),
        ).toBe(
          DEFAULT_TOOL_MODE_ACCESS[mode].includes(setting.access) ||
            (setting.access === "artifact" &&
              DEFAULT_TOOL_MODE_ACCESS[mode].includes("write")),
        );
        expect(toolRisk(name)).toBe(setting.risk);
        expect(toolAccess(tool(name, setting.access === "read"))).toBe(
          setting.access,
        );
      }
    });
  }
});

describe("defaults and overrides", () => {
  it("classifies Agent-Reach as read-only network research", () => {
    expect(toolAccess(tool("agent_reach_research", true))).toBe("read");
    expect(toolRisk("agent_reach_research")).toBe("network");
    expect(
      TOOL_SETTINGS.agent_reach_research.explicitApprovalWhenArgs,
    ).toEqual(["allowBrowserSessionReuse", "allowQuotaUse"]);
  });
  it("chat is read only, plan is non-mutating, agent background include write", () => {
    expect(isToolAvailableInMode(tool("delegate_research", true), "chat")).toBe(
      true,
    );
    expect(
      isToolAvailableInMode(tool("create_plan", false), "chat", undefined, {
        hasPlan: true,
      }),
    ).toBe(false);
    expect(
      isToolAvailableInMode(tool("run_terminal_command", false), "chat"),
    ).toBe(false);
    expect(DEFAULT_TOOL_MODE_ACCESS.plan).toEqual(["read", "artifact"]);
    for (const name of [
      "edit_existing_file",
      "create_new_file",
      "run_terminal_command",
      "delegate_write",
    ]) {
      expect(isToolAvailableInMode(tool(name, false), "plan")).toBe(false);
    }
    for (const name of ["read_file", "delegate_research", "create_plan"]) {
      expect(
        isToolAvailableInMode(tool(name, false), "plan", undefined, {
          hasPlan: true,
        }),
      ).toBe(true);
    }
    for (const mode of ["agent", "background"]) {
      expect(
        isToolAvailableInMode(tool("create_plan", false), mode, undefined, {
          hasPlan: true,
        }),
      ).toBe(true);
      expect(
        isToolAvailableInMode(tool("run_terminal_command", false), mode),
      ).toBe(true);
      expect(isToolAvailableInMode(tool("delegate_write", false), mode)).toBe(
        true,
      );
    }
  });
  it("user overrides win in every direction", () => {
    expect(
      isToolAvailableInMode(tool("run_terminal_command", false), "chat", {
        chat: ["read", "write"],
      }),
    ).toBe(true);
    expect(
      isToolAvailableInMode(tool("run_terminal_command", false), "plan", {
        plan: ["read"],
      }),
    ).toBe(false);
    expect(toolModeGuidance("chat", { chat: ["read", "write"] })).toContain(
      "Read and write",
    );
    expect(toolModeGuidance("plan", { plan: ["read"] })).toContain(
      "read tools only",
    );
  });
  it("update_plan requires plan state", () => {
    expect(
      isToolAvailableInMode(tool("update_plan", false), "agent", undefined, {
        hasPlan: false,
      }),
    ).toBe(false);
    expect(
      isToolAvailableInMode(tool("update_plan", false), "agent", undefined, {
        hasPlan: true,
      }),
    ).toBe(true);
  });
  it("MCP classification and transport target decide availability", () => {
    expect(
      toolAccess({
        function: { name: "x_read" },
        readonly: true,
        uri: "mcp://s/x_read",
      }),
    ).toBe("read");
    expect(
      toolAccess({
        function: { name: "x_write" },
        readonly: false,
        uri: "mcp://s/x_write",
      }),
    ).toBe("write");
    expect(
      isToolAvailableInMode(tool("call_mcp_tool", false), "chat", undefined, {
        targetTool: {
          function: { name: "x_read" },
          readonly: true,
          uri: "mcp://s/x_read",
        },
      }),
    ).toBe(true);
    expect(
      isToolAvailableInMode(tool("call_mcp_tool", false), "chat", undefined, {
        targetTool: {
          function: { name: "x_write" },
          readonly: false,
          uri: "mcp://s/x_write",
        },
      }),
    ).toBe(false);
  });
  it("guidance derives from registry and names no hardcoded approval", () => {
    for (const mode of TOOL_MODES) {
      expect(toolModeGuidance(mode)).toContain("selected permission mode");
      expect(toolModeGuidance(mode)).not.toContain("per-call approval");
    }
  });
});
