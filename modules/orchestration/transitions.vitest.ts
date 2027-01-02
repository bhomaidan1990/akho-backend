import { describe, expect, it } from "vitest";
import { canTransition, isTerminalStatus } from "./transitions";

describe("execution transitions", () => {
  it("never bypasses verification or regresses from verifying", () => {
    expect(canTransition("unknown", "completed")).toBe(false);
    expect(canTransition("unknown", "verifying")).toBe(true);
    expect(canTransition("verifying", "unknown")).toBe(false);
    expect(canTransition("verifying", "completed")).toBe(true);
  });
  it("keeps terminal states terminal", () => {
    for (const status of [
      "completed",
      "blocked",
      "failed",
      "cancelled",
    ] as const)
      expect(isTerminalStatus(status)).toBe(true);
  });
});
