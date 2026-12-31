import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  clearFleetBlocker,
  readFleetBlockers,
  recordTailscaleApprovalBlocker,
} from "./fleetBlockers";

const machine = { host: "gpu-box", user: "gpu-user", sshPort: 22, remotePort: 11434 };
const url = "https://login.tailscale.com/a/test-approval_1";

describe("fleetBlockers", () => {
  it("records, reads, scopes by machine identity, and clears", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-blockers-"));
    const blocker = recordTailscaleApprovalBlocker(machine, url, dir, 1000);
    expect(blocker).toMatchObject({
      kind: "tailscale-approval",
      machine: "gpu-box",
      user: "gpu-user",
      approvalUrl: url,
    });
    recordTailscaleApprovalBlocker(
      { ...machine, user: "other-user" },
      "https://login.tailscale.com/a/other",
      dir,
      1000,
    );
    expect(readFleetBlockers(dir, 2000)).toHaveLength(2);
    clearFleetBlocker(machine, dir, 2000);
    const rest = readFleetBlockers(dir, 2000);
    expect(rest).toHaveLength(1);
    expect(rest[0].user).toBe("other-user");
  });

  it("rejects unvalidated approval urls and expired blockers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-blockers-"));
    for (const bad of [
      "https://login.tailscale.com.evil.example/a/x",
      "https://evil-tailscale.example/a/x",
      "http://login.tailscale.com/a/x",
      "https://user:pass@login.tailscale.com/a/x",
      "https://login.tailscale.com:8443/a/x",
      "https://login.tailscale.com/admin",
      "https://login.tailscale.com/a/x?next=https://evil.example",
      "javascript:alert(1)",
    ]) {
      expect(recordTailscaleApprovalBlocker(machine, bad, dir, 1000)).toBeUndefined();
    }
    expect(readFleetBlockers(dir, 2000)).toEqual([]);
    recordTailscaleApprovalBlocker(machine, url, dir, 1000);
    expect(readFleetBlockers(dir, 1000 + 61 * 60 * 1000)).toEqual([]);
  });

  it("drops malformed file entries instead of trusting them", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-blockers-"));
    fs.writeFileSync(
      path.join(dir, "fleet-blockers.json"),
      JSON.stringify([
        { kind: "tailscale-approval", machine: "../escape", sshPort: 22, remotePort: 11434, approvalUrl: url, recordedAt: 1, expiresAt: 9999999999999 },
        { kind: "tailscale-approval", machine: "gpu-box", sshPort: 22, remotePort: 11434, approvalUrl: "https://evil.example/a/x", recordedAt: 1, expiresAt: 9999999999999 },
        "junk",
      ]),
    );
    expect(readFleetBlockers(dir, 2000)).toEqual([]);
  });
});
