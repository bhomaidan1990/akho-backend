import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class SecretStoreFile {
  private file: string;
  constructor(
    dataDir: string,
    private token: string,
  ) {
    this.file = join(dataDir, "secrets.json");
  }
  private key(): Buffer {
    return createHash("sha256").update(this.token).digest();
  }
  private read(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }
  names(): string[] {
    return Object.keys(this.read()).sort();
  }
  set(name: string, value: string) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new Error("invalid secret name");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const all = this.read();
    all[name] = [
      iv.toString("base64"),
      cipher.getAuthTag().toString("base64"),
      body.toString("base64"),
    ].join(".");
    writeFileSync(this.file, JSON.stringify(all, null, 2) + "\n", {
      mode: 0o600,
    });
    chmodSync(this.file, 0o600);
  }
  delete(name: string) {
    const all = this.read();
    delete all[name];
    writeFileSync(this.file, JSON.stringify(all, null, 2) + "\n", {
      mode: 0o600,
    });
  }
  env(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, packed] of Object.entries(this.read())) {
      try {
        const [iv, tag, body] = packed
          .split(".")
          .map((part) => Buffer.from(part, "base64"));
        const decipher = createDecipheriv("aes-256-gcm", this.key(), iv);
        decipher.setAuthTag(tag);
        out[name] = Buffer.concat([
          decipher.update(body),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        console.error(`akho-backend: cannot decrypt secret ${name}`);
      }
    }
    return out;
  }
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
