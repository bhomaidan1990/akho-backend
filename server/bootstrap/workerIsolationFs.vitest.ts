import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createWorkspaceFsPolicy } from "../../host/security/workspaceFsPolicy";
import { validateWorkerFileAccess } from "../../modules/orchestration/workerIsolation";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("worker file access with the real workspace policy", () => {
  function workspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-isolation-fs-"));
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-outside-fs-"),
    );
    dirs.push(root, outside);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export {};\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
    fs.symlinkSync(outside, path.join(root, "src", "escape"));
    const policy = createWorkspaceFsPolicy({
      workspaceRoot: root,
      onDeny: () => undefined,
    });
    return { root, policy };
  }

  it("read inside packet scope is authorized, symlink escape is denied", () => {
    const { root, policy } = workspace();
    expect(
      validateWorkerFileAccess({
        policy,
        path: "src/a.ts",
        intent: "read",
        kind: "read",
        filesInScope: ["src"],
      }),
    ).toBe(fs.realpathSync(path.join(root, "src", "a.ts")));
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "src/escape/secret.txt",
        intent: "read",
        kind: "read",
        filesInScope: ["src"],
      }),
    ).toThrow();
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "src/escape/new.ts",
        intent: "write",
        kind: "write",
        filesInScope: ["src"],
      }),
    ).toThrow();
  });
});
