import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadOptions } from "./configuration.ts";

test("bootstrap options compose bind, origins, and token file", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-bootstrap-"));
  try {
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "test-token\n", { mode: 0o600 });
    const options = loadOptions({
      AKHO_DATA_DIR: dir,
      AKHO_HOST: "127.0.0.1",
      AKHO_PORT: "18080",
      AKHO_TOKEN_FILE: tokenFile,
      AKHO_WORKSPACES: dir,
      AKHO_PAIRING_CODE: "ABCD2345",
      AKHO_ALLOWED_ORIGINS: "http://127.0.0.1:8090, http://localhost:8090",
      HOME: dir,
    });
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, 18080);
    assert.equal(options.token, "test-token");
    assert.deepEqual(options.allowedOrigins, [
      "http://127.0.0.1:8090",
      "http://localhost:8090",
    ]);
    assert.equal(options.ollamaUrl, "");
    assert.equal(options.llamarackUrl, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap generates persisted token and pairing code with 0600", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-bootstrap-"));
  try {
    const options = loadOptions({
      AKHO_DATA_DIR: dir,
      AKHO_WORKSPACES: dir,
      HOME: dir,
    });
    assert.ok(options.token.length >= 32);
    assert.equal(statSync(join(dir, "token")).mode & 0o777, 0o600);
    assert.ok(options.pairingCodePath);
    assert.equal(statSync(options.pairingCodePath).mode & 0o777, 0o600);
    const again = loadOptions({
      AKHO_DATA_DIR: dir,
      AKHO_WORKSPACES: dir,
      AKHO_PAIRING_CODE: "ABCD2345",
      HOME: dir,
    });
    assert.equal(again.token, options.token);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ollama url ignored unless AKHO_LEGACY_OLLAMA=1 explicit", () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-bootstrap-"));
  try {
    const base = { AKHO_DATA_DIR: dir, AKHO_WORKSPACES: dir, HOME: dir, AKHO_PAIRING_CODE: "ABCD2345", OLLAMA_URL: "http://127.0.0.1:11434" };
    assert.equal(loadOptions(base).ollamaUrl, "");
    assert.equal(loadOptions({ ...base, AKHO_LEGACY_OLLAMA: "0" }).ollamaUrl, "");
    assert.equal(loadOptions({ ...base, AKHO_LEGACY_OLLAMA: "1" }).ollamaUrl, "http://127.0.0.1:11434");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
