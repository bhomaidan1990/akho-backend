import { getFailureLedger } from "../../../diagnostics/failureLedger.ts";
import type { ErrorReport } from "../../../internal/util/errorReport.ts";
import { join } from "node:path";

/**
 * Narrow Node-only boundary between Desktop main and the shared
 * failure ledger (issue #394), mirroring auditStore. The ledger
 * lives under Electron userData diagnostics/failures.jsonl. The
 * engine receives the same userData dir through
 * CONTINUE_USER_DATA_DIR, so both processes write one ledger.
 * Recording never throws into the observed run.
 */
export function recordDesktopFailure(
  userDataDir: string,
  report: ErrorReport,
): void {
  try {
    getFailureLedger(join(userDataDir, "diagnostics")).record({ report });
  } catch {
    // FailureLedger.record already fails open.
  }
}
