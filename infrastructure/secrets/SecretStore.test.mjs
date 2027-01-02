import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  rmSync,
  mkdtempSync,
  readFileSync,
  statSync,
  existsSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SecretStoreFile } from "./SecretStore.ts";

test("independent key survives auth token rotation, atomic 0600 writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const store = new SecretStoreFile(dir, "token-one");
  store.set("EXAMPLE_KEY", "value-one");
  assert.equal(statSync(join(dir, "secrets.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "secrets.key")).mode & 0o777, 0o600);
  const rotated = new SecretStoreFile(dir, "token-two");
  assert.equal(rotated.env().EXAMPLE_KEY, "value-one");
  rotated.delete("EXAMPLE_KEY");
  assert.equal(statSync(join(dir, "secrets.json")).mode & 0o777, 0o600);
  assert.deepEqual(rotated.names(), []);
});

test("legacy token-derived secrets migrate to independent key", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const legacyKey = createHash("sha256").update("old-token").digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey, iv);
  const body = Buffer.concat([
    cipher.update("legacy-value", "utf8"),
    cipher.final(),
  ]);
  const packed = [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(".");
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ OLD_KEY: packed }));
  const store = new SecretStoreFile(dir, "old-token");
  assert.equal(store.env().OLD_KEY, "legacy-value");
  const rotated = new SecretStoreFile(dir, "new-token");
  assert.equal(rotated.env().OLD_KEY, "legacy-value");
  assert.ok(
    !readFileSync(join(dir, "secrets.json"), "utf8").includes("legacy-value"),
  );
});

test("corrupt secrets file is quarantined, not silently overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  writeFileSync(join(dir, "secrets.json"), "{not json", { mode: 0o600 });
  const store = new SecretStoreFile(dir, "token");
  assert.deepEqual(store.names(), []);
  store.set("NEW_KEY", "value");
  assert.equal(store.env().NEW_KEY, "value");
});

test("concurrent writers do not lose each other secrets", async () => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const script =
    "import { SecretStoreFile } from " +
    JSON.stringify(new URL("./SecretStore.ts", import.meta.url).href) +
    "; const s = new SecretStoreFile(process.argv[1], process.argv[2]);" +
    " for (let i = 0; i < 20; i++) s.set(process.argv[3], process.argv[4] + i);";
  const run = (name, prefix) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, dir, "token", name, prefix],
        { stdio: "inherit" },
      );
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("exit " + code)),
      );
    });
  await Promise.all([run("KEY_A", "a"), run("KEY_B", "b")]);
  const env = new SecretStoreFile(dir, "token").env();
  assert.equal(env.KEY_A, "a19");
  assert.equal(env.KEY_B, "b19");
});

test("concurrent init and legacy migration share the write lock", async () => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const legacyKey = createHash("sha256").update("old-token").digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey, iv);
  const body = Buffer.concat([
    cipher.update("legacy-value", "utf8"),
    cipher.final(),
  ]);
  const packed = [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(".");
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ OLD_KEY: packed }));
  const script =
    "import { SecretStoreFile } from " +
    JSON.stringify(new URL("./SecretStore.ts", import.meta.url).href) +
    '; const s = new SecretStoreFile(process.argv[1], "old-token");' +
    " for (let i = 0; i < 10; i++) {" +
    '   if (s.env().OLD_KEY !== "legacy-value") process.exit(2);' +
    "   s.set(process.argv[2], process.argv[3] + i);" +
    "   s.names();" +
    " }";
  const run = (name, prefix) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, dir, name, prefix],
        { stdio: "inherit" },
      );
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("exit " + code)),
      );
    });
  await Promise.all([
    run("KEY_A", "a"),
    run("KEY_B", "b"),
    run("KEY_C", "c"),
    run("KEY_D", "d"),
  ]);
  const env = new SecretStoreFile(dir, "rotated-token").env();
  assert.equal(env.OLD_KEY, "legacy-value");
  assert.equal(env.KEY_A, "a9");
  assert.equal(env.KEY_B, "b9");
  assert.equal(env.KEY_C, "c9");
  assert.equal(env.KEY_D, "d9");
});

test("simultaneous stale lock reclamation keeps mutual exclusion", async () => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const lock = join(dir, "secrets.lock");
  writeFileSync(lock, "dead-owner", { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const script =
    "import { SecretStoreFile } from " +
    JSON.stringify(new URL("./SecretStore.ts", import.meta.url).href) +
    '; const s = new SecretStoreFile(process.argv[1], "token");' +
    " for (let i = 0; i < 10; i++) s.set(process.argv[2], process.argv[3] + i);";
  const run = (name, prefix) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, dir, name, prefix],
        { stdio: "inherit" },
      );
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("exit " + code)),
      );
    });
  await Promise.all([
    run("KEY_A", "a"),
    run("KEY_B", "b"),
    run("KEY_C", "c"),
    run("KEY_D", "d"),
  ]);
  const env = new SecretStoreFile(dir, "token").env();
  assert.equal(env.KEY_A, "a9");
  assert.equal(env.KEY_B, "b9");
  assert.equal(env.KEY_C, "c9");
  assert.equal(env.KEY_D, "d9");
});

