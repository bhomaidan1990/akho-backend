import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "akho-arch-check-"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(
    new URL("./check-architecture.mjs", import.meta.url),
    join(dir, "scripts/check-architecture.mjs"),
  );
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}

function run(dir) {
  return spawnSync("node", ["scripts/check-architecture.mjs"], {
    cwd: dir,
    encoding: "utf8",
  });
}

test("checker rejects forbidden dependency direction with import path", () => {
  const dir = fixture({
    "modules/a.ts": 'import "../server/transport/http/middleware";\n',
    "server/transport/http/middleware.ts": "export const x = 1;\n",
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /modules\/a\.ts/);
    assert.match(result.stderr, /forbidden dependency direction/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker rejects architecture cycle and legacy import", () => {
  const dir = fixture({
    "modules/a.ts": 'import "./b";\nimport "../autocomplete/x";\n',
    "modules/b.ts": 'import "./a";\n',
    "autocomplete/x.ts": "export const x = 1;\n",
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /architecture cycle/);
    assert.match(result.stderr, /imports legacy area/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker passes clean architecture graph", () => {
  const dir = fixture({
    "modules/a.ts": 'import "../shared/b";\n',
    "shared/b.ts": "export const b = 1;\n",
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /architecture check PASS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
