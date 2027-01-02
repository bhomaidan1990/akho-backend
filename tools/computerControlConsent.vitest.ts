import { describe, expect, it } from "vitest";
import {
  ComputerControlConsentStore,
  computerControlConsentFailure,
  isComputerControlTool,
} from "./computerControlConsent";

const request = (action: "grant" | "revoke" | "status", sessionId = "s1") => ({
  action,
  sessionId,
  capability: "computer_control" as const,
});

describe("computer control consent", () => {
  it("grants, reports status, and revokes a session-bound lease", () => {
    const store = new ComputerControlConsentStore();
    const granted = store.handle(request("grant"), true, 1000);
    expect(granted.consented).toBe(true);
    expect(granted.leaseId).toBeTruthy();
    expect(granted.expiresAt).toBeGreaterThan(1000);
    expect(store.handle(request("status"), true, 1001)).toEqual(granted);
    expect(store.activeLease("other", 1001)).toBeUndefined();
    expect(store.handle(request("revoke"), true, 1002).consented).toBe(false);
    expect(store.handle(request("status"), true, 1003).consented).toBe(false);
  });

  it("fails closed without advertised capability and after expiry", () => {
    const store = new ComputerControlConsentStore();
    expect(store.handle(request("grant"), false, 1000).consented).toBe(false);
    const granted = store.handle(request("grant"), true, 1000);
    expect(store.activeLease("s1", granted.expiresAt)).toBeUndefined();
    expect(
      computerControlConsentFailure({
        sessionId: "s1",
        toolName: "computer_control",
        now: granted.expiresAt,
        store,
      }),
    ).toContain("blocked");
  });

  it("recognizes direct, MCP URI, and wrapper computer control actions", () => {
    expect(isComputerControlTool({ toolName: "computer_control" })).toBe(true);
    expect(
      isComputerControlTool({
        toolName: "desktop",
        uri: "mcp://desktop/computer_control",
      }),
    ).toBe(true);
    expect(
      isComputerControlTool({
        toolName: "call_mcp_tool",
        args: { server_id: "desktop", tool_name: "computer_control" },
      }),
    ).toBe(true);
    expect(isComputerControlTool({ toolName: "read_file" })).toBe(false);
  });

  it("blocks every recognized action without consent and allows leased session", () => {
    const store = new ComputerControlConsentStore();
    for (const input of [
      { toolName: "computer_control" },
      { toolName: "desktop", uri: "mcp://desktop/computer_control" },
      {
        toolName: "call_mcp_tool",
        args: { server_id: "desktop", tool_name: "computer_control" },
      },
    ]) {
      expect(
        computerControlConsentFailure({ sessionId: "s1", store, ...input }),
      ).toContain("blocked");
    }
    store.handle(request("grant"), true, 1000);
    expect(
      computerControlConsentFailure({
        sessionId: "s1",
        toolName: "computer_control",
        now: 1001,
        store,
      }),
    ).toBeUndefined();
    expect(
      computerControlConsentFailure({
        sessionId: "s2",
        toolName: "computer_control",
        now: 1001,
        store,
      }),
    ).toContain("blocked");
  });
});