test("malformed or corrupted key fails closed and preserves ciphertext", () => {
  for (const bad of ["not-base64!!", Buffer.alloc(16).toString("base64"), ""]) {
    const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
    const store = new SecretStoreFile(dir, "token");
    store.set("EXAMPLE_KEY", "value-one");
    const ciphertext = readFileSync(join(dir, "secrets.json"), "utf8");
    writeFileSync(join(dir, "secrets.key"), bad + "\n", { mode: 0o600 });
    assert.throws(() => store.env(), /malformed/);
    assert.throws(() => store.set("OTHER_KEY", "x"), /malformed/);
    assert.equal(readFileSync(join(dir, "secrets.json"), "utf8"), ciphertext);
    assert.equal(readFileSync(join(dir, "secrets.key"), "utf8"), bad + "\n");
  }
});

test("missing key with existing ciphertext fails closed without legacy token", async () => {
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  new SecretStoreFile(dir, "token").set("EXAMPLE_KEY", "value-one");
  rmSync(join(dir, "secrets.key"));
  const store = new SecretStoreFile(dir);
  assert.throws(() => store.env(), /key is missing/);
  assert.equal(existsSync(join(dir, "secrets.key")), false);
});

test("stale lock with live owner is never reclaimed", async () => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  const sleeper = spawn(process.execPath, [
    "-e",
    "setTimeout(() => {}, 30000)",
  ]);
  try {
    const lock = join(dir, "secrets.lock");
    writeFileSync(lock, sleeper.pid + ":owner", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const store = new SecretStoreFile(dir, "token");
    assert.throws(() => store.set("EXAMPLE_KEY", "value"), /locked/);
    assert.equal(readFileSync(lock, "utf8"), sleeper.pid + ":owner");
  } finally {
    sleeper.kill();
  }
});

test("non-ENOENT secrets read error propagates and never overwrites", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  mkdirSync(join(dir, "secrets.json"));
  writeFileSync(join(dir, "secrets.json", "sentinel"), "keep-me");
  const store = new SecretStoreFile(dir, "token");
  assert.throws(() => store.names(), /EISDIR|illegal operation/i);
  assert.throws(
    () => store.set("EXAMPLE_KEY", "value"),
    /EISDIR|illegal operation/i,
  );
  assert.throws(() => store.delete("EXAMPLE_KEY"), /EISDIR|illegal operation/i);
  assert.throws(() => store.env(), /EISDIR|illegal operation/i);
  assert.equal(
    readFileSync(join(dir, "secrets.json", "sentinel"), "utf8"),
    "keep-me",
  );
  assert.equal(existsSync(join(dir, "secrets.key")), false);
});

function legacyPacked(value, token) {
  const legacyKey = createHash("sha256").update(token).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey, iv);
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(".");
}

test("missing key with correct legacy token migrates and stays readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  writeFileSync(
    join(dir, "secrets.json"),
    JSON.stringify({ EXAMPLE_KEY: legacyPacked("legacy-value", "old-token") }),
  );
  const store = new SecretStoreFile(dir, "old-token");
  assert.equal(store.env().EXAMPLE_KEY, "legacy-value");
  assert.equal(existsSync(join(dir, "secrets.key")), true);
  assert.equal(existsSync(join(dir, "secrets.json.legacy-backup")), false);
  assert.equal(new SecretStoreFile(dir).env().EXAMPLE_KEY, "legacy-value");
  assert.equal(
    new SecretStoreFile(dir, "rotated-token").env().EXAMPLE_KEY,
    "legacy-value",
  );
});

test("missing key with wrong legacy token generates no key and preserves ciphertext", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  writeFileSync(
    join(dir, "secrets.json"),
    JSON.stringify({ EXAMPLE_KEY: legacyPacked("legacy-value", "old-token") }),
  );
  const ciphertext = readFileSync(join(dir, "secrets.json"), "utf8");
  const store = new SecretStoreFile(dir, "wrong-token");
  assert.throws(() => store.env(), /legacy token cannot decrypt/);
  assert.throws(
    () => store.set("OTHER_KEY", "x"),
    /legacy token cannot decrypt/,
  );
  assert.throws(
    () => store.delete("EXAMPLE_KEY"),
    /legacy token cannot decrypt/,
  );
  assert.equal(existsSync(join(dir, "secrets.key")), false);
  assert.equal(existsSync(join(dir, "secrets.json.legacy-backup")), false);
  assert.equal(readFileSync(join(dir, "secrets.json"), "utf8"), ciphertext);
  assert.equal(
    new SecretStoreFile(dir, "old-token").env().EXAMPLE_KEY,
    "legacy-value",
  );
});

test("missing key with legacy token but independent ciphertext preserves ciphertext", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-secrets-"));
  new SecretStoreFile(dir, "token").set("EXAMPLE_KEY", "value-one");
  const ciphertext = readFileSync(join(dir, "secrets.json"), "utf8");
  rmSync(join(dir, "secrets.key"));
  const store = new SecretStoreFile(dir, "token");
  assert.throws(() => store.env(), /legacy token cannot decrypt/);
  assert.equal(existsSync(join(dir, "secrets.key")), false);
  assert.equal(readFileSync(join(dir, "secrets.json"), "utf8"), ciphertext);
});
