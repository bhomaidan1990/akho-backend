/**
 * safeFs — TOCTOU-mitigating filesystem operations on policy-authorized
 * paths (companion to workspaceFsPolicy, ADR-01).
 *
 * workspaceFsPolicy.authorize() returns the canonical (realpath) path, but
 * check-then-open by name is still racy: a local actor who can write to
 * the workspace concurrently could swap a path component for a symlink
 * between the check and the open. These helpers narrow that window:
 *
 * - Reads/stats open the canonical path with `O_NOFOLLOW` (POSIX) and
 *   then verify, before returning any data, that (a) re-authorizing the
 *   original target still yields the same canonical path and (b) the
 *   opened fd's dev+inode match a fresh lstat of that path and it is not
 *   a symlink. Data is read from the fd, which pins the inode: later
 *   path swaps cannot redirect the read.
 * - Writes go to a random temp sibling created `O_CREAT|O_EXCL|O_NOFOLLOW`,
 *   are fsynced, and are renamed over the destination only after
 *   re-authorizing the target and verifying the parent directory's
 *   dev+inode are unchanged since before the temp was created.
 * - Listings verify the directory fd the same way and re-verify after
 *   readdir; a swap mid-listing discards the result.
 * - Deletes re-authorize and compare dev+inode immediately before unlink.
 *
 * Residual risk (NOT eliminated): Node/Electron have no portable
 * openat2/dirfd-relative open, so intermediate components are still
 * resolved by name at open/rename/unlink time. A swap in the final
 * instant before rename/unlink, or of an intermediate directory before
 * the open that also defeats the re-authorization/inode comparison
 * (e.g. replaced by a different in-workspace directory), can still
 * redirect the operation within the checks' blind spot. On Windows
 * `O_NOFOLLOW` is unavailable and junction/reparse-point behavior is
 * unverified. This is mitigation against a concurrent local writer, not
 * a sandbox; do not describe it as closing TOCTOU.
 */
import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import {
  isManagedPlanFileRelativePath,
  WorkspaceFsPolicyError,
  type AuthorizedPath,
  type WorkspaceFsPolicy,
} from "./workspaceFsPolicy.ts";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

function swapped(): WorkspaceFsPolicyError {
  return new WorkspaceFsPolicyError(
    "path changed between authorization and open (possible symlink swap)",
  );
}

async function verifyOpened(
  policy: WorkspaceFsPolicy,
  target: string,
  intent: "read" | "list",
  authorized: AuthorizedPath,
  handle: FileHandle,
): Promise<void> {
  const fdStat = await handle.stat();
  // Re-authorize the original spelling: a swapped component pointing
  // outside (or at a sensitive path) denies or canonicalizes elsewhere.
  if (policy.authorize(target, intent) !== authorized) {
    throw swapped();
  }
  const pathStat = await lstat(authorized);
  if (
    pathStat.isSymbolicLink() ||
    pathStat.dev !== fdStat.dev ||
    pathStat.ino !== fdStat.ino
  ) {
    throw swapped();
  }
}

/**
 * Open an authorized file for reading. The returned handle pins the
 * verified inode; callers must read from it, never re-open by name.
 */
