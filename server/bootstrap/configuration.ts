import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerOptions {
  host: string;
  port: number;
  token: string;
  dataDir: string;
  workspaceRoot: string;
  hostRoot: string;
  hostPathPrefix: string;
  hostWorkspacePath?: string;
  hostHomePath?: string;
  ollamaUrl: string;
  llamarackUrl: string;
  sshConfigPath: string;
  workspaces: string[];
  enginePath: string;
  pairingCode?: string;
  pairingCodeExpiresAt?: number;
  pairingCodePath?: string;
  allowedOrigins: string[];
  allowedHosts: string[];
}

export function loadOptions(
  env: NodeJS.ProcessEnv = process.env,
): ServerOptions {
  const dataDir = resolve(
    env.AKHO_DATA_DIR ?? join(process.cwd(), ".akho-data"),
  );
  mkdirSync(dataDir, { recursive: true });
  let token = env.AKHO_TOKEN ?? "";
  if (!token && env.AKHO_TOKEN_FILE && existsSync(env.AKHO_TOKEN_FILE)) {
    token = readFileSync(env.AKHO_TOKEN_FILE, "utf8").trim();
  }
  if (!token) {
    const tokenPath = join(dataDir, "token");
    if (existsSync(tokenPath)) {
      token = readFileSync(tokenPath, "utf8").trim();
    } else {
      token = randomBytes(32).toString("hex");
      writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
      console.error(`akho-backend: generated auth token at ${tokenPath}`);
    }
  }
  const workspaces = (env.AKHO_WORKSPACES ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!workspaces.length) {
    workspaces.push(existsSync("/workspace") ? "/workspace" : process.cwd());
  }
  const workspaceRoot = resolve(
    env.AKHO_WORKSPACE_ROOT ??
      (existsSync("/workspaces")
        ? "/workspaces"
        : dirname(resolve(workspaces[0]))),
  );
  const hostRoot = resolve(
    env.AKHO_HOST_ROOT ?? (existsSync("/host") ? "/host" : workspaceRoot),
  );
  const hostPathPrefix = resolve(
    env.AKHO_HOST_PATH ?? (hostRoot === "/host" ? "/" : hostRoot),
  );
  const ollamaRaw = env.AKHO_LEGACY_OLLAMA === "1" ? (env.OLLAMA_URL ?? env.OLLAMA_HOST ?? "") : "";
  const ollamaUrl = ollamaRaw
    ? (/^https?:\/\//.test(ollamaRaw)
        ? ollamaRaw
        : `http://${ollamaRaw}`
      ).replace(/\/+$/, "")
    : "";
  const llamarackRaw = (env.AKHO_LLAMARACK_URL ?? "").trim();
  const llamarackUrl = llamarackRaw
    ? (/^https?:\/\//.test(llamarackRaw)
        ? llamarackRaw
        : `http://${llamarackRaw}`
      ).replace(/\/+$/, "")
    : "";
  const sshConfigPath = resolve(
    env.AKHO_SSH_CONFIG ?? join(env.HOME ?? "/tmp", ".ssh", "config"),
  );
  const here = dirname(fileURLToPath(import.meta.url));
  const enginePath = env.AKHO_ENGINE_PATH ?? join(here, "engine.cjs");
  const pairingCodeExpiresAt = Date.now() + 10 * 60 * 1000;
  let pairingCode = env.AKHO_PAIRING_CODE ?? "";
  let pairingCodePath: string | undefined;
  if (!pairingCode) {
    const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    pairingCode = [...randomBytes(12)]
      .map((byte) => alphabet[byte % alphabet.length])
      .join("");
    pairingCodePath = join(dataDir, "pairing-code.json");
    writeFileSync(
      pairingCodePath,
      JSON.stringify(
        {
          code: pairingCode,
          expiresAt: new Date(pairingCodeExpiresAt).toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    chmodSync(pairingCodePath, 0o600);
    console.error(
      `akho-backend: pairing code at ${pairingCodePath} (10 minutes)`,
    );
  }
  return {
    host: env.AKHO_HOST ?? "127.0.0.1",
    port: Number(env.AKHO_PORT ?? 8080),
    token,
    dataDir,
    workspaceRoot,
    hostRoot,
    hostPathPrefix,
    hostWorkspacePath: env.AKHO_HOST_WORKSPACE || undefined,
    hostHomePath: env.AKHO_HOST_HOME || undefined,
    ollamaUrl,
    llamarackUrl,
    sshConfigPath,
    workspaces,
    enginePath,
    pairingCode,
    pairingCodeExpiresAt,
    pairingCodePath,
    allowedOrigins: (
      env.AKHO_ALLOWED_ORIGINS ??
      "http://127.0.0.1:8090,http://localhost:8090,http://127.0.0.1:8091,http://localhost:8091"
    )
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    allowedHosts: (env.AKHO_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  };
}
