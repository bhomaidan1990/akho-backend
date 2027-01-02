import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export type CredentialScope = "workspace" | "agent" | "terminal" | "admin";

export function isAllowedHost(
  hostHeader: string | undefined,
  allowedOrigins: string[],
  configuredHost: string,
  configuredPort: number,
  allowedHosts: string[] = [],
): boolean {
  if (!hostHeader) return false;
  let authority: string;
  try {
    authority = new URL("http://" + hostHeader).host;
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  for (const host of ["localhost", "127.0.0.1", "[::1]", configuredHost]) {
    const bare =
      host.startsWith("[") || !host.includes(":") ? host : "[" + host + "]";
    allowed.add(bare + ":" + configuredPort);
  }
  for (const origin of allowedOrigins) {
    try {
      allowed.add(new URL(origin).host);
    } catch {}
  }
  for (const host of allowedHosts) {
    try {
      allowed.add(new URL("http://" + host).host);
    } catch {}
  }
  return allowed.has(authority);
}

export function secretEqual(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

export function wsProtocols(req: IncomingMessage): string[] {
  return String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);
}

export function authorizedWs(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") && secretEqual(header.slice(7), token);
}

export function isAllowedOrigin(
  origin: string,
  allowedOrigins: string[],
): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

export function isMutationMethod(method: string | undefined): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method ?? "");
}

export function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ")
    ? header.slice(7)
    : String(req.headers["x-akho-token"] ?? "");
  return secretEqual(presented, token);
}

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8 * 1024 * 1024) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