export async function openAuthorizedFile(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<FileHandle> {
  const authorized = policy.authorize(target, "read");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "read", authorized, handle);
    if (!(await handle.stat()).isFile()) {
      throw new WorkspaceFsPolicyError("not a regular file");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<string> {
  const handle = await openAuthorizedFile(policy, target);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readAuthorizedBytes(
  policy: WorkspaceFsPolicy,
  target: string,
  maxBytes?: number,
): Promise<Uint8Array> {
  const handle = await openAuthorizedFile(policy, target);
  try {
    if (maxBytes !== undefined) {
      // Cap via stat on the pinned fd, before reading into memory.
      const { size } = await handle.stat();
      if (size > maxBytes) {
        throw new WorkspaceFsPolicyError(
          `file is ${size} bytes, over the ${maxBytes}-byte limit; downscale it first (e.g. ImageMagick convert -resize 1024x) and read the smaller copy`,
        );
      }
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function statAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<{ mtimeMs: number; size: number }> {
  const authorized = policy.authorize(target, "read");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "read", authorized, handle);
    const stats = await handle.stat();
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function listAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<Dirent[]> {
  const authorized = policy.authorize(target, "list");
  const handle = await open(
    authorized,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    await verifyOpened(policy, target, "list", authorized, handle);
    if (!(await handle.stat()).isDirectory()) {
      throw new WorkspaceFsPolicyError("not a directory");
    }
    const entries = await readdir(authorized, { withFileTypes: true });
    // readdir resolves by name; if the directory was swapped while
    // listing, discard rather than leak the replacement's entry names.
    await verifyOpened(policy, target, "list", authorized, handle);
    return entries;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function writeAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
  contents: string,
): Promise<void> {
  const authorized = policy.authorize(target, "write");
  const parent = dirname(authorized);
  await mkdir(parent, { recursive: true });
  // mkdir by name is itself racy; the destination must still authorize
  // to the same canonical path before anything is created.
  if (policy.authorize(target, "write") !== authorized) {
    throw swapped();
  }
  const parentHandle = await open(
    parent,
    constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  const tmp = `${authorized}.continue-tmp-${randomUUID()}`;
  try {
    const parentStat = await parentHandle.stat();
    if (!parentStat.isDirectory()) {
      throw new WorkspaceFsPolicyError("parent is not a directory");
    }
    const existing = await lstat(authorized).catch(() => undefined);
    if (existing?.isSymbolicLink()) {
      throw swapped();
    }
    const handle = await open(
      tmp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, existing ? existing.mode & 0o777 : 0o644);
    // Final check immediately before the rename: same authorization,
    // same parent inode, destination not swapped for a symlink.
    if (policy.authorize(target, "write") !== authorized) {
      throw swapped();
    }
    const parentNow = await lstat(parent);
    if (
      parentNow.isSymbolicLink() ||
      parentNow.dev !== parentStat.dev ||
      parentNow.ino !== parentStat.ino
    ) {
      throw swapped();
    }
    const destinationNow = await lstat(authorized).catch(() => undefined);
    if (destinationNow?.isSymbolicLink()) {
      throw swapped();
    }
    await rename(tmp, authorized);
    await parentHandle.sync().catch(() => undefined);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  } finally {
    await parentHandle.close().catch(() => undefined);
  }
}

export async function deleteAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<void> {
  const authorized = policy.authorize(target, "delete");
  const before = await lstat(authorized);
  if (before.isSymbolicLink()) {
    throw swapped();
  }
  if (policy.authorize(target, "delete") !== authorized) {
    throw swapped();
  }
  const now = await lstat(authorized);
  if (
    now.isSymbolicLink() ||
    now.dev !== before.dev ||
    now.ino !== before.ino
  ) {
    throw swapped();
  }
  await unlink(authorized);
}

/**
 * Rename a file inside the workspace, no-overwrite (#151). Both paths
 * are authorized for write; the source must be a regular file, not a
 * symlink, and the destination must not exist. link+unlink gives
 * no-overwrite semantics rename() lacks on POSIX: if the destination
 * appears in the race window, link fails with EEXIST instead of
 * clobbering it. Parent inodes and authorizations are re-verified
 * immediately before the link, same mitigation shape as delete/write.
 */
export async function renameAuthorized(
  policy: WorkspaceFsPolicy,
  oldTarget: string,
  newTarget: string,
): Promise<void> {
  const oldAuthorized = policy.authorize(oldTarget, "write");
  const newAuthorized = policy.authorize(newTarget, "write");
  const lexicalSource = await lstat(policy.lexicalPath(oldTarget)).catch(
    () => undefined,
  );
  if (lexicalSource?.isSymbolicLink()) {
    throw new WorkspaceFsPolicyError(
      "rename source is a symlink; rename the real file instead",
    );
  }
  const before = await lstat(oldAuthorized);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new WorkspaceFsPolicyError("rename source is not a regular file");
  }
  const destinationBefore = await lstat(newAuthorized).catch(() => undefined);
  if (destinationBefore) {
    throw new WorkspaceFsPolicyError(
      "rename destination already exists; rename never overwrites",
    );
  }
  const newParent = dirname(newAuthorized);
  const parentBefore = await lstat(newParent);
  if (parentBefore.isSymbolicLink() || !parentBefore.isDirectory()) {
    throw new WorkspaceFsPolicyError(
      "rename destination parent is not a directory",
    );
  }
  if (
    policy.authorize(oldTarget, "write") !== oldAuthorized ||
    policy.authorize(newTarget, "write") !== newAuthorized
  ) {
    throw swapped();
  }
  const now = await lstat(oldAuthorized);
  if (
    now.isSymbolicLink() ||
    now.dev !== before.dev ||
    now.ino !== before.ino
  ) {
    throw swapped();
  }
  const parentNow = await lstat(newParent);
  if (
    parentNow.isSymbolicLink() ||
    parentNow.dev !== parentBefore.dev ||
    parentNow.ino !== parentBefore.ino
  ) {
    throw swapped();
  }
  await link(oldAuthorized, newAuthorized);
  try {
    await unlink(oldAuthorized);
  } catch (error) {
    // Roll back the link so a failed rename leaves one copy, not two.
    await unlink(newAuthorized).catch(() => undefined);
    throw error;
  }
}

export async function createAuthorizedText(
  policy: WorkspaceFsPolicy,
  target: string,
  contents: string,
): Promise<void> {
  policy.authorize(target, "write");
  const temporary = `${target}.continue-create-${randomUUID()}`;
  try {
    await writeAuthorizedText(policy, temporary, contents);
    await renameAuthorized(policy, temporary, target);
  } catch (error) {
    await deleteAuthorized(policy, temporary).catch(() => undefined);
    throw error;
  }
}

const MANAGED_PLAN_GITIGNORE = ".continue/plans/.gitignore";
const MANAGED_PLAN_MAX_CHARS = 4 * 1024 * 1024;

function managedPlanMetaId(contents: string): string | undefined {
  const lines = contents.split("\n");
  const objectiveIndex = lines.findIndex(
    (line) => line.trim() === "## Objective",
  );
  const header = lines
    .slice(0, objectiveIndex === -1 ? lines.length : objectiveIndex)
    .join("\n");
  const marker = "<!-- continue-plan:";
  const start = header.lastIndexOf(marker);
  if (start === -1) return undefined;
  let index = start + marker.length;
  while (index < header.length && /\s/.test(header[index])) index++;
  if (header[index] !== "{") {
    throw new WorkspaceFsPolicyError("managed PLAN.md metadata is malformed");
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; index < header.length; index++) {
    const char = header[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) {
    throw new WorkspaceFsPolicyError("managed PLAN.md metadata is malformed");
  }
  const jsonEnd = index + 1;
  const close = header.indexOf("-->", jsonEnd);
  if (close === -1 || header.slice(jsonEnd, close).trim() !== "") {
    throw new WorkspaceFsPolicyError("managed PLAN.md metadata is malformed");
  }
  let meta: unknown;
  try {
    meta = JSON.parse(header.slice(start + marker.length, jsonEnd).trim());
  } catch {
    throw new WorkspaceFsPolicyError("managed PLAN.md metadata is malformed");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new WorkspaceFsPolicyError("managed PLAN.md metadata is malformed");
  }
  const id = (meta as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function exactManagedPolicy(
  policy: WorkspaceFsPolicy,
  expected: string,
): WorkspaceFsPolicy {
  return {
    authorize(target, intent) {
      const authorized = policy.authorize(target, intent);
      if (authorized !== expected) {
        throw new WorkspaceFsPolicyError(
          "managed plan path is not the exact canonical plan file",
        );
      }
      return authorized;
    },
    lexicalPath: (target) => policy.lexicalPath(target),
    isHiddenEntryName: (name) => policy.isHiddenEntryName(name),
  };
}

async function assertManagedTarget(
  policy: WorkspaceFsPolicy,
  target: string,
  segments: string[],
  expected: string,
  intent: "write" | "delete" = "write",
): Promise<boolean> {
  const lexicalRoot = policy.lexicalPath(".");
  for (let count = 1; count < segments.length; count++) {
    const ancestor = join(lexicalRoot, ...segments.slice(0, count));
    const stat = await lstat(ancestor).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new WorkspaceFsPolicyError(
        "managed plan parent is not a regular directory",
      );
    }
  }
  const existing = await lstat(policy.lexicalPath(target)).catch(
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    },
  );
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new WorkspaceFsPolicyError(
      "managed plan target is not a regular file",
    );
  }
  if (policy.authorize(target, intent) !== expected) {
    throw new WorkspaceFsPolicyError(
      "managed plan path is not the exact canonical plan file",
    );
  }
  return existing !== undefined;
}

function classifyManagedPlanTarget(
  policy: WorkspaceFsPolicy,
  target: string,
): { segments: string[]; isGitignore: boolean } {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.includes("\0") ||
    /[\\/]$/.test(target)
  ) {
    throw new WorkspaceFsPolicyError("managed plan path is malformed");
  }
  const rawSegments = target.split(/[\\/]/).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  if (rawSegments.includes("..")) {
    throw new WorkspaceFsPolicyError(
      "managed plan path must not contain traversal",
    );
  }
  const lexicalRoot = policy.lexicalPath(".");
  const rel = relative(lexicalRoot, policy.lexicalPath(target));
  const segments = rel.split(sep);
  const relPosix = segments.join("/");
  const isGitignore = relPosix === MANAGED_PLAN_GITIGNORE;
  if (!isGitignore && !isManagedPlanFileRelativePath(relPosix)) {
    throw new WorkspaceFsPolicyError(
      "managed plan access is limited to .continue/plans/<id>/PLAN.md and .continue/plans/.gitignore",
    );
  }
  return { segments, isGitignore };
}

export async function writeManagedPlanAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
  contents: string,
): Promise<void> {
  const { segments, isGitignore } = classifyManagedPlanTarget(policy, target);
  if (
    typeof contents !== "string" ||
    contents.length === 0 ||
    contents.length > MANAGED_PLAN_MAX_CHARS ||
    contents.includes("\0")
  ) {
    throw new WorkspaceFsPolicyError("managed plan contents are malformed");
  }
  let normalized = contents;
  if (isGitignore) {
    if (contents !== "*" && contents !== "*\n") {
      throw new WorkspaceFsPolicyError(
        "managed plan .gitignore contents must be exactly *",
      );
    }
    normalized = "*\n";
  } else if (managedPlanMetaId(contents) !== segments[2]) {
    throw new WorkspaceFsPolicyError(
      "managed PLAN.md metadata id must match the plan path",
    );
  }
  const canonicalRoot = policy.authorize(".", "list");
  const expected = join(canonicalRoot, ...segments);
  await assertManagedTarget(policy, target, segments, expected);
  if (!isGitignore) {
    const gitignoreSegments = MANAGED_PLAN_GITIGNORE.split("/");
    const gitignoreExpected = join(canonicalRoot, ...gitignoreSegments);
    const gitignoreExists = await assertManagedTarget(
      policy,
      MANAGED_PLAN_GITIGNORE,
      gitignoreSegments,
      gitignoreExpected,
    );
    if (!gitignoreExists) {
      await writeAuthorizedText(
        exactManagedPolicy(policy, gitignoreExpected),
        MANAGED_PLAN_GITIGNORE,
        "*\n",
      );
    }
  }
  await writeAuthorizedText(
    exactManagedPolicy(policy, expected),
    target,
    normalized,
  );
}

export async function deleteManagedPlanAuthorized(
  policy: WorkspaceFsPolicy,
  target: string,
): Promise<void> {
  const { segments, isGitignore } = classifyManagedPlanTarget(policy, target);
  if (isGitignore) {
    throw new WorkspaceFsPolicyError(
      "managed plan delete is limited to .continue/plans/<id>/PLAN.md",
    );
  }
  const canonicalRoot = policy.authorize(".", "list");
  const expected = join(canonicalRoot, ...segments);
  await assertManagedTarget(policy, target, segments, expected, "delete");
  const parent = dirname(policy.lexicalPath(target));
  const parentBefore = await lstat(parent).catch(() => undefined);
  await deleteAuthorized(exactManagedPolicy(policy, expected), target);
  if (
    parentBefore &&
    !parentBefore.isSymbolicLink() &&
    parentBefore.isDirectory()
  ) {
    const parentNow = await lstat(parent).catch(() => undefined);
    const parentRel = segments.slice(0, 3).join("/");
    if (
      parentNow &&
      !parentNow.isSymbolicLink() &&
      parentNow.dev === parentBefore.dev &&
      parentNow.ino === parentBefore.ino &&
      policy.authorize(parentRel, "list") ===
        join(canonicalRoot, ...segments.slice(0, 3))
    ) {
      await rmdir(parent).catch(() => undefined);
    }
  }
}
