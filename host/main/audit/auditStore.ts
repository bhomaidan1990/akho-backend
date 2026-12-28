import { getBrowserAuditLog } from "../../../audit/browserAuditLog.ts";
import { getDurableAuditLog } from "../../../audit/durableAuditLog.ts";
import type {
  AuditAppendInput,
  BrowserAuditAppendInput,
} from "../../../internal/contracts/audit.ts";

/**
 * Narrow Node-only boundary between Desktop main and the shared audit
 * implementation. Both the backend engine and Desktop main use these same
 * stores, whose SQLite lock serializes their complete critical sections.
 */
export async function appendBrowserAuditEntry(entry: BrowserAuditAppendInput) {
  return await getBrowserAuditLog().append(entry);
}

export async function appendPermissionAuditEntry(entry: AuditAppendInput) {
  return await getDurableAuditLog().append(entry);
}

export async function initializeBrowserAuditStore() {
  return await getBrowserAuditLog().list(1);
}

export async function verifyAuditStores() {
  const [permission, browser] = await Promise.all([
    getDurableAuditLog().verify(),
    getBrowserAuditLog().verify(),
  ]);
  return { permission, browser };
}

export async function exportBrowserAuditMetadata() {
  return await getBrowserAuditLog().exportMetadata();
}
