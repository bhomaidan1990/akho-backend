import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface SecretStore {
  names(): string[];
  set(name: string, value: string): void;
  delete(name: string): void;
  env(): Record<string, string>;
}

function atomicWrite0600(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export class SecretStoreFile implements SecretStore {
  private file: string;
  private keyFile: string;
  private legacyToken?: string;
  constructor(dataDir: string, legacyToken?: string) {
    this.legacyToken = legacyToken;
    this.file = join(dataDir, "secrets.json");
    this.keyFile = join(dataDir, "secrets.key");
  }
  private key(): Buffer {
    try {
      const raw = Buffer.from(readFileSync(this.keyFile, "utf8").trim(), "base64");
      if (raw.length === 32) return raw;
    } catch {}
    const key = randomBytes(32);
    atomicWrite0600(this.keyFile, key.toString("base64") + "\n");
    return key;
  }
  private legacyKey(): Buffer | undefined {
    return this.legacyToken
      ? createHash("sha256").update(this.legacyToken).digest()
      : undefined;
  }
  private read(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }
  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [
      iv.toString("base64"),
      cipher.getAuthTag().toString("base64"),
      body.toString("base64"),
    ].join(".");
  }
  private decrypt(packed: string, key: Buffer): string {
    const [iv, tag, body] = packed
      .split(".")
      .map((part) => Buffer.from(part, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString(
      "utf8",
    );
  }
  private migrateLegacy(all: Record<string, string>): Record<string, string> {
    const legacy = this.legacyKey();
    if (!legacy) return all;
    let changed = false;
    const next = { ...all };
    for (const [name, packed] of Object.entries(all)) {
      try {
        this.decrypt(packed, this.key());
      } catch {
        try {
          next[name] = this.encrypt(this.decrypt(packed, legacy));
          changed = true;
        } catch {}
      }
    }
    if (changed) this.write(next);
    return next;
  }
  private write(all: Record<string, string>) {
    atomicWrite0600(this.file, JSON.stringify(all, null, 2) + "\n");
  }
  names(): string[] {
    return Object.keys(this.read()).sort();
  }
  set(name: string, value: string) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new Error("invalid secret name");
    }
    const all = this.migrateLegacy(this.read());
    all[name] = this.encrypt(value);
    this.write(all);
  }
  delete(name: string) {
    const all = this.migrateLegacy(this.read());
    delete all[name];
    this.write(all);
  }
  env(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, packed] of Object.entries(this.migrateLegacy(this.read()))) {
      try {
        out[name] = this.decrypt(packed, this.key());
      } catch {
        console.error(`akho-backend: cannot decrypt secret ${name}`);
      }
    }
    return out;
  }
}
