import { describe, expect, it } from "vitest";
import {
  canTransition,
  isTerminalStatus,
  recoverInterruptedVerification,
  transitionExecution,
} from "./transitions";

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
  it("recovers interrupted verification explicitly and safely reverifies after restart", () => {
    expect(canTransition("verifying", "unknown")).toBe(false);
    expect(() => transitionExecution("verifying", "unknown")).toThrow(
      /Invalid execution transition/,
    );
    const recovered = recoverInterruptedVerification({
      status: "verifying",
      attemptId: "run-1:task-1:1",
      verificationAttempt: 2,
      reason: "process terminated during verification",
      recordedAt: 1234,
    });
    expect(recovered).toEqual({
      status: "unknown",
      record: {
        kind: "verification_interrupted",
        from: "verifying",
        to: "unknown",
        attemptId: "run-1:task-1:1",
        verificationAttempt: 2,
        reason: "process terminated during verification",
        recordedAt: 1234,
      },
    });
    const afterRestart = JSON.parse(JSON.stringify(recovered)) as typeof recovered;
    expect(afterRestart.status).toBe("unknown");
    expect(canTransition(afterRestart.status, "completed")).toBe(false);
    expect(transitionExecution(afterRestart.status, "verifying")).toBe(
      "verifying",
    );
    expect(transitionExecution("verifying", "completed")).toBe("completed");
    expect(transitionExecution("verifying", "failed")).toBe("failed");
  });
  it("rejects recovery for non-verifying or unrecorded attempts", () => {
    expect(() =>
      recoverInterruptedVerification({
        status: "running",
        attemptId: "a1",
        verificationAttempt: 1,
        reason: "crash",
      }),
    ).toThrow(/requires verifying/);
    expect(() =>
      recoverInterruptedVerification({
        status: "verifying",
        attemptId: " ",
        verificationAttempt: 1,
        reason: "crash",
      }),
    ).toThrow(/attemptId/);
    expect(() =>
      recoverInterruptedVerification({
        status: "verifying",
        attemptId: "a1",
        verificationAttempt: 0,
        reason: "crash",
      }),
    ).toThrow(/verificationAttempt/);
    expect(() =>
      recoverInterruptedVerification({
        status: "verifying",
        attemptId: "a1",
        verificationAttempt: 1,
        reason: " ",
      }),
    ).toThrow(/reason/);
  });
});
