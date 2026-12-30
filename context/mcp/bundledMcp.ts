import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { InternalMcpOptions } from "../..";
import {
  CODE_REVIEW_GRAPH_ALLOWED_TOOLS,
  GITHUB_MCP_SECRET_NAME,
  GITHUB_MCP_TOOLSETS,
} from "../../internal/context/mcp/mcpPresets";

export function codeReviewCacheDir(
  workspacePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dataDir =
    env.AKHO_DATA_DIR ??
    (env.CONTINUE_GLOBAL_DIR
      ? path.dirname(env.CONTINUE_GLOBAL_DIR)
      : path.join(process.cwd(), ".akho-data"));
  const key = createHash("sha256")
    .update(path.resolve(workspacePath))
    .digest("hex")
    .slice(0, 16);
  return path.join(dataDir, "code-review-graph", key);
}

export function bundledMcpServers(
  workspaceDirs: string[],
  env: NodeJS.ProcessEnv = process.env,
): InternalMcpOptions[] {
  if (env.AKHO_BUNDLED_MCP !== "1") return [];
  const workspacePath = workspaceDirs[0]
    ? workspaceDirs[0].startsWith("file://")
      ? fileURLToPath(workspaceDirs[0])
      : workspaceDirs[0]
    : process.cwd();
  return [
    {
      id: "code-review-graph",
      name: "code-review-graph",
      type: "stdio",
      command: "code-review-graph",
      args: [
        "serve",
        "--auto-watch",
        "--tools",
        CODE_REVIEW_GRAPH_ALLOWED_TOOLS.join(","),
      ],
      cwd: workspacePath,
      env: {
        CRG_DATA_DIR: codeReviewCacheDir(workspacePath, env),
        HOME: path.join(path.dirname(path.dirname(codeReviewCacheDir(workspacePath, env))), "home"),
      },
    },
    {
      id: "github",
      name: "github",
      type: "stdio",
      command: "github-mcp-server",
      args: ["stdio", `--toolsets=${GITHUB_MCP_TOOLSETS}`],
      cwd: workspacePath,
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: `\${{ secrets.${GITHUB_MCP_SECRET_NAME} }}`,
      },
    },
  ] as InternalMcpOptions[];
}
