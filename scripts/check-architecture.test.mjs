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

function run(dir, env = {}) {
  return spawnSync("node", ["scripts/check-architecture.mjs"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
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

test("checker rejects cycle crossing architecture and legacy boundary", () => {
  const dir = fixture({
    "modules/a.ts": 'import "../legacy/b";\n',
    "legacy/b.ts": 'import "../modules/a";\n',
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cross-boundary cycle/);
    assert.match(result.stderr, /modules\/a\.ts/);
    assert.match(result.stderr, /legacy\/b\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker passes only baseline-tracked cycle groups", () => {
  const files = {
    "legacy/a.ts": 'import "./b";\n',
    "legacy/b.ts": 'import "./a";\n',
  };
  const untracked = fixture(files);
  try {
    assert.equal(run(untracked).status, 1);
  } finally {
    rmSync(untracked, { recursive: true, force: true });
  }
  const tracked = fixture({
    ...files,
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [["legacy/a.ts", "legacy/b.ts"]],
    }),
  });
  try {
    const result = run(tracked);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 tracked baseline cycle groups/);
  } finally {
    rmSync(tracked, { recursive: true, force: true });
  }
});

test("architecture cycle in baseline still fails", () => {
  const dir = fixture({
    "modules/a.ts": 'import "./b";\n',
    "modules/b.ts": 'import "./a";\n',
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [["modules/a.ts", "modules/b.ts"]],
    }),
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /architecture cycle/);
    assert.match(result.stderr, /baseline cannot accept/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-boundary cycle in baseline still fails", () => {
  const dir = fixture({
    "modules/a.ts": 'import "../legacy/b";\n',
    "legacy/b.ts": 'import "../modules/a";\n',
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [["legacy/b.ts", "modules/a.ts"]],
    }),
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cross-boundary cycle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker includes type-only imports in boundary checks", () => {
  for (const source of [
    'import type { X } from "../server/transport/http/middleware";\n',
    'import { type X } from "../server/transport/http/middleware";\n',
    'export type { X } from "../server/transport/http/middleware";\n',
    'export { type X } from "../server/transport/http/middleware";\n',
    'type X = import("../server/transport/http/middleware").X;\n',
  ]) {
    const dir = fixture({
      "modules/a.ts": source,
      "server/transport/http/middleware.ts": "export type X = 1;\n",
    });
    try {
      const result = run(dir);
      assert.equal(result.status, 1, source);
      assert.match(result.stderr, /forbidden dependency direction/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("type-only cycle is not a runtime cycle", () => {
  const dir = fixture({
    "modules/a.ts": 'import type { B } from "./b";\nexport type A = B;\n',
    "modules/b.ts": 'import type { A } from "./a";\nexport type B = A;\n',
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checker rejects unresolved and legacy type-only imports", () => {
  const dir = fixture({
    "modules/a.ts":
      'import type { X } from "./missing";\nimport type { Y } from "../autocomplete/x";\n',
    "autocomplete/x.ts": "export type Y = 1;\n",
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unresolved/);
    assert.match(result.stderr, /imports legacy area/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy importer ratchet counts type-only imports and stale entries", () => {
  const files = {
    "core.ts":
      'import type { X } from "./autocomplete/x";\nexport type Y = X;\n',
    "autocomplete/x.ts": "export type X = 1;\n",
  };
  const untracked = fixture({
    ...files,
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [],
      legacyImporters: [],
      legacyFiles: ["autocomplete/x.ts"],
    }),
  });
  try {
    const result = run(untracked);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /NEW VIOLATION legacy importer core\.ts/);
  } finally {
    rmSync(untracked, { recursive: true, force: true });
  }
  const tracked = fixture({
    ...files,
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [],
      legacyImporters: ["core.ts"],
      legacyFiles: ["autocomplete/x.ts"],
    }),
  });
  try {
    assert.equal(run(tracked).status, 0, run(tracked).stderr);
  } finally {
    rmSync(tracked, { recursive: true, force: true });
  }
  const stale = fixture({
    ...files,
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [],
      legacyImporters: ["core.ts", "gone.ts"],
      legacyFiles: ["autocomplete/x.ts"],
    }),
  });
  try {
    const result = run(stale);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /STALE BASELINE legacy importer/);
  } finally {
    rmSync(stale, { recursive: true, force: true });
  }
});

test("legacy file inventory ratchet rejects new Continue surface", () => {
  const dir = fixture({
    "autocomplete/x.ts": "export const x = 1;\n",
    "autocomplete/new.ts": "export const y = 1;\n",
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [],
      legacyImporters: [],
      legacyFiles: ["autocomplete/x.ts"],
    }),
  });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /NEW VIOLATION legacy file autocomplete\/new\.ts/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baseline growth against base ref is rejected, shrinking passes", () => {
  const dir = fixture({
    "autocomplete/x.ts": "export const x = 1;\n",
    "scripts/architecture-baseline.json": JSON.stringify({
      legacyCycleGroups: [],
      legacyImporters: [],
      legacyFiles: ["autocomplete/x.ts"],
    }),
  });
  const git = (args) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
      {
        cwd: dir,
        encoding: "utf8",
      },
    ).trim();
  try {
    git(["commit", "-q", "-m", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "core.ts"), 'import "./autocomplete/x";\n');
    writeFileSync(
      join(dir, "scripts/architecture-baseline.json"),
      JSON.stringify({
        legacyCycleGroups: [],
        legacyImporters: ["core.ts"],
        legacyFiles: ["autocomplete/x.ts"],
      }),
    );
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "grow"]);
    const grown = run(dir, { ARCH_CHECK_BASE_REF: base });
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /BASELINE GROWTH legacy importer core\.ts/);
    const shrunk = run(dir, { ARCH_CHECK_BASE_REF: "HEAD" });
    assert.equal(shrunk.status, 0, shrunk.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
