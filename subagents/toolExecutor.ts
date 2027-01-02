import { realpath } from "node:fs/promises";
import * as path from "node:path";

import type { ContextItem, Tool, ToolExtras } from "..";
import {
  grepSearchTool,
  globSearchTool,
  lsTool,
  readFileRangeTool,
  readFileTool,
} from "../internal/tools/definitions/index";
import { redactSecrets } from "../internal/util/errorReport";
import { getSessionToolAuthorization } from "../internal/tools/permissions/permissionModes";

import { fileGlobSearchImpl } from "../tools/implementations/globSearch";
import { grepSearchImpl } from "../tools/implementations/grepSearch";
import { lsToolImpl } from "../tools/implementations/lsTool";
import { readFileImpl } from "../tools/implementations/readFile";
import { readFileRangeImpl } from "../tools/implementations/readFileRange";
import { hostPathToContainerPath } from "../util/pathResolver";

import {
  raceAbort,
  WORKER_TOOL_ALLOWLIST,
  WorkerToolExecutor,
} from "./orchestrator";

/**
 * Read-only tool execution for Phase A workers (issue #418).
 *
 * Workers never reach the general callTool dispatch, so MCP, terminal,
 * browser, web, screenshot, computer control, skills, and every write
 * tool are unreachable by construction, not by prompt. The five tools
 * here are all allowedWithoutPermission in their definitions, and the
 * implementations keep their existing workspace and sensitive-path
 * policy. Paths outside the workspace are rejected before execution,
 * so a worker can never trigger an external-read approval dialog.
 *
 * Path policy is enforced here, independently of the underlying IDE
 * implementations, on both Unix and Windows shapes: drive-letter and
 * UNC paths are rejected even on a Unix host, because the same code
 * ships on Windows where they would resolve outside the workspace.
 * Relative paths are additionally resolved against the workspace
 * directories and checked for containment after normalization.
 */

export function workerToolDefinitions(
  activeToolNames?: readonly string[],
): Tool[] {
  const tools = [
    lsTool,
    grepSearchTool,
    globSearchTool,
    readFileTool,
    readFileRangeTool,
  ];
  if (!activeToolNames) return tools;
  const active = new Set(activeToolNames);
  return tools.filter((tool) => active.has(tool.function.name));
}

export function activeWorkerToolNames(
  sessionId: string | undefined,
  configuredToolNames?: readonly string[],
): string[] | undefined {
  const effective = getSessionToolAuthorization(sessionId)?.effectiveTools;
  if (!effective && !configuredToolNames) return undefined;
  const configured = configuredToolNames
    ? new Set(configuredToolNames)
    : undefined;
  return (effective ?? [...(configured ?? [])]).filter(
    (name) => !configured || configured.has(name),
  );
}

/** Normalize separators for analysis only; never rewrites user input. */
function normalized(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * True when a worker-supplied path is absolute, home-relative, a URI,
 * a Windows drive or UNC path, or contains a traversal segment.
 * Workers may only use workspace-relative paths.
 */
function hasEncodedTraversal(value: string): boolean {
  let decoded = value;
  for (let round = 0; round < 3; round++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return /%(2e|2f|5c)/i.test(decoded);
    }
    if (next === decoded) return false;
    decoded = next;
    const v = normalized(decoded.trim());
    if (
      v.startsWith("/") ||
      v.startsWith("~") ||
      /^[a-zA-Z]:/.test(v) ||
      v.split("/").includes("..")
    ) {
      return true;
    }
  }
  return /%(2e|2f|5c)/i.test(decoded);
}

export function isOutsideWorkspacePath(value: string): boolean {
  const v = normalized(value.trim());
  return (
    v.length === 0 ||
    /[\u0000-\u001f\u007f]/.test(v) ||
    hasEncodedTraversal(v) ||
    v.startsWith("/") || // Unix absolute, and UNC after normalization (//server/share)
    v.startsWith("~") || // home-relative
    /^[a-zA-Z]:/.test(v) || // Windows drive-letter, absolute or drive-relative (C:\x, C:/x, C:x)
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v) || // URI scheme
    v.split("/").includes("..")
  );
}

/**
 * Glob patterns get the same boundary: no absolute, drive, UNC, home,
 * URI, or traversal pattern. Workspace-relative patterns such as
 * workspace-relative patterns stay legitimate.
 */
