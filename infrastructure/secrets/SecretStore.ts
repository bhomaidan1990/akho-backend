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
  openSync,
  closeSync,
  linkSync,
  renameSync,
  rmSync,
  statSync,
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
  private lockFile: string;
  private legacyToken?: string;
  constructor(dataDir: string, legacyToken?: string) {
    this.legacyToken = legacyToken;
    this.file = join(dataDir, "secrets.json");
    this.keyFile = join(dataDir, "secrets.key");
    this.lockFile = join(dataDir, "secrets.lock");
  }

  private withLock<T>(run: () => T): T {
    mkdirSync(dirname(this.file), { recursive: true });
    const token = process.pid + ":" + randomBytes(8).toString("hex");
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const fd = openSync(this.lockFile, "wx", 0o600);
        writeFileSync(fd, token);
        closeSync(fd);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const observed = statSync(this.lockFile);
          if (Date.now() - observed.mtimeMs > 10_000) {
            const before = readFileSync(this.lockFile, "utf8");
            const ownerPid = Number(before.split(":")[0]);
            let ownerAlive = false;
            if (Number.isInteger(ownerPid) && ownerPid > 0) {
              try {
                process.kill(ownerPid, 0);
                ownerAlive = true;
              } catch (killError) {
                ownerAlive =
                  (killError as NodeJS.ErrnoException).code === "EPERM";
              }
            }
            if (ownerAlive) {
              if (Date.now() > deadline)
                throw new Error("secret store is locked");
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
              continue;
            }
            const claim =
              this.lockFile +
              ".stale-" +
              process.pid +
              "-" +
              randomBytes(6).toString("hex");
            renameSync(this.lockFile, claim);
            const claimed = statSync(claim);
            if (
              claimed.ino !== observed.ino ||
              readFileSync(claim, "utf8") !== before
            ) {
              try {
                linkSync(claim, this.lockFile);
              } catch {}
              rmSync(claim, { force: true });
              if (Date.now() > deadline)
                throw new Error("secret store is locked");
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            } else {
              rmSync(claim, { force: true });
            }
            continue;
          }
        } catch (error) {
          if ((error as Error).message === "secret store is locked")
            throw error;
          continue;
        }
        if (Date.now() > deadline) throw new Error("secret store is locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      if (readFileSync(this.lockFile, "utf8") !== token)
        throw new Error("secret store lock ownership lost");
      return run();
    } finally {
      try {
        if (readFileSync(this.lockFile, "utf8") === token)
          rmSync(this.lockFile, { force: true });
      } catch {}
    }
  }
  private existingKey(): Buffer | undefined {
    let text: string;
    try {
      text = readFileSync(this.keyFile, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const raw = Buffer.from(text, "base64");
    if (
      !/^[A-Za-z0-9+/]+={0,2}$/.test(text) ||
      raw.length !== 32 ||
      raw.toString("base64") !== text
    ) {
      throw new Error(
        "secret store key file is malformed, refusing to replace it, encrypted secrets preserved for recovery",
      );
    }
    return raw;
  }
  private key(): Buffer {
    const existing = this.existingKey();
    if (existing) return existing;
    if (Object.keys(this.read()).length > 0) {
      throw new Error(
        "secret store key is missing but encrypted secrets exist, refusing to generate a replacement key",
      );
    }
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
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("not an object");
      return parsed;
    } catch {
      const quarantine =
        this.file + ".corrupt-" + randomBytes(6).toString("hex");
      try {
        renameSync(this.file, quarantine);
        chmodSync(quarantine, 0o600);
        console.error(
          "akho-backend: corrupt secrets file quarantined at " + quarantine,
        );
      } catch {}
      return {};
    }
  }
  private encrypt(value: string, key: Buffer = this.key()): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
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
    const entries = Object.entries(all);
    if (entries.length === 0) {
      this.key();
      return all;
    }
    const existing = this.existingKey();
    if (!existing) {
      const legacy = this.legacyKey();
      if (!legacy) {
        throw new Error(
          "secret store key is missing but encrypted secrets exist, refusing to generate a replacement key",
        );
      }
      const plaintexts: Record<string, string> = {};
      for (const [name, packed] of entries) {
        try {
          plaintexts[name] = this.decrypt(packed, legacy);
        } catch {
          throw new Error(
            "secret store key is missing and legacy token cannot decrypt existing secrets, refusing to generate a replacement key, encrypted secrets preserved",
          );
        }
      }
      const backup = this.file + ".legacy-backup";
      atomicWrite0600(backup, readFileSync(this.file, "utf8"));
      const key = randomBytes(32);
      const next: Record<string, string> = {};
      for (const [name, value] of Object.entries(plaintexts)) {
        next[name] = this.encrypt(value, key);
        if (this.decrypt(next[name], key) !== value) {
          rmSync(backup, { force: true });
          throw new Error(
            "secret store legacy migration verification failed, encrypted secrets preserved",
          );
        }
      }
      try {
        atomicWrite0600(this.keyFile, key.toString("base64") + "\n");
        this.write(next);
      } catch (error) {
        rmSync(this.keyFile, { force: true });
        throw error;
      }
      rmSync(backup, { force: true });
      return next;
    }
    const legacy = this.legacyKey();
    if (!legacy) return all;
    let changed = false;
    const next = { ...all };
    for (const [name, packed] of entries) {
      try {
        this.decrypt(packed, existing);
      } catch {
        try {
          next[name] = this.encrypt(this.decrypt(packed, legacy), existing);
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
    return this.withLock(() => Object.keys(this.read()).sort());
  }
  set(name: string, value: string) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new Error("invalid secret name");
    }
    this.withLock(() => {
      const all = this.migrateLegacy(this.read());
      all[name] = this.encrypt(value);
      this.write(all);
    });
  }
  delete(name: string) {
    this.withLock(() => {
      const all = this.migrateLegacy(this.read());
      delete all[name];
      this.write(all);
    });
  }
  env(): Record<string, string> {
    return this.withLock(() => {
      const out: Record<string, string> = {};
      for (const [name, packed] of Object.entries(
        this.migrateLegacy(this.read()),
      )) {
        try {
          out[name] = this.decrypt(packed, this.key());
        } catch {
          console.error(`akho-backend: cannot decrypt secret ${name}`);
        }
      }
      return out;
    });
  }
}
