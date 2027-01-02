import { describe, expect, it } from "vitest";
import { decidePermission } from "../../internal/tools/permissions/permissionModes";
import {
  BACKLOG_UPSTREAM_PINS,
  condenseWorkerEvents,
  evaluatePermissionPattern,
  evaluateWorktreeIndexGate,
  worktreeIndexIdentity,
  renderCondensedContext,
  chooseWorktreeIndexPolicy,
} from "./backlogEvaluation";

describe("backlog upstream evaluation", () => {
  it("records exact pins and licenses", () => {
    expect(BACKLOG_UPSTREAM_PINS.openHands.commit).toHaveLength(40);
    expect(BACKLOG_UPSTREAM_PINS.openCode.license).toBe("MIT");
    expect(BACKLOG_UPSTREAM_PINS.xerj.license).toBe("Apache-2.0");
  });

  it("condenses only own worker events as non-canonical projection", () => {
    const result = condenseWorkerEvents("w1", [
      { workerId: "w1", kind: "evidence", text: "file.ts:1", source: "read" },
      { workerId: "w1", kind: "transcript", text: "raw" },
      { workerId: "w2", kind: "decision", text: "sibling secret" },
    ]);
    expect(result.canonical).toBe(false);
    expect(result.floorTokens).toBe(32768);
    expect(result.kept).toHaveLength(1);
    expect(result.droppedTranscripts).toBe(1);
    expect(() => condenseWorkerEvents("w1", [], 8192)).toThrow(/32768/);
  });

  it("rejects permission patterns breaking Akho invariants", () => {
    expect(
      evaluatePermissionPattern({
        pattern: "ask",
        mode: "autonomous",
        centralRegistry: true,
        userOverrideWins: true,
      }).verdict,
    ).toBe("reject");
    expect(
      evaluatePermissionPattern({
        pattern: "allow",
        mode: "autonomous",
        centralRegistry: false,
        userOverrideWins: true,
      }).reason,
    ).toContain("second authorization");
    expect(
      evaluatePermissionPattern({
        pattern: "deny",
        mode: "smart",
        centralRegistry: true,
        userOverrideWins: true,
      }).verdict,
    ).toBe("adopt-as-policy-input");
  });

  it("keeps worktree indexing gate closed without benchmark and measurement", () => {
    expect(evaluateWorktreeIndexGate({}).verdict).toBe("blocked-gate");
    expect(
      evaluateWorktreeIndexGate({ benchmarkVerdict: "adapt" }).verdict,
    ).toBe("no-op");
    expect(
      evaluateWorktreeIndexGate({
        benchmarkVerdict: "adapt",
        duplicatedBytes: 1024,
      }).verdict,
    ).toBe("investigate");
  });

  it("builds worktree identity from git identity, not basename", () => {
    expect(
      worktreeIndexIdentity({
        commonDir: "/repo/.git",
        worktreeId: "wt-1",
        branch: "feat/x",
        commit: "abc123",
      }),
    ).toContain("wt-1");
    expect(() =>
      worktreeIndexIdentity({
        commonDir: "",
        worktreeId: "wt-1",
        branch: "feat/x",
        commit: "abc123",
      }),
    ).toThrow(/identity/);
  });

  it("promotes backlog patterns to production policy", () => {
    expect(renderCondensedContext(condenseWorkerEvents("w1", [{ workerId: "w1", kind: "evidence", text: "a.ts:1" }]))).toContain("evidence: a.ts:1");
    const central = { autonomousOptedIn: true, toolName: "read_file", basePolicy: "allowedWithPermission" as const };
    expect(decidePermission({ ...central, mode: "autonomous" }).policy).toBe("allowedWithoutPermission");
    expect(decidePermission({ ...central, mode: "autonomous", rules: [{ id: "r1", createdAt: 1, toolName: "read_file", decision: "deny" }] }).policy).toBe("disabled");
    expect(chooseWorktreeIndexPolicy({ benchmarkVerdict: "adapt", duplicatedBytes: 10 })).toBe("shared-baseline");
    expect(chooseWorktreeIndexPolicy({ benchmarkVerdict: "adapt", duplicatedBytes: 10, branchDeltaFiles: 99 })).toBe("isolated");
  });
});
