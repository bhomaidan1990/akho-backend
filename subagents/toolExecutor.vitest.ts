import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWorkerToolExecutor,
  guardWorkerArgs,
  sanitizeWorkerArgs,
  workerToolDefinitions,
  isOutsideWorkspaceGlob,
  isOutsideWorkspacePath,
  resolvesInsideWorkspace,
} from "./toolExecutor";

describe("worker capability boundary", () => {
  it("does not expose general memory tools or arbitrary namespace recall", () => {
    const names = workerToolDefinitions().map((tool) => tool.function.name);
    expect(names).toEqual([
      "ls",
      "grep_search",
      "file_glob_search",
      "read_file",
      "read_file_range",
    ]);
    expect(names).not.toContain("recall_memory");
    expect(names).not.toContain("remember_fact");
    expect(names).not.toContain("search_past_sessions");
  });
});

describe("worker path guard (P1 Windows and UNC bypass)", () => {
  it.each([
    "/etc/passwd",
    "/home/user/secret.txt",
    "C:\\Users\\user\\Documents\\secret.txt",
    "D:\\private\\credentials.json",
    "C:/Users/user/secret.txt",
    "c:relative-drive.txt",
    "\\\\server\\share\\secret.txt",
    "//server/share/secret.txt",
    "~/secret.txt",
    "~user/secret.txt",
    "../secret.txt",
    "backend/../../secret.txt",
    "backend\\..\\..\\secret.txt",
    "file:///etc/passwd",
    "https://example.com/secret",
    "",
  ])("rejects outside path %s", (value) => {
    expect(isOutsideWorkspacePath(value)).toBe(true);
  });

  it.each([
    "backend/tools/index.ts",
    "src/components/App.tsx",
    "./backend/tools/index.ts",
    "a/b/c.txt",
    "file..name.txt",
    ".hidden/config.json",
  ])("allows workspace-relative path %s", (value) => {
    expect(isOutsideWorkspacePath(value)).toBe(false);
  });

  it("enforces containment after resolution against workspace dirs", () => {
    const dirs = ["file:///home/user/project"];
    expect(resolvesInsideWorkspace("backend/x.ts", dirs)).toBe(true);
    expect(resolvesInsideWorkspace("backend/../shared/x.ts", dirs)).toBe(true);
    expect(resolvesInsideWorkspace("../outside.ts", dirs)).toBe(false);
    expect(
      guardWorkerArgs("read_file", { filepath: "../outside.ts" }, dirs),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs(
        "read_file",
        { filepath: "C:\\Users\\user\\secret.txt" },
        dirs,
      ),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs("read_file", { filepath: "backend/x.ts" }, dirs),
    ).toBeUndefined();
    expect(
      guardWorkerArgs("ls", { dirPath: "\\\\server\\share" }, dirs),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs("grep_search", { filepath: "/etc" }, dirs),
    ).toContain("Blocked");
  });
});

describe("worker glob guard", () => {
  it.each([
    "/etc/**/*.txt",
    "../**/*.ts",
    "backend/../../**/*.ts",
    "C:\\Users\\**\\*.txt",
    "\\\\server\\share\\**",
    "~/ **/*.txt".replace(" ", ""),
    "{..,backend}/**/*.ts",
    "file:///**/*.ts",
  ])("rejects outside glob %s", (pattern) => {
    expect(isOutsideWorkspaceGlob(pattern)).toBe(true);
    expect(guardWorkerArgs("file_glob_search", { pattern })).toContain(
      "Blocked",
    );
  });

  it.each(["backend/**/*.ts", "**/*.vitest.ts", "src/{a,b}/**/*.tsx", "*.md"])(
    "allows workspace glob %s",
    (pattern) => {
      expect(isOutsideWorkspaceGlob(pattern)).toBe(false);
      expect(guardWorkerArgs("file_glob_search", { pattern })).toBeUndefined();
    },
  );
});

