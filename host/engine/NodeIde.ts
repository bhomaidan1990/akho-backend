import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rgPath } from "@vscode/ripgrep";
import type {
  FileStatsMap,
  FileType,
  IDE,
  IdeInfo,
  PinnedReferenceRepositoryMetadata,
  Range,
  SkillFs,
} from "../../internal/index.ts";
import {
  defaultIgnoresGlob,
  FileSystemIde,
  fileSearchIgnoresGlob,
} from "../../engine";
import ignore from "ignore";

import type {
  BrowserRequest,
  BrowserResult,
} from "../../internal/contracts/browser.ts";

import { IpcRequestError } from "../../shared/contracts/envelope";
import { getOrCreateInstallationId } from "../security/installationId";
import {
  executeArgv,
  executeRawShell,
  PROCESS_EXECUTION_LIMITS,
} from "../security/processExecution";
import {
  deleteAuthorized,
  deleteManagedPlanAuthorized,
  listAuthorized,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  statAuthorized,
  writeAuthorizedText,
  writeManagedPlanAuthorized,
} from "../security/safeFs.ts";
import {
  createWorkspaceFsPolicy,
  defaultContinueReadRoots,
  isContinueGlobalRoot,
  sensitivePathReason,
  WorkspaceFsPolicyError,
  type WorkspaceFsPolicy,
} from "../security/workspaceFsPolicy";

const NO_MATCHES =
  "No matches found. Build, secrets, etc. dirs and files are not included.";

/**
 * Fixed internal commands only (git, bundled ripgrep): argv form through
 * the sole spawn service (ADR-02), so they inherit the env allowlist (no
 * provider keys), timeout, output cap, and tree-kill. The executable is
 * never model-chosen, hence `allowWorkspaceExecutable` (the bundled rg
 * binary can live inside the workspace when developing Continue itself).
 * CWD confinement for the git helpers is PR-1.1's fs policy; the
 * model-reachable `subprocess` below confines cwd itself.
 */
async function runBounded(
  command: string,
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; maxOutputBytesPerStream?: number } = {},
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: { stdout: boolean; stderr: boolean };
  killReason?: "timeout" | "cancelled";
}> {
  const result = await executeArgv({
    executable: command,
    args,
    cwd,
    allowWorkspaceExecutable: true,
    timeoutMs: options.timeoutMs ?? 5_000,
    maxOutputBytesPerStream: options.maxOutputBytesPerStream ?? 256 * 1024,
    workspaceRoots: [cwd],
    context: { permissionMode: "argv", approver: "internal" },
  });
  return {
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
    killReason: result.killReason,
  };
}

function validateReferenceSearchPaths(paths: string[] | undefined): string[] {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 16) {
    throw new Error("Pinned reference includePaths must contain between 1 and 16 entries");
  }
  const normalized = paths.map((value) => {
    const candidate = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      !candidate ||
      candidate.startsWith("/") ||
      /^[A-Za-z]:/.test(candidate) ||
      /[\u0000-\u001f\u007f]/.test(candidate) ||
      candidate.split("/").some(
        (part) => !part || part === "." || part === "..",
      )
    ) {
      throw new Error("Pinned reference includePaths must be safe root-relative paths");
    }
    return candidate;
  });
  return [...new Set(normalized)];
}