export function isOutsideWorkspaceGlob(pattern: string): boolean {
  const v = normalized(pattern.trim());
  return (
    isOutsideWorkspacePath(v) || /(^|[/{,])\.\.([/},]|$)/.test(v) // traversal inside brace expansion
  );
}

function workspaceFsPath(dir: string): string {
  if (dir.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(dir).pathname);
    } catch {
      return dir;
    }
  }
  return dir;
}

/**
 * Containment after resolution: the relative path, resolved against a
 * workspace directory, must stay inside that directory. Lexical, so it
 * also holds for remote workspaces; string checks above already reject
 * every absolute and traversal shape before this runs.
 */
export function resolvesInsideWorkspace(
  value: string,
  workspaceDirs: string[],
): boolean {
  if (workspaceDirs.length === 0) {
    // No workspace dirs known: the string checks are the boundary.
    return !isOutsideWorkspacePath(value);
  }
  const rel = normalized(value.trim());
  return workspaceDirs.some((dir) => {
    const root = path.resolve(workspaceFsPath(dir));
    const resolved = path.resolve(root, rel);
    return resolved === root || resolved.startsWith(root + path.sep);
  });
}

const WORKER_ARG_KEYS: Record<string, readonly string[]> = {
  ls: [
    "dirPath",
    "recursive",
    "directoriesOnly",
    "pattern",
    "offset",
    "limit",
  ],
  grep_search: [
    "query",
    "pattern",
    "search",
    "text",
    "q",
    "filepath",
    "splitByFile",
  ],
  file_glob_search: ["pattern"],
  read_file: ["filepath"],
  read_file_range: ["filepath", "startLine", "endLine"],
};

// Only declared read arguments reach an implementation; indirect MCP,
// write, command, and nested-delegation keys are stripped here.
export function sanitizeWorkerArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const keys = WORKER_ARG_KEYS[toolName] ?? [];
  const safe: Record<string, unknown> = {};
  for (const key of keys) {
    if (args && Object.prototype.hasOwnProperty.call(args, key)) {
      safe[key] = args[key];
    }
  }
  return safe;
}

export function guardWorkerArgs(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDirs: string[] = [],
): string | undefined {
  if (toolName === "file_glob_search") {
    const pattern = args.pattern;
    if (pattern !== undefined && typeof pattern !== "string") {
      return `Blocked: tool "${toolName}" pattern must be a string. Read-only workers fail closed on non-string paths.`;
    }
    if (
      typeof pattern === "string" &&
      pattern &&
      isOutsideWorkspaceGlob(pattern)
    ) {
      return `Blocked: glob pattern "${pattern}" is outside the workspace. Read-only workers use workspace-relative glob patterns without "..".`;
    }
    return undefined;
  }
  const pathKeys =
    toolName === "ls"
      ? ["dirPath"]
      : toolName === "grep_search"
        ? ["filepath"]
        : ["filepath", "dirPath"];
  for (const key of pathKeys) {
    const value = args[key];
    if (value !== undefined && typeof value !== "string") {
      return `Blocked: tool "${toolName}" ${key} must be a string. Read-only workers fail closed on non-string paths.`;
    }
    if (
      typeof value === "string" &&
      value &&
      (isOutsideWorkspacePath(value) ||
        !resolvesInsideWorkspace(value, workspaceDirs))
    ) {
      return `Blocked: "${value}" is outside the workspace. Read-only workers stay inside the workspace and cannot request external-read approval. Use a workspace-relative path.`;
    }
  }
  return undefined;
}


export interface PacketScopeBoundary {
  authorize(intent: "read" | "write" | "list" | "delete", path: string): string;
}