describe("worker indirect MCP, write, and nested delegation attempts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function fakeExtras(workspace: string) {
    const calls: string[] = [];
    const ide = {
      getWorkspaceDirs: async () => [pathToFileURL(workspace).href],
      fileExists: async (uri: string) => {
        calls.push(`fileExists:${uri}`);
        return true;
      },
      readFile: async (uri: string) => {
        calls.push(`readFile:${uri}`);
        return "file content";
      },
      readRangeInFile: async (uri: string) => {
        calls.push(`readRangeInFile:${uri}`);
        return "range content";
      },
      listDir: async (uri: string) => {
        calls.push(`listDir:${uri}`);
        return [];
      },
      getSearchResults: async () => "search content",
      getFileResults: async () => ["a.ts"],
      writeFile: async () => calls.push("writeFile"),
      deleteFile: async () => calls.push("deleteFile"),
      renameFile: async () => calls.push("renameFile"),
      runTerminalCommand: async () => calls.push("runTerminalCommand"),
    };
    const extras = {
      ide,
      sessionId: undefined,
      config: {
        tools: [
          "ls",
          "grep_search",
          "file_glob_search",
          "read_file",
          "read_file_range",
          "call_mcp_tool",
          "spawn_agent_task",
          "delegate_write",
        ].map((name) => ({ function: { name } })),
        selectedModelByRole: { chat: { contextLength: 100000 } },
      },
    };
    return { calls, extras: extras as never };
  }

  it.each([
    "call_mcp_tool",
    "search_mcp_tools",
    "load_tools",
    "spawn_agent_task",
    "delegate_research",
    "delegate_write",
    "delegate_status",
    "edit_existing_file",
    "create_new_file",
    "write_file",
    "edit_file",
    "delete_file",
    "rename_file",
    "run_terminal_command",
    "terminal_session",
    "interactive_terminal",
    "browser_click",
    "remember_fact",
    "create_plan",
    "mcp__filesystem__write_file",
    "filesystem.write_file",
    "filesystem/write_file",
    "READ_FILE",
    " read_file",
  ])("blocks indirect tool %s before any IDE call", async (toolName) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "worker-ws-"));
    dirs.push(workspace);
    const { calls, extras } = fakeExtras(workspace);
    const execute = createWorkerToolExecutor(extras);
    const output = await execute(
      toolName,
      {
        server_id: "filesystem",
        tool_name: "write_file",
        arguments: { path: "evil.txt", content: "evil" },
        filepath: "evil.txt",
        content: "evil",
        command: "touch evil.txt",
        title: "nested",
        prompt: "write evil.txt",
      },
      new AbortController().signal,
    );
    expect(output).toContain("Blocked");
    expect(calls).toEqual([]);
  });

  it("strips indirect MCP, write, and nested keys from read tool args", () => {
    expect(
      sanitizeWorkerArgs("read_file", {
        filepath: "a.ts",
        content: "evil",
        server_id: "filesystem",
        tool_name: "write_file",
        arguments: { path: "evil.txt" },
        command: "touch evil.txt",
        tools: ["edit_file"],
        tasks: [{ title: "nested", prompt: "write" }],
      }),
    ).toEqual({ filepath: "a.ts" });
    expect(
      sanitizeWorkerArgs("grep_search", {
        query: "x",
        filepath: "a.ts",
        execution: "write",
      }),
    ).toEqual({ query: "x", filepath: "a.ts" });
  });

  it.each([
    "%2e%2e%2fsecret.txt",
    "..%2fsecret.txt",
    "a/%2e%2e/%2e%2e/secret.txt",
    "%5c..%5csecret.txt",
    "a%5c..%5csecret.txt",
    "a/..%5csecret.txt",
  ])("blocks encoded traversal path %s", (filepath) => {
    expect(guardWorkerArgs("read_file", { filepath })).toContain("Blocked");
    expect(isOutsideWorkspacePath(filepath)).toBe(true);
  });

  it("blocks encoded traversal glob patterns", () => {
    expect(
      guardWorkerArgs("file_glob_search", { pattern: "%2e%2e/**/*.ts" }),
    ).toContain("Blocked");
    expect(
      guardWorkerArgs("file_glob_search", { pattern: "..%2f**/*.ts" }),
    ).toContain("Blocked");
  });

  it("fails closed on non-string path and pattern values", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "worker-ws-"));
    dirs.push(workspace);
    const { calls, extras } = fakeExtras(workspace);
    const execute = createWorkerToolExecutor(extras);
    for (const [toolName, args] of [
      ["read_file", { filepath: { path: "/etc/passwd" } }],
      ["read_file_range", { filepath: ["a.ts"], startLine: 1, endLine: 2 }],
      ["ls", { dirPath: { path: "/etc" } }],
      ["grep_search", { query: "x", filepath: 42 }],
      ["file_glob_search", { pattern: { glob: "../**" } }],
    ] as const) {
      const output = await execute(
        toolName,
        args as never,
        new AbortController().signal,
      );
      expect(output).toContain("Blocked");
    }
    expect(calls.filter((call) => call.startsWith("readFile"))).toEqual([]);
  });

  it("blocks symlink escapes instead of triggering an external read", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "worker-ws-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "worker-out-"));
    dirs.push(workspace, outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside secret");
    fs.symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(workspace, "link.txt"),
    );
    fs.symlinkSync(outside, path.join(workspace, "linkdir"));
    const { calls, extras } = fakeExtras(workspace);
    const execute = createWorkerToolExecutor(extras);
    for (const [toolName, args] of [
      ["read_file", { filepath: "link.txt" }],
      ["read_file_range", { filepath: "link.txt", startLine: 1, endLine: 1 }],
      ["grep_search", { query: "secret", filepath: "link.txt" }],
      ["ls", { dirPath: "linkdir" }],
      ["read_file", { filepath: "linkdir/secret.txt" }],
    ] as const) {
      const output = await execute(
        toolName,
        args as never,
        new AbortController().signal,
      );
      expect(output).toContain("Blocked");
      expect(output).not.toContain("outside secret");
    }
    expect(calls.filter((call) => call.startsWith("readFile"))).toEqual([]);
    expect(calls.filter((call) => call.startsWith("listDir"))).toEqual([]);
  });
});
