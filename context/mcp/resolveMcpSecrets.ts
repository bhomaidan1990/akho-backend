import * as dotenv from "dotenv";
import * as fs from "node:fs";
import * as path from "node:path";
import { getContinueGlobalPath } from "../../util/paths";

const SECRET_TEMPLATE = /\$\{\{\s*secrets\.([^}\s]+)\s*\}\}/g;

/**
 * Resolve ${{ secrets.X }} references in MCP env values, args, headers and URLs
 * at connect time. The configured options keep the template, so resolved
 * values never land in server status, the GUI, or logs.
 *
 * The process environment wins: desktop injects SecretStore values
 * there, so a rotated keychain key must override any stale ~/.continue/.env
 * entry. The file remains a fallback for non-desktop use. Workspace .env files are not read
 * here, so a workspace MCP definition cannot pull values out of them.
 */
export function resolveMcpSecretRefs(
  value: string,
  lookup: (name: string) => string | undefined,
): { value: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const resolved = value.replace(SECRET_TEMPLATE, (match, name: string) => {
    const secret = lookup(name);
    if (secret === undefined) {
      unresolved.push(name);
      return match;
    }
    return secret;
  });
  return { value: resolved, unresolved };
}

export function mcpSecretLookup(
  globalDir: string = getContinueGlobalPath(),
  env: NodeJS.ProcessEnv = process.env,
): (name: string) => string | undefined {
  let fileEnv: Record<string, string> = {};
  try {
    fileEnv = dotenv.parse(
      fs.readFileSync(path.join(globalDir, ".env"), "utf8"),
    );
  } catch {
    // No ~/.continue/.env: fall through to the process environment.
  }
  // Empty values are unresolved, not a usable secret: an empty
  // GITHUB_MCP_TOKEN= line must not shadow a stored key or pass the
  // unresolved check and send an empty Authorization header.
  return (name) => {
    const direct = env[name] || fileEnv[name];
    if (direct) return direct;
    if (name === "GITHUB_MCP_TOKEN") {
      return (
        env.GITHUB_PERSONAL_ACCESS_TOKEN ||
        fileEnv.GITHUB_PERSONAL_ACCESS_TOKEN ||
        githubTokenFromGhConfig(env)
      );
    }
    return undefined;
  };
}

/**
 * Resolve ${{ secrets.X }} references in a server URL at connect
 * time, for servers whose only auth is a query parameter (Penpot's
 * userToken). Substituted values are percent-encoded so a key with
 * reserved characters cannot smuggle extra query parameters. The
 * configured URL keeps the template, so status, GUI and logs never
 * carry the resolved key.
 */
export function resolveMcpUrlSecrets(
  url: string,
  lookup: (name: string) => string | undefined,
): { value: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const value = url.replace(SECRET_TEMPLATE, (match, name: string) => {
    const secret = lookup(name);
    if (secret === undefined) {
      unresolved.push(name);
      return match;
    }
    return encodeURIComponent(secret);
  });
  return { value, unresolved };
}

export function resolveMcpSecretRecord(
  record: Record<string, string> | undefined,
  lookup: (name: string) => string | undefined,
): { record: Record<string, string> | undefined; unresolved: string[] } {
  if (!record) {
    return { record: undefined, unresolved: [] };
  }
  const unresolved: string[] = [];
  const resolved = Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      const result = resolveMcpSecretRefs(value, lookup);
      unresolved.push(...result.unresolved);
      return [key, result.value];
    }),
  );
  return { record: resolved, unresolved };
}

/** Existing gh auth, read at connect time only and never logged. */
export function githubTokenFromGhConfig(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dirs = [
    env.AKHO_GH_CONFIG_DIR,
    env.GH_CONFIG_DIR,
    env.HOME ? path.join(env.HOME, ".config", "gh") : undefined,
  ].filter(Boolean) as string[];
  for (const dir of dirs) {
    try {
      const text = fs.readFileSync(path.join(dir, "hosts.yml"), "utf8");
      let inGithub = false;
      for (const line of text.split(/\r?\n/)) {
        if (/^github\.com:\s*$/.test(line)) inGithub = true;
        else if (/^\S/.test(line)) inGithub = false;
        const match = inGithub && line.match(/^\s+oauth_token:\s*(\S+)\s*$/);
        if (match) return match[1];
      }
    } catch {}
  }
  return undefined;
}
