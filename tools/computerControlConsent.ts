import { randomUUID } from "node:crypto";

export const COMPUTER_CONTROL_CAPABILITY = "computer_control" as const;
export const COMPUTER_CONTROL_LEASE_TTL_MS = 5 * 60_000;

export type ComputerControlConsentRequest = {
  action: "grant" | "revoke" | "status";
  sessionId: string;
  capability: typeof COMPUTER_CONTROL_CAPABILITY;
};

export type ComputerControlConsentResult = {
  consented: boolean;
  sessionId: string;
  capability: typeof COMPUTER_CONTROL_CAPABILITY;
  leaseId?: string;
  expiresAt?: number;
};

type Lease = ComputerControlConsentResult & {
  leaseId: string;
  expiresAt: number;
};

function validSessionId(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.length <= 512
  );
}

export class ComputerControlConsentStore {
  private leases = new Map<string, Lease>();

  handle(
    request: ComputerControlConsentRequest,
    capabilityAdvertised: boolean,
    now = Date.now(),
  ): ComputerControlConsentResult {
    const sessionId = validSessionId(request?.sessionId)
      ? request.sessionId
      : "";
    const denied: ComputerControlConsentResult = {
      consented: false,
      sessionId,
      capability: COMPUTER_CONTROL_CAPABILITY,
    };
    if (
      !sessionId ||
      request.capability !== COMPUTER_CONTROL_CAPABILITY ||
      !["grant", "revoke", "status"].includes(request.action)
    ) {
      return denied;
    }
    if (request.action === "revoke") {
      this.leases.delete(sessionId);
      return denied;
    }
    if (request.action === "status") {
      return this.activeLease(sessionId, now) ?? denied;
    }
    if (!capabilityAdvertised) {
      this.leases.delete(sessionId);
      return denied;
    }
    const lease: Lease = {
      consented: true,
      sessionId,
      capability: COMPUTER_CONTROL_CAPABILITY,
      leaseId: randomUUID(),
      expiresAt: now + COMPUTER_CONTROL_LEASE_TTL_MS,
    };
    this.leases.set(sessionId, lease);
    return { ...lease };
  }

  activeLease(
    sessionId: string | undefined,
    now = Date.now(),
  ): Lease | undefined {
    if (!validSessionId(sessionId)) return undefined;
    const lease = this.leases.get(sessionId);
    if (!lease) return undefined;
    if (lease.expiresAt <= now) {
      this.leases.delete(sessionId);
      return undefined;
    }
    return { ...lease };
  }

  clear(): void {
    this.leases.clear();
  }
}

export const computerControlConsentStore = new ComputerControlConsentStore();

function isComputerControlName(value: unknown): boolean {
  return value === COMPUTER_CONTROL_CAPABILITY;
}

export function isComputerControlTool(input: {
  toolName: string;
  uri?: string;
  args?: Record<string, unknown>;
}): boolean {
  if (isComputerControlName(input.toolName)) return true;
  if (input.uri?.startsWith("mcp://")) {
    const parts = input.uri.slice("mcp://".length).split("/");
    try {
      if (isComputerControlName(decodeURIComponent(parts.slice(1).join("/")))) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return (
    input.toolName === "call_mcp_tool" &&
    isComputerControlName(input.args?.tool_name)
  );
}

export function computerControlConsentFailure(input: {
  sessionId?: string;
  toolName: string;
  uri?: string;
  args?: Record<string, unknown>;
  now?: number;
  store?: ComputerControlConsentStore;
}): string | undefined {
  if (!isComputerControlTool(input)) return undefined;
  const store = input.store ?? computerControlConsentStore;
  if (store.activeLease(input.sessionId, input.now)) return undefined;
  return "computer_control is blocked: backend consent and a valid lease bound to this session are required. Grant consent in Settings, then retry. Do not retry unchanged.";
}
