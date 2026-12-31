import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  FleetBlocker,
  normalizeFleetBlocker,
  validateTailscaleApprovalUrl,
} from "../internal/subagents/workerResult";

const BLOCKER_TTL_MS = 60 * 60 * 1000;
const MAX_BLOCKERS = 32;

export interface FleetBlockerMachine {
  host: string;
  user?: string;
  sshPort: number;
  remotePort: number;
}

function blockerFile(dir?: string): string {
  const envDir = process.env.CONTINUE_GLOBAL_DIR;
  const base =
    dir ??
    (envDir && !envDir.startsWith("file://")
      ? path.resolve(envDir)
      : path.join(os.homedir(), ".continue"));
  return path.join(base, "fleet-blockers.json");
}

function blockerKey(blocker: {
  machine: string;
  user?: string;
  sshPort: number;
  remotePort: number;
}): string {
  return `${blocker.user ?? ""}@${blocker.machine}:${blocker.sshPort}/${blocker.remotePort}`;
}

export function readFleetBlockers(
  dir?: string,
  now: number = Date.now(),
): FleetBlocker[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(blockerFile(dir), "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const byKey = new Map<string, FleetBlocker>();
  for (const entry of parsed.slice(0, MAX_BLOCKERS)) {
    const blocker = normalizeFleetBlocker(entry);
    if (!blocker || blocker.expiresAt <= now) continue;
    byKey.set(blockerKey(blocker), blocker);
  }
  return [...byKey.values()].sort((a, b) =>
    blockerKey(a).localeCompare(blockerKey(b)),
  );
}

function writeFleetBlockers(blockers: FleetBlocker[], dir?: string): void {
  const file = blockerFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(blockers.slice(0, MAX_BLOCKERS), null, 2) + "\n", {
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function recordTailscaleApprovalBlocker(
  machine: FleetBlockerMachine,
  approvalUrl: unknown,
  dir?: string,
  now: number = Date.now(),
): FleetBlocker | undefined {
  const validated = validateTailscaleApprovalUrl(approvalUrl);
  if (!validated) return undefined;
  const blocker = normalizeFleetBlocker({
    kind: "tailscale-approval",
    machine: machine.host,
    user: machine.user,
    sshPort: machine.sshPort,
    remotePort: machine.remotePort,
    approvalUrl: validated,
    recordedAt: now,
    expiresAt: now + BLOCKER_TTL_MS,
  });
  if (!blocker) return undefined;
  const rest = readFleetBlockers(dir, now).filter(
    (entry) => blockerKey(entry) !== blockerKey(blocker),
  );
  writeFleetBlockers([...rest, blocker], dir);
  return blocker;
}

export function clearFleetBlocker(
  machine: FleetBlockerMachine,
  dir?: string,
  now: number = Date.now(),
): void {
  const key = blockerKey({
    machine: machine.host,
    user: machine.user,
    sshPort: machine.sshPort,
    remotePort: machine.remotePort,
  });
  const rest = readFleetBlockers(dir, now).filter(
    (entry) => blockerKey(entry) !== key,
  );
  try {
    writeFleetBlockers(rest, dir);
  } catch {
    return;
  }
}
