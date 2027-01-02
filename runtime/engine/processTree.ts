import { spawn, type ChildProcess } from "node:child_process";

/**
 * Kill a whole process tree (ADR-02): process group on POSIX (child
 * must be spawned detached), `taskkill /T` on Windows. Shared by agent
 * process execution and the engine lifecycle manager (PR-2.2), which
 * spawns the engine detached for exactly this. Never signals our own
 * process group.
 */
export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (child.pid === undefined || child.pid === process.pid) {
    return;
  }
  if (process.platform === "win32") {
    // Best effort; real Windows tree-kill is NOT RUN in PR-1.2 tests.
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
      });
    } catch {
      child.kill(signal);
    }
    return;
  }
  try {
    // Negative pid: the whole process group (child spawned detached).
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}
