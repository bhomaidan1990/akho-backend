import { redactSecrets } from "../../../internal/util/errorReport";

import type { LedgerMarkedError } from "./ToolExecutionJournal";

const MCP_ERROR_TEXT_CAP = 4000;

export function capMcpErrorText(text: string): string {
  const redacted = redactSecrets(text);
  return redacted.length <= MCP_ERROR_TEXT_CAP
    ? redacted
    : `${redacted.slice(0, MCP_ERROR_TEXT_CAP)}... [MCP error text truncated, original ${redacted.length} chars]`;
}

export /**
 * Cancellation is not a tool failure: no ledger event, no loop
 * count, no MCP error classification. The mark tells the outer
 * callTool catch to leave the error unrecorded. The duplicate
 * guard is armed separately by the caller when a dispatched
 * side-effecting call may already have executed.
 */
function cancellationError(toolName: string): LedgerMarkedError {
  const error = new Error(
    `MCP tool call cancelled: "${toolName}" was aborted before it completed.`,
  ) as LedgerMarkedError;
  error.name = "AbortError";
  error.mcpCancellation = true;
  return error;
}

export function isAbortFailure(signal?: AbortSignal): boolean {
  // Only the caller signal counts as user cancellation. An
  // AbortError raised by the server or by a disconnect, with the
  // caller signal intact, is a real failure and stays recorded.
  return signal?.aborted === true;
}

/**
 * Identity trust from the configured tool registry: a server is
 * known when a configured MCP tool belongs to it, a tool is known
 * when the exact server and tool pair is configured. Model-supplied
 * names that match nothing configured stay untrusted and are stored
 * as one-way placeholders by the ledger.
 */
