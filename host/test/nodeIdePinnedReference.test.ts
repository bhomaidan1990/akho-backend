import assert from "node:assert/strict";
import {
  execFileSync,
} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";

import { NodeIde } from "../engine/NodeIde.ts";
import { WorkspaceFsPolicyError } from "../security/workspaceFsPolicy.ts";

const roots: string[] = [];

function createPinnedRepository(): {
  workspace: string;
  repository: string;
  ide: NodeIde;
  prompts: Array<{ message: string; actions: unknown[] }>;
} {
  const base = mkdtempSync(path.join(tmpdir(), "akho-pinned-reference-"));
  roots.push(base);
  const workspace = path.join(base, "workspace");
  const repository = path.join(base, "reference");
  mkdirSync(workspace);
  mkdirSync(repository);
  mkdirSync(path.join(repository, "docs"));
  mkdirSync(path.join(repository, "private"));
  mkdirSync(path.join(repository, "docs", ".private"));
  writeFileSync(
    path.join(repository, "docs", "allowed.ts"),
    "export const marker = 'pinned_reference_search_marker';\n",
  );
  writeFileSync(
    path.join(repository, "docs", ".env"),
    "PINNED_REFERENCE_SECRET=pinned_reference_search_marker\n",
  );
  writeFileSync(
    path.join(repository, "docs", ".private", "secret.ts"),
    "export const secret = 'pinned_reference_search_marker';\n",
  );
  writeFileSync(
    path.join(repository, "private", "secret.ts"),
    "export const secret = 'pinned_reference_search_marker';\n",
  );
  writeFileSync(
    path.join(repository, "outside.ts"),
    "export const outside = 'pinned_reference_search_marker';\n",
  );

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "--initial-branch=main");
  git("config", "user.name", "Akho Test");
  git("config", "user.email", "akho-test@example.invalid");
  git("add", ".");
  git("commit", "-m", "fixture");
  git("remote", "add", "origin", "https://github.com/example/pinned-reference.git");

  const prompts: Array<{ message: string; actions: unknown[] }> = [];
  const ide = new NodeIde(pathToFileURL(workspace).href);
  (ide as any).showToast = async (
    _type: string,
    message: string,
    ...actions: unknown[]
  ) => {
    prompts.push({ message, actions });
    return "Allow";
  };
  return { workspace, repository, ide, prompts };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pinned repository inspection uses explicit read-only root approval", async () => {
  const { repository, ide, prompts } = createPinnedRepository();
  const uri = pathToFileURL(repository).href;

  const metadata = await ide.inspectPinnedReferenceRepository(uri);

  assert.equal(metadata.rootPath, repository);
  assert.match(metadata.commit, /^[a-f0-9]{40}$/);
  assert.equal(
    metadata.origin,
    "https://github.com/example/pinned-reference.git",
  );
  assert.equal(metadata.status, "");
  assert.equal(metadata.branch, "main");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /read-only access/i);

  // The approval is scoped to this root and lasts for the IDE instance.
  const secondRead = await ide.inspectPinnedReferenceRepository(uri);
  assert.equal(secondRead.commit, metadata.commit);
  assert.equal(prompts.length, 1);
});

test("approved pinned search is confined to allowed directories and global security ignores", async () => {
  const { repository, ide, prompts } = createPinnedRepository();
  const uri = pathToFileURL(repository).href;

  await ide.inspectPinnedReferenceRepository(uri);
  const result = await ide.searchPinnedReferenceRepository(
    "pinned_reference_search_marker",
    10,
    uri,
    ["docs/"],
  );

  assert.match(result, /docs\/allowed\.ts/);
  assert.doesNotMatch(result, /outside\.ts/);
  assert.doesNotMatch(result, /private\/secret\.ts/);
  assert.doesNotMatch(result, /\.env/);
  assert.doesNotMatch(result, /\.private/);
  assert.equal(prompts.length, 1);
});

test("denied external root approval prevents Git inspection and source search", async () => {
  const { repository, ide, prompts } = createPinnedRepository();
  (ide as any).showToast = async (
    _type: string,
    _message: string,
    ...actions: unknown[]
  ) => {
    prompts.push({ message: "denied", actions });
    return "Deny";
  };
  const uri = pathToFileURL(repository).href;

  await assert.rejects(
    () => ide.inspectPinnedReferenceRepository(uri),
    (error: unknown) =>
      error instanceof WorkspaceFsPolicyError &&
      error.reason === "path is outside every registered root",
  );
  await assert.rejects(
    () =>
      ide.searchPinnedReferenceRepository(
        "pinned_reference_search_marker",
        10,
        uri,
        ["docs/"],
      ),
    (error: unknown) =>
      error instanceof WorkspaceFsPolicyError &&
      error.reason === "path is outside every registered root",
  );
  assert.equal(prompts.length, 2);
});