export function guardWorkerPacketScope(
  fileAccess: PacketScopeBoundary,
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  const text = (key: string) =>
    typeof args[key] === "string" ? (args[key] as string) : undefined;
  let intent: "read" | "write" | "list" | "delete" | undefined;
  let target: string | undefined;
  switch (toolName) {
    case "ls":
      intent = "list";
      target = text("dirPath") ?? ".";
      break;
    case "read_file":
    case "read_file_range":
      intent = "read";
      target = text("filepath");
      break;
    case "grep_search":
      intent = "read";
      target = text("filepath");
      break;
    case "file_glob_search": {
      intent = "list";
      const pattern = text("pattern") ?? "";
      const base = pattern.split(/[*?{[]/)[0].replace(/\/[^/]*$/, "");
      target = base || ".";
      break;
    }
    case "write_file":
    case "edit_file":
      intent = "write";
      target = text("filepath");
      break;
    case "delete_file":
      intent = "delete";
      target = text("filepath");
      break;
    default:
      return undefined;
  }
  if (!target)
    return `Blocked: tool "${toolName}" has no file path, packet scope fails closed.`;
  try {
    fileAccess.authorize(intent, target);
    return undefined;
  } catch (error) {
    return `Blocked: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function renderItems(items: ContextItem[]): string {
  return redactSecrets(items.map((item) => item.content).join("\n\n")).slice(
    0,
    12000,
  );
}

export async function workerPathEscapesWorkspace(
  value: string,
  workspaceDirs: string[],
): Promise<boolean> {
  if (!value || value === ".") return false;
  const roots: string[] = [];
  for (const dir of workspaceDirs) {
    const root = workspaceFsPath(dir);
    for (const candidate of [root, hostPathToContainerPath(root)]) {
      if (!candidate) continue;
      try {
        const resolved = await realpath(candidate);
        if (!roots.includes(resolved)) roots.push(resolved);
      } catch {
        // Root not visible from this process; lexical checks remain.
      }
    }
  }
  let escaped = false;
  for (const root of roots) {
    let target: string;
    try {
      target = await realpath(path.resolve(root, normalized(value.trim())));
    } catch {
      continue;
    }
    if (target === root || target.startsWith(root + path.sep)) {
      return false;
    }
    escaped = true;
  }
  return escaped;
}

export function createWorkerToolExecutor(
  extras: ToolExtras,
): WorkerToolExecutor {
  return async (toolName, args, signal) => {
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    if (!WORKER_TOOL_ALLOWLIST.includes(toolName as never)) {
      return `Blocked: tool "${toolName}" is not available to read-only workers.`;
    }
    const activeNames = activeWorkerToolNames(
      extras.sessionId,
      extras.config.tools?.map((tool) => tool.function.name),
    );
    if (activeNames && !activeNames.includes(toolName)) {
      return (
        `Blocked: tool "${toolName}" is inactive in central tool settings. ` +
        `Active read tools only: ${activeNames.filter((name) => WORKER_TOOL_ALLOWLIST.includes(name as never)).join(", ") || "none"}. ` +
        `Do not retry "${toolName}" unchanged; use an active tool or submit a blocked result.`
      );
    }
    let workspaceDirs: string[] = [];
    try {
      workspaceDirs = await raceAbort(extras.ide.getWorkspaceDirs(), signal);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      // String checks still apply when workspace dirs are unavailable.
    }
    const safeArgs = sanitizeWorkerArgs(toolName, args);
    const blocked = guardWorkerArgs(toolName, safeArgs, workspaceDirs);
    if (blocked) {
      return blocked;
    }
    const explicitPath =
      toolName === "ls"
        ? safeArgs.dirPath
        : toolName === "file_glob_search"
          ? undefined
          : safeArgs.filepath;
    if (
      typeof explicitPath === "string" &&
      (await workerPathEscapesWorkspace(explicitPath, workspaceDirs))
    ) {
      return `Blocked: "${explicitPath}" resolves outside the workspace through a symlink. Read-only workers stay inside the workspace and cannot request external-read approval.`;
    }
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    const tool = workerToolDefinitions().find(
      (candidate) => candidate.function.name === toolName,
    );
    const workerExtras: ToolExtras = {
      ...extras,
      tool: tool ?? extras.tool,
      abortSignal: signal,
    };
    const run = async (): Promise<string> => {
      switch (toolName) {
        case "ls":
          return renderItems(await lsToolImpl(safeArgs, workerExtras));
        case "grep_search":
          return renderItems(await grepSearchImpl(safeArgs, workerExtras));
        case "file_glob_search":
          return renderItems(await fileGlobSearchImpl(safeArgs, workerExtras));
        case "read_file":
          return renderItems(await readFileImpl(safeArgs, workerExtras));
        case "read_file_range":
          return renderItems(await readFileRangeImpl(safeArgs, workerExtras));
        default:
          return `Blocked: tool "${toolName}" is not available to read-only workers.`;
      }
    };
    const output = await raceAbort(run(), signal);
    if (signal.aborted) {
      throw new Error("Worker aborted");
    }
    return output;
  };
}