async function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const result = await executeArgv({
    executable: command,
    args,
    cwd,
    allowWorkspaceExecutable: true,
    maxOutputBytesPerStream: PROCESS_EXECUTION_LIMITS.maxOutputBytesPerStream,
    context: { permissionMode: "argv", approver: "internal" },
  });
  return {
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function splitDiff(diff: string): string[] {
  return diff.split(/(?=diff --git a\/.* b\/.*)/).filter((d) => d.trim());
}

export class NodeIde extends FileSystemIde {
  /**
   * Sole path allow/deny entry point (ADR-01 / PR-1.1): every filesystem
   * path this IDE touches is authorized here first. The workspace root is
   * read/write; the global `~/.continue` root is read-only (config, rules,
   * skills) with the sensitive denylist still applied inside it. The
   * inherited FileSystemIde fs methods are all overridden below so no
   * unchecked path remains reachable through this class.
   */
  private readonly fsPolicy: WorkspaceFsPolicy;
  private readonly managedPlanPolicy: WorkspaceFsPolicy;
  private readonly readOnlyRoots = defaultContinueReadRoots();
  private readonly readApprovals = new Map<string, Promise<boolean>>();
  readonly userSkillFs: SkillFs;

  requestContextGrowth?: IDE["requestContextGrowth"];
  browserRequest?: (request: BrowserRequest) => Promise<BrowserResult>;
  browserCancel?: (
    requestId: string,
    continueSessionId: string,
  ) => Promise<{ cancelled: boolean }>;

  private readonly workspaceUri: string;

  constructor(workspaceUri: string) {
    super(workspaceUri);
    this.workspaceUri = workspaceUri;
    this.fsPolicy = createWorkspaceFsPolicy({
      actor: "agent",
      workspaceRoot: workspaceUri,
      workspaceAliasRoot: process.env.AKHO_WORKSPACE_HOST_PATH || undefined,
      readOnlyRoots: this.readOnlyRoots,
    });
    this.managedPlanPolicy = createWorkspaceFsPolicy({
      actor: "human",
      workspaceRoot: workspaceUri,
      workspaceAliasRoot: process.env.AKHO_WORKSPACE_HOST_PATH || undefined,
    });
    const skillPolicy = createWorkspaceFsPolicy({
      actor: "agent",
      workspaceRoot: workspaceUri,
      workspaceAliasRoot: process.env.AKHO_WORKSPACE_HOST_PATH || undefined,
      readOnlyRoots: [
        ...defaultContinueReadRoots(),
        join(homedir(), ".agents", "skills"),
      ],
    });
    this.userSkillFs = {
      listDir: (dir) => this.listDirWithPolicy(skillPolicy, dir),
      readFile: (uri) => readAuthorizedText(skillPolicy, uri),
      fileExists: (uri) => this.fileExistsWithPolicy(skillPolicy, uri),
    };
  }

  async readFile(fileUri: string): Promise<string> {
    // O_NOFOLLOW open + re-authorize/inode verify, read from the fd
    // (safeFs): narrows, does not eliminate, the check-then-open race.
    return this.withReadApproval(fileUri, () =>
      readAuthorizedText(this.fsPolicy, fileUri),
    );
  }

  async readFileBinary(
    fileUri: string,
    maxBytes?: number,
  ): Promise<Uint8Array> {
    return this.withReadApproval(fileUri, () =>
      readAuthorizedBytes(this.fsPolicy, fileUri, maxBytes),
    );
  }

  private async withReadApproval<T>(
    target: string,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof WorkspaceFsPolicyError) ||
        error.reason !== "path is outside every registered root"
      ) {
        throw error;
      }
      let path = target.startsWith("file:") ? fileURLToPath(target) : target;
      if (sensitivePathReason(path)) {
        throw error;
      }
      // Existence before approval (issue #143): a guessed external
      // path that does not exist must not prompt the user to approve
      // reading it, and must not surface as a raw ENOENT after an
      // approval. This lookup reads no content; existing external
      // paths keep the approval flow below, and secret paths stay
      // blocked by policy on the retry after approval.
      try {
        path = await realpath(path);
      } catch (statError) {
        const code = (statError as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new Error(`Path "${path}" does not exist.`);
        }
        // Other lookup failures (for example permissions) fall through
        // to the approval flow, which owns the final decision.
      }
      if (sensitivePathReason(path)) {
        throw error;
      }
      let approval = this.readApprovals.get(path);
      if (!approval) {
        approval = this.showToast(
          "warning",
          `The agent wants to read ${path}, which is outside this project. Allow read-only access to it and everything inside it until the app restarts? Secrets such as .ssh, .env and key files stay blocked.`,
          "Allow",
          "Deny",
        ).then(
          (choice: unknown) => choice === "Allow",
          (cause: unknown) => {
            this.readApprovals.delete(path);
            if (cause instanceof IpcRequestError && cause.code === "timeout") {
              throw new Error(
                `Read approval timed out for "${path}" outside the project. List the workspace with ls (dirPath ".") and use the exact path, or ask the user to approve the external read.`,
              );
            }
            throw cause;
          },
        );
        this.readApprovals.set(path, approval);
      }
      if (!(await approval)) {
        throw error;
      }
      if (!this.readOnlyRoots.includes(path)) {
        this.readOnlyRoots.push(path);
      }
      return read();
    }
  }

  /**
   * Throw if this URI may not be written by the model actor. Edit
   * transactions (PR-2.1) call this before persisting a proposal so a
   * denied path's content never reaches the transaction DB.
   */
  assertWritable(fileUri: string): void {
    this.fsPolicy.authorize(fileUri, "write");
  }

  async writeFile(fileUri: string, contents: string): Promise<void> {
    // Atomic temp-sibling write with parent-inode re-verification
    // immediately before rename (safeFs, ADR-03 + TOCTOU mitigation).
    await writeAuthorizedText(this.fsPolicy, fileUri, contents);
  }

  async writeManagedPlanFile(fileUri: string, contents: string): Promise<void> {
    await writeManagedPlanAuthorized(this.managedPlanPolicy, fileUri, contents);
  }

  async deleteManagedPlanFile(fileUri: string): Promise<void> {
    await deleteManagedPlanAuthorized(this.managedPlanPolicy, fileUri);
  }

  async removeFile(fileUri: string): Promise<void> {
    await deleteAuthorized(this.fsPolicy, fileUri);
  }

  async renameFile(oldUri: string, newUri: string): Promise<void> {
    await renameAuthorized(this.fsPolicy, oldUri, newUri);
  }

  listDir(dir: string): Promise<[string, FileType][]> {
    return this.withReadApproval(dir, () =>
      this.listDirWithPolicy(this.fsPolicy, dir),
    );
  }

  private async listDirWithPolicy(policy: WorkspaceFsPolicy, dir: string) {
    const entries = await listAuthorized(policy, dir);
    return entries
      .filter((entry) => !policy.isHiddenEntryName(entry.name))
      .map((entry): [string, FileType] => [
        entry.name,
        entry.isDirectory()
          ? (2 as FileType.Directory)
          : entry.isSymbolicLink()
            ? (64 as FileType.SymbolicLink)
            : (1 as FileType.File),
      ]);
  }

  fileExists(fileUri: string): Promise<boolean> {
    return this.fileExistsWithPolicy(this.fsPolicy, fileUri);
  }

  private async fileExistsWithPolicy(
    policy: WorkspaceFsPolicy,
    fileUri: string,
  ) {
    try {
      await statAuthorized(policy, fileUri);
      return true;
    } catch {
      // Denied and missing are indistinguishable to callers on purpose.
      return false;
    }
  }

  async getFileStats(fileUris: string[]): Promise<FileStatsMap> {
    const result: FileStatsMap = {};
    for (const uri of fileUris) {
      try {
        const stats = await statAuthorized(this.fsPolicy, uri);
        result[uri] = { lastModified: stats.mtimeMs, size: stats.size };
      } catch {
        // Denied/missing files are omitted, matching prior behavior.
      }
    }
    return result;
  }

  getIdeInfo(): Promise<IdeInfo> {
    return Promise.resolve({
      ideType: "desktop",
      name: "Continue Desktop",
      version: process.versions.node,
      remoteName: "local",
      extensionVersion: "0.0.1",
      isPrerelease: true,
    });
  }

  async getUniqueId(): Promise<string> {
    const userDataDir = process.env.CONTINUE_USER_DATA_DIR;
    if (!userDataDir) {
      throw new Error(
        "CONTINUE_USER_DATA_DIR is required for installation identity",
      );
    }
    return getOrCreateInstallationId(userDataDir);
  }

  async readRangeInFile(fileUri: string, range: Range): Promise<string> {
    const lines = (await this.readFile(fileUri)).split("\n");
    const selected = lines.slice(range.start.line, range.end.line + 1);
    if (selected.length === 0) {
      return "";
    }
    selected[selected.length - 1] = selected[selected.length - 1].slice(
      0,
      range.end.character,
    );
    selected[0] = selected[0].slice(range.start.character);
    return selected.join("\n");
  }

  async getDiff(includeUnstaged: boolean): Promise<string[]> {
    const cwd = fileURLToPath(this.workspaceUri);
    const diff = async (...options: string[]) => {
      const { code, stdout, stderr } = await run(
        "git",
        [
          "diff",
          ...options,
          "--no-ext-diff",
          "--no-textconv",
          "--relative",
          "--",
          ".",
        ],
        cwd,
      );
      if (code !== 0) {
        if (!(await this.getGitRootPath(this.workspaceUri)))
          throw new Error("No Git repository is available for this workspace.");
        throw new Error(stderr.trim() || "Unable to read Git changes");
      }
      return splitDiff(stdout);
    };
    const staged = await diff("--cached");
    return includeUnstaged ? staged.concat(await diff()) : staged;
  }

  async getBranch(dir: string): Promise<string> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return "NONE";
    }
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      cwd,
    );
    if (code !== 0) {
      return "NONE";
    }
    const branch = stdout.trim();
    if (branch !== "HEAD") {
      return branch;
    }
    // Detached HEAD: the literal "HEAD" would collapse every detached
    // state into one index tag. Tag by commit instead so retrieval only
    // matches content indexed at this commit. (Old "HEAD" tags are
    // orphaned and reindexed on the next refresh.)
    const head = await run("git", ["rev-parse", "--short", "HEAD"], cwd);
    const sha = head.code === 0 ? head.stdout.trim() : "";
    return sha ? `detached:${sha}` : "HEAD";
  }

  async getGitRootPath(dir: string): Promise<string | undefined> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return undefined;
    }
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--show-toplevel"],
      cwd,
    );
    return code === 0 ? pathToFileURL(stdout.trim()).href : undefined;
  }

  async getRepoName(dir: string): Promise<string | undefined> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return undefined;
    }
    const { code, stdout } = await run(
      "git",
      ["remote", "get-url", "origin"],
      cwd,
    );
    if (code !== 0) {
      return undefined;
    }
    return stdout
      .trim()
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .slice(-2)
      .join("/");
  }

  private async ripgrep(args: string[]): Promise<string> {
    return this.ripgrepAt(args, fileURLToPath(this.workspaceUri));
  }

  private async ripgrepAt(args: string[], cwd: string): Promise<string> {
    const { code, stdout, stderr } = await runBounded(rgPath, args, cwd, {
      timeoutMs: 15_000,
      maxOutputBytesPerStream: 2 * 1024 * 1024,
    });
    if (code === 0) return stdout;
    if (code === 1) return NO_MATCHES;
    throw new Error(`ripgrep exited with code ${code}: ${stderr}`);
  }

  async getSearchResults(
    query: string,
    maxResults?: number,
    directoryUri?: string,
  ): Promise<string> {
    let target = ".";
    if (directoryUri !== undefined) {
      const dir = this.fsPolicy.authorize(directoryUri, "list");
      const path = relative(fileURLToPath(this.workspaceUri), dir);
      if (
        isAbsolute(path) ||
        path.split(sep)[0] === ".." ||
        (path && isContinueGlobalRoot(dir))
      ) {
        throw new Error("Search directory must be inside the workspace");
      }
      if (path) {
        target = `./${path}/`;
      }
    }
    return this.ripgrep([
      "-i",
      "-n",
      "--path-separator",
      "/",
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "-C",
      "2",
      "--heading",
      "--glob",
      defaultIgnoresGlob,
      ...(maxResults ? ["-m", String(maxResults)] : []),
      "-e",
      query,
      target,
    ]);
  }

  async inspectPinnedReferenceRepository(
    directoryUri: string,
  ): Promise<PinnedReferenceRepositoryMetadata> {
    return this.withReadApproval(directoryUri, async () => {
      const cwd = this.fsPolicy.authorize(directoryUri, "list");
      const git = async (...args: string[]) =>
        runBounded(
          "git",
          [
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.pager=cat",
            ...args,
          ],
          cwd,
          { timeoutMs: 3_000, maxOutputBytesPerStream: 32 * 1024 },
        );
      const [root, head, origin, status, branch] = await Promise.all([
        git("rev-parse", "--show-toplevel"),
        git("rev-parse", "HEAD"),
        git("remote", "get-url", "origin"),
        git("status", "--porcelain", "--untracked-files=all"),
        git("branch", "--show-current"),
      ]);
      for (const [label, result] of [
        ["repository root", root],
        ["HEAD commit", head],
        ["origin", origin],
        ["working-tree status", status],
      ] as const) {
        if (
          result.code !== 0 ||
          result.killReason ||
          result.truncated.stdout ||
          result.truncated.stderr
        ) {
          throw new Error(
            `Could not safely inspect the pinned reference ${label}: ${result.stderr || "Git command failed or exceeded its limit"}`,
          );
        }
      }
      const commit = head.stdout.trim();
      const remote = origin.stdout.trim();
      if (!/^[a-f0-9]{40}$/i.test(commit) || !remote) {
        throw new Error("Pinned reference Git metadata was incomplete or invalid.");
      }
      return {
        rootPath: root.stdout.trim(),
        commit: commit.toLowerCase(),
        origin: remote,
        status: status.stdout.trim(),
        branch:
          branch.code === 0 && !branch.killReason
            ? branch.stdout.trim()
            : "",
      };
    });
  }

  async searchPinnedReferenceRepository(
    query: string,
    maxResults: number,
    directoryUri: string,
    includePaths?: string[],
  ): Promise<string> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery || normalizedQuery.length > 500) {
      throw new Error("Pinned reference search query must contain 1-500 characters.");
    }
    if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 100) {
      throw new Error("Pinned reference search result limit must be from 1 to 100.");
    }
    const allowedPaths = validateReferenceSearchPaths(includePaths);
    return this.withReadApproval(directoryUri, async () => {
      const cwd = this.fsPolicy.authorize(directoryUri, "list");
      const scopedGlobs = allowedPaths.flatMap((relativePath) => [
        "--glob",
        relativePath,
        "--glob",
        relativePath + "/**",
      ]);
      return this.ripgrepAt(
        [
          "-i",
          "--path-separator",
          "/",
          "--ignore-file",
          ".continueignore",
          "--ignore-file",
          ".gitignore",
          "-C",
          "2",
          "--heading",
          ...scopedGlobs,
          // Apply the security/default exclusions last so a requested
          // include path cannot re-enable .git, credentials, build output,
          // dependency trees or other globally ignored content.
          "--glob",
          defaultIgnoresGlob,
          ...[
            "!**/.env*",
            "!**/.private/**",
            "!**/private/**",
            "!**/secrets/**",
            "!**/.secrets/**",
            "!**/.ssh/**",
            "!**/*.key",
            "!**/*.pem",
            "!**/id_rsa*",
          ].flatMap((pattern) => ["--glob", pattern]),
          "-m",
          String(maxResults),
          "-e",
          normalizedQuery,
          ".",
        ],
        cwd,
      );
    });
  }

  async getFileResults(
    pattern: string,
    maxResults?: number,
  ): Promise<string[]> {
    const output = await this.ripgrep([
      "--files",
      "--hidden",
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "--glob",
      fileSearchIgnoresGlob,
    ]);
    if (output === NO_MATCHES) {
      return [];
    }
    const matchesPattern = ignore().add(pattern);
    const files = output
      .split("\n")
      .filter((file) => file && matchesPattern.ignores(file));
    return maxResults ? files.slice(0, maxResults) : files;
  }

  /**
   * Legacy string-command protocol (`IDE.subprocess`). A string command is
   * raw shell, which ADR-02 makes a separate permission class: never
   * implied by argv approval, never auto-approved, and only runnable with
   * an explicit per-run user grant for the exact command. This IDE has no
   * approval channel, so it cannot obtain that grant and the call is
   * denied (previously it ran unconstrained `sh -c` with the full engine
   * environment, provider keys included). Model-facing shell goes through
   * the permission-classified terminal tool; programmatic callers should
   * use argv execution (`executeArgv`). No in-core callers of this method
   * exist on devel (protocol plumbing only), so the deny is intentional
   * and breaking only for unknown external protocol senders.
   */
  async subprocess(command: string, cwd?: string): Promise<[string, string]> {
    const workspaceRoot = fileURLToPath(this.workspaceUri);
    const result = await executeRawShell({
      command,
      cwd: (this.fsPolicy.authorize(cwd ?? this.workspaceUri, "list"), cwd)
        ? cwd.startsWith("file:")
          ? fileURLToPath(cwd)
          : cwd
        : workspaceRoot,
      workspaceRoots: [workspaceRoot],
      context: { permissionMode: "raw-shell", approver: "none" },
      // No permission grant: denied by design, see above.
    });
    if (result.exitCode !== 0) {
      throw new Error(result.stderr);
    }
    return [result.stdout, result.stderr];
  }
}
