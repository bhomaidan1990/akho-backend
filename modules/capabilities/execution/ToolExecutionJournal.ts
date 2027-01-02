import {
  recordMcpToolFailure,
  type McpToolFailureLedgerInput,
} from "../../../diagnostics/mcpFailureLedger";

export type LedgerMarkedError = Error & {
  mcpLedgerRecorded?: boolean;
  /** User cancellation: never recorded, never loop-counted. */
  mcpCancellation?: boolean;
};

/**
 * Record one MCP tool failure in the failure ledger (issue #436) and
 * mark the error so the outer callTool catch does not record it a
 * second time. Field names only, never argument values. A ledger
 * failure never changes the tool error being thrown.
 */
export function recordAndMark(
  error: Error,
  input: McpToolFailureLedgerInput,
): LedgerMarkedError {
  try {
    recordMcpToolFailure(input);
  } catch {
    // Diagnostics must never break the run it observes.
  }
  const marked = error as LedgerMarkedError;
  marked.mcpLedgerRecorded = true;
  return marked;
}
