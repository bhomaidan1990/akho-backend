import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  const body = Buffer.concat([cipher.update("legacy-value", "utf8"), cipher.final()]);
  const packed = [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(".");
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ OLD_KEY: packed }));
  const store = new SecretStoreFile(dir, "old-token");
  assert.equal(store.env().OLD_KEY, "legacy-value");
  const rotated = new SecretStoreFile(dir, "new-token");
  assert.equal(rotated.env().OLD_KEY, "legacy-value");
  assert.ok(!readFileSync(join(dir, "secrets.json"), "utf8").includes("legacy-value"));
});
