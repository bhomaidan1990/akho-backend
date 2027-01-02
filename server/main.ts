import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer, type WebSocket } from "ws";
import * as pty from "node-pty";

import { validateEnvelope, IPC_SCHEMA_VERSION } from "../host/ipc/envelope";
import { workspaceIdForPath } from "../host/ipc/workspaceId";
import { EngineManager, type EngineMessage } from "../host/main/engineManager";
import { installBundledSkills } from "../host/main/bundledSkills";
import { handleGitRequest, type GitRequest } from "../host/main/gitService";
import { ShellRunManager, ShellServiceError } from "../host/main/shellService";
import {
  addCustomProviderModel,
  migrateLocalProviderModels,
  purgeSshProviderModels,
  secretRefForName,
} from "../config/customProvider";
import {
  configuredLlamarackApiBase,
  DEFAULT_LLAMARACK_API_BASE,
  LLAMARACK_SECRET_NAME,
  LLAMARACK_SECRET_REF,
} from "../internal/llm/localInference";
import { deriveModelIdentities, type DiscoveredModelIdentity } from "../internal/llm/modelSelection";
import {
  clearFleetBlocker,
  readFleetBlockers,
  recordTailscaleApprovalBlocker,
} from "../subagents/fleetBlockers";
import { validateTailscaleApprovalUrl } from "../internal/subagents/workerResult";
import {
  createWorkspaceFsPolicy,
  isManagedPlanFileRelativePath,
  isManagedPlanRelativePath,
} from "../host/security/workspaceFsPolicy";
import { mergeLogLines } from "../util/sessionLog";
import {
  deleteAuthorized,
  listAuthorized,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  writeAuthorizedText,
} from "../host/security/safeFs";

export interface WorkspaceEntry {
  id: string;
  path: string;
  hostPath?: string;
  displayPath: string;
  name: string;
}

export const HOST_WARNING =
  "This stack can read and write the whole mounted host filesystem. Opening a folder makes it writable by the agent wherever your OS user permissions allow, including system folders and SSH keys under your home. Only open folders you trust the agent to modify.";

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
}

function isUnder(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== "..");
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
  const ollamaRaw = env.OLLAMA_URL ?? env.OLLAMA_HOST ?? "";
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
  };
}

function folderAccessError(error: unknown, hostPath: string): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return new Error(`Folder does not exist: ${hostPath}`);
  if (code === "EACCES" || code === "EPERM")
    return new Error(
      `Permission denied reading folder ${hostPath}. Choose a folder your OS user can read.`,
    );
  if (code === "ENOTDIR")
    return new Error(`Folder is not a directory: ${hostPath}`);
  return error instanceof Error ? error : new Error(String(error));
}

export class WorkspaceRegistry {
  private entries = new Map<string, WorkspaceEntry>();
  private file: string;

  constructor(
    private root: string,
    dataDir: string,
    initial: string[],
    private hostPrefix: string = root,
    private hostWorkspacePath?: string,
    private hostHomePath?: string,
  ) {
    this.file = join(dataDir, "workspaces.json");
    if (existsSync(this.file)) {
      try {
        const saved = JSON.parse(readFileSync(this.file, "utf8"));
        for (const entry of Array.isArray(saved) ? saved : []) {
          try {
            const next = entry?.hostPath
              ? this.entryForPath(entry.hostPath)
              : entry?.path
                ? this.entryForContainer(entry.path)
                : undefined;
            if (next) this.entries = new Map([[next.id, next]]);
          } catch {
            console.error(
              `akho-backend: skipping workspace ${entry?.hostPath ?? entry?.path}`,
            );
          }
        }
      } catch {
        console.error("akho-backend: ignoring unreadable workspaces.json");
      }
    } else {
      for (const path of initial) {
        try {
          const entry = this.entryForContainer(path);
          this.entries = new Map([[entry.id, entry]]);
          break;
        } catch {
          console.error(`akho-backend: skipping workspace ${path}`);
        }
      }
      if (!this.entries.size) {
        try {
          const entry = this.entryForContainer(this.root);
          this.entries = new Map([[entry.id, entry]]);
        } catch {
          console.error("akho-backend: host root is not a directory");
        }
      }
    }
    this.persist();
  }

  rootPath(): string {
    return this.hostPrefix;
  }

  private hostToContainer(hostPath: string): string {
    const target = resolve(hostPath);
    if (!isUnder(this.hostPrefix, target)) {
      throw new Error(
        `folder ${target} is outside the mounted host root ${this.hostPrefix}. Set AKHO_HOST_MOUNT in compose .env to a parent folder (default is the host root /) and restart the stack.`,
      );
    }
    return join(this.root, relative(this.hostPrefix, target));
  }

  private containerToHost(containerPath: string): string | undefined {
    const root = realpathSync(this.root);
    if (!isUnder(root, containerPath)) return undefined;
    const rel = relative(root, containerPath);
    return this.hostPrefix === "/"
      ? rel
        ? join("/", rel)
        : "/"
      : rel
        ? join(this.hostPrefix, rel)
        : this.hostPrefix;
  }

  browse(path = ""): {
    root: string;
    path: string;
    parent: string | null;
    warning: string;
    entries: { name: string; path: string; isDir: boolean }[];
  } {
    const hostPath = !path
      ? this.hostPrefix
      : path.startsWith("/")
        ? resolve(path)
        : resolve(this.hostPrefix, path);
    let canonical: string;
    try {
      canonical = realpathSync(this.hostToContainer(hostPath));
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    if (!isUnder(realpathSync(this.root), canonical)) {
      throw new Error(
        "folder resolves outside the mounted host root (absolute symlink targets are not followed across the mount).",
      );
    }
    try {
      if (!statSync(canonical).isDirectory()) {
        throw new Error(`Folder is not a directory: ${hostPath}`);
      }
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    const shown = this.containerToHost(canonical) ?? hostPath;
    let dirEntries;
    try {
      dirEntries = readdirSync(canonical, { withFileTypes: true });
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    return {
      root: this.hostPrefix,
      path: shown,
      parent: shown === this.hostPrefix ? null : dirname(shown),
      warning: HOST_WARNING,
      entries: dirEntries
        .map((entry) => {
          let isDir = entry.isDirectory();
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = statSync(join(canonical, entry.name)).isDirectory();
            } catch {
              isDir = false;
            }
          }
          return {
            name: entry.name,
            path:
              shown === "/" ? join("/", entry.name) : join(shown, entry.name),
            isDir,
          };
        })
        .sort(
          (a, b) =>
            Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name),
        ),
    };
  }

  add(path: string): WorkspaceEntry {
    const entry = this.entryForPath(path);
    this.entries = new Map([[entry.id, entry]]);
    this.persist();
    return entry;
  }

  clear() {
    this.entries.clear();
    this.persist();
  }

  private entryForPath(path: string): WorkspaceEntry {
    if (!path.trim()) {
      path =
        this.hostHomePath ??
        (this.hostWorkspacePath
          ? dirname(this.hostWorkspacePath)
          : this.hostPrefix);
    }
    if (path === "/workspace" && existsSync("/workspace")) {
      try {
        realpathSync(this.hostToContainer(path));
      } catch {
        return this.entryForContainer("/workspace");
      }
    }
    const hostPath = path.startsWith("/")
      ? resolve(path)
      : resolve(this.hostPrefix, path);
    try {
      return this.entryForContainer(this.hostToContainer(hostPath), true);
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
  }

  private entryForContainer(
    path: string,
    mustBeUnderHostRoot = false,
  ): WorkspaceEntry {
    const canonical = realpathSync(resolve(path));
    if (!statSync(canonical).isDirectory()) {
      throw new Error("workspace path is not a directory");
    }
    if (mustBeUnderHostRoot && !isUnder(realpathSync(this.root), canonical)) {
      throw new Error(
        "folder resolves outside the mounted host root (absolute symlink targets are not followed across the mount).",
      );
    }
    const hostPath = this.containerToHost(canonical);
    const displayPath =
      hostPath ??
      (canonical === "/workspace" && this.hostWorkspacePath
        ? this.hostWorkspacePath
        : canonical);
    const entry: WorkspaceEntry = {
      id: workspaceIdForPath(canonical),
      path: canonical,
      ...(hostPath ? { hostPath } : {}),
      displayPath,
      name:
        displayPath.split(sep).filter(Boolean).pop() ?? displayPath,
    };
    return entry;
  }

  get(id: string): WorkspaceEntry | undefined {
    return this.entries.get(id);
  }

  list(): WorkspaceEntry[] {
    return [...this.entries.values()];
  }

  private persist() {
    writeFileSync(this.file, JSON.stringify(this.list(), null, 2) + "\n");
  }
}

export type SshInferenceProvider = "llamarack" | "llama.cpp" | "ollama";

export interface SshMachine {
  host: string;
  user?: string;
  sshPort: number;
  remotePort: number;
  provider: SshInferenceProvider;
}

const SSH_PROVIDER_DEFAULT_PORTS: Record<SshInferenceProvider, number> = {
  llamarack: 8888,
  "llama.cpp": 8080,
  ollama: 11434,
};

export function sshInferenceProvider(
  input: unknown,
  env: Record<string, string | undefined> = process.env,
): SshInferenceProvider {
  const raw = String(input ?? env.AKHO_SSH_INFERENCE_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return "llamarack";
  if (raw === "llamacpp" || raw === "llama-cpp" || raw === "llama_cpp") {
    return "llama.cpp";
  }
  if (
    raw === "openai" ||
    raw === "openai-compatible" ||
    raw === "local-openai" ||
    raw === "local openai" ||
    raw === "llamarack/llama.cpp"
  ) {
    return "llamarack";
  }
  if (raw === "llamarack" || raw === "llama.cpp" || raw === "ollama") {
    return raw;
  }
  throw new Error(
    "SSH inference provider must be llamarack, llama.cpp, or ollama (legacy explicit only)",
  );
}

export function validateSshMachine(
  input: any,
  env: Record<string, string | undefined> = process.env,
  legacySaved = false,
): SshMachine {
  const host = String(input?.host ?? "").trim();
  const user = String(input?.user ?? "").trim() || undefined;
  const sshPort = Number(input?.sshPort ?? 22);
  const provider = sshInferenceProvider(input?.provider, env);
  const envPort = Number(env.AKHO_SSH_INFERENCE_PORT ?? NaN);
  // A legacy saved entry without a provider carries the old default
  // Ollama port, not an explicit Ollama choice. Migrate it to the
  // generic default provider port; explicit provider or a custom
  // port is preserved exactly.
  const legacyDefaultPort =
    legacySaved &&
    input?.provider === undefined &&
    Number(input?.remotePort) === SSH_PROVIDER_DEFAULT_PORTS.ollama &&
    provider !== "ollama";
  const remotePort = Number(
    legacyDefaultPort
      ? SSH_PROVIDER_DEFAULT_PORTS[provider]
      : (input?.remotePort ??
        (Number.isInteger(envPort) && envPort > 0
          ? envPort
          : SSH_PROVIDER_DEFAULT_PORTS[provider])),
  );
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) {
    throw new Error("SSH host must be a hostname or IP address");
  }
  if (user && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(user)) {
    throw new Error("SSH user is invalid");
  }
  for (const [label, port] of [
    ["SSH port", sshPort],
    ["remote inference port", remotePort],
  ] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label} must be between 1 and 65535`);
    }
  }
  return { host, user, sshPort, remotePort, provider };
}

export function sshMachineKey(machine: Pick<SshMachine, "host">): string {
  return machine.host.trim().toLowerCase();
}

export function sshInferenceUrl(
  machine: Pick<SshMachine, "provider">,
  localPort: number,
): string {
  return machine.provider === "ollama"
    ? `http://127.0.0.1:${localPort}`
    : `http://127.0.0.1:${localPort}/v1/`;
}

export function sshInferenceSecretName(machine: Pick<SshMachine, "host" | "provider">): string | undefined {
  if (machine.provider === "ollama") return undefined;
  const provider = machine.provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const host = machine.host.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return host ? `${provider}_INFERENCE_API_KEY_${host}` : undefined;
}

export function extractTailscaleApprovalUrl(text: string): string | undefined {
  for (const candidate of text.match(/https:\/\/[^\s"'<>]+/g) ?? []) {
    const validated = validateTailscaleApprovalUrl(
      candidate.replace(/[).,;]+$/, ""),
    );
    if (validated) return validated;
  }
  return undefined;
}

export function parseSshHosts(configText: string): string[] {
  const hosts: string[] = [];
  for (const line of configText.split(/\r?\n/)) {
    const match = line.trim().match(/^Host\s+(.+)$/i);
    if (!match) continue;
    for (const host of match[1].trim().split(/\s+/)) {
      if (
        host &&
        !host.includes("*") &&
        !host.includes("?") &&
        !hosts.includes(host)
      ) {
        hosts.push(host);
      }
    }
  }
  return hosts;
}

export class SecretStoreFile {
  private file: string;
  constructor(
    dataDir: string,
    private token: string,
  ) {
    this.file = join(dataDir, "secrets.json");
  }
  private key(): Buffer {
    return createHash("sha256").update(this.token).digest();
  }
  private read(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }
  names(): string[] {
    return Object.keys(this.read()).sort();
  }
  set(name: string, value: string) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
      throw new Error("invalid secret name");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const all = this.read();
    all[name] = [
      iv.toString("base64"),
      cipher.getAuthTag().toString("base64"),
      body.toString("base64"),
    ].join(".");
    writeFileSync(this.file, JSON.stringify(all, null, 2) + "\n", {
      mode: 0o600,
    });
    chmodSync(this.file, 0o600);
  }
  delete(name: string) {
    const all = this.read();
    delete all[name];
    writeFileSync(this.file, JSON.stringify(all, null, 2) + "\n", {
      mode: 0o600,
    });
  }
  env(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, packed] of Object.entries(this.read())) {
      try {
        const [iv, tag, body] = packed
          .split(".")
          .map((part) => Buffer.from(part, "base64"));
        const decipher = createDecipheriv("aes-256-gcm", this.key(), iv);
        decipher.setAuthTag(tag);
        out[name] = Buffer.concat([
          decipher.update(body),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        console.error(`akho-backend: cannot decrypt secret ${name}`);
      }
    }
    return out;
  }
}

function secretEqual(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

export function wsProtocols(req: IncomingMessage): string[] {
  return String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);
}

function authorizedWs(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") && secretEqual(header.slice(7), token);
}

function isAllowedOrigin(origin: string, allowedOrigins: string[]): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

function isMutationMethod(method: string | undefined): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(method ?? "");
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ")
    ? header.slice(7)
    : String(req.headers["x-akho-token"] ?? "");
  return secretEqual(presented, token);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8 * 1024 * 1024) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const BINARY_TYPES: Record<
  string,
  { contentType: string; magic: (b: Uint8Array) => boolean }
> = {
  png: {
    contentType: "image/png",
    magic: (b) => b[0] === 0x89 && b[1] === 0x50,
  },
  jpg: {
    contentType: "image/jpeg",
    magic: (b) => b[0] === 0xff && b[1] === 0xd8,
  },
  jpeg: {
    contentType: "image/jpeg",
    magic: (b) => b[0] === 0xff && b[1] === 0xd8,
  },
  gif: {
    contentType: "image/gif",
    magic: (b) => String.fromCharCode(...b.slice(0, 3)) === "GIF",
  },
  webp: {
    contentType: "image/webp",
    magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "RIFF",
  },
  pdf: {
    contentType: "application/pdf",
    magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "%PDF",
  },
};

export function capabilities(options?: {
  llamarackUrl?: string;
  ollamaUrl?: string;
  secretNames?: string[];
}) {
  const configuredApiBase = configuredLlamarackApiBase({
    AKHO_LLAMARACK_URL: options?.llamarackUrl,
  });
  const apiBase = configuredApiBase ?? DEFAULT_LLAMARACK_API_BASE;
  const hasKey =
    Boolean(process.env[LLAMARACK_SECRET_NAME]?.trim()) ||
    Boolean(options?.secretNames?.includes(LLAMARACK_SECRET_NAME));
  return {
    schemaVersion: IPC_SCHEMA_VERSION,
    localInference: {
      provider: "llamarack",
      apiBase,
      inferenceUrl: apiBase,
      configured: Boolean(configuredApiBase),
      hasKey,
      secretName: LLAMARACK_SECRET_NAME,
      secretRef: LLAMARACK_SECRET_REF,
    },
    legacyOllama: {
      provider: "ollama",
      configured: Boolean(options?.ollamaUrl?.trim()),
      explicitOnly: true,
    },
    pairing: true,
    websocketSubprotocol: "akho.v1",
    fileRename: true,
    fileDelete: true,
    fileBinary: Object.keys(BINARY_TYPES),
    git: {
      actions: [
        "state",
        "diff",
        "commitDiff",
        "stage",
        "unstage",
        "stageHunk",
        "unstageHunk",
        "commit",
        "switchBranch",
      ],
      deferred: [
        "discard",
        "deleteUntracked",
        "discardHunk",
        "fetch",
        "pull",
        "push",
        "stashPush",
        "stashApply",
        "stashPop",
        "stashDrop",
      ],
      reason:
        "Destructive and network git actions need a native confirmation and credential channel the HTTP API does not have.",
    },
    shell: {
      argv: true,
      rawShell: true,
      terminal: true,
      cancel: true,
      reason:
        "Terminal is a user-opened raw PTY shell in the workspace, VSCode behavior.",
    },
    ssh: {
      status: true,
      connect: true,
      statusPath: "/api/ssh/status",
      connectPath: "/api/ssh/connect",
      connectMethod: "POST",
      journalPath: "/api/logs",
      reason:
        "SSH hosts are listed from the mounted host SSH config and connect only on explicit request. The host filesystem mount already exposes SSH keys to the agent, see the Open Folder warning.",
    },
    hostFilesystem: { browse: true, warning: HOST_WARNING },
    secretStore: { encryptedAtRest: true },
  };
}

export function createBackendServer(options: ServerOptions) {
  process.env.CONTINUE_GLOBAL_DIR = join(options.dataDir, "global");
  process.env.CONTINUE_APP_CONFIG_PATH = join(
    options.dataDir,
    "global",
    "app-config.yaml",
  );
  const registry = new WorkspaceRegistry(
    options.hostRoot,
    options.dataDir,
    options.workspaces,
    options.hostPathPrefix,
    options.hostWorkspacePath,
    options.hostHomePath,
  );
  const secrets = new SecretStoreFile(options.dataDir, options.token);
  const toolLogs: string[] = [];
  const toolLog = (line: string, record = true) => {
    const source = line.startsWith("code-review-graph")
      ? "CodeReview"
      : line.startsWith("github MCP")
        ? "GitHubMCP"
        : "Backend";
    const severity = /error|failed|missing/i.test(line) ? "ERROR" : "INFO";
    const stamped = `${new Date().toISOString()} ${severity} [${source}] ${line}`;
    if (record) {
      toolLogs.push(stamped);
      if (toolLogs.length > 500) toolLogs.splice(0, toolLogs.length - 500);
    }
    console.error(`akho-backend: ${line}`);
    return stamped;
  };
  const sshJournalFile = join(options.dataDir, "ssh-journal.log");
  const sshLog = (line: string) => {
    const stamped = toolLog(line, false);
    try {
      if (
        existsSync(sshJournalFile) &&
        statSync(sshJournalFile).size > 512 * 1024
      ) {
        const kept = readFileSync(sshJournalFile, "utf8")
          .split(/\n/)
          .filter(Boolean)
          .slice(-499);
        writeFileSync(sshJournalFile, kept.join("\n") + "\n", { mode: 0o600 });
      }
      appendFileSync(sshJournalFile, stamped + "\n", { mode: 0o600 });
    } catch {
      toolLogs.push(stamped);
      if (toolLogs.length > 500) toolLogs.splice(0, toolLogs.length - 500);
    }
  };
  try {
    purgeSshProviderModels();
    const migratedLocal = migrateLocalProviderModels();
    if (migratedLocal) {
      toolLog(
        `local provider migration collapsed ${migratedLocal} duplicate entr${migratedLocal === 1 ? "y" : "ies"} to one meaningful identity`,
      );
    }
  } catch (error) {
    toolLog(
      `local provider migration failed: ${String((error as Error)?.message ?? error)}`,
    );
  }
  type IndexState = {
    state: "indexing" | "ready" | "error";
    workspace: string;
    cacheDir: string;
    detail: string;
    updatedAt: string;
  };
  let indexState: IndexState | undefined;
  let indexRunningFor = "";
  const cacheDirFor = (workspacePath: string) =>
    join(
      options.dataDir,
      "code-review-graph",
      createHash("sha256").update(resolve(workspacePath)).digest("hex").slice(0, 16),
    );
  const githubRepoFor = (workspacePath: string) => {
    try {
      const config = readFileSync(join(workspacePath, ".git", "config"), "utf8");
      const url = config.match(/url\s*=\s*(\S+)/)?.[1] ?? "";
      const match = url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
      return match ? { owner: match[1], repo: match[2] } : undefined;
    } catch {
      return undefined;
    }
  };
  const githubAuth = () => {
    if (secrets.names().includes("GITHUB_MCP_TOKEN"))
      return { state: "ready", detail: "GitHub MCP auth from credential store secret GITHUB_MCP_TOKEN." };
    if (process.env.GITHUB_MCP_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN)
      return { state: "ready", detail: "GitHub MCP auth from env secret reference." };
    const dirs = [
      process.env.AKHO_GH_CONFIG_DIR,
      process.env.GH_CONFIG_DIR,
      process.env.HOME ? join(process.env.HOME, ".config", "gh") : undefined,
    ].filter(Boolean) as string[];
    for (const dir of dirs) {
      try {
        const text = readFileSync(join(dir, "hosts.yml"), "utf8");
        if (/^github\.com:/m.test(text) && /^\s+oauth_token:\s*\S+/m.test(text))
          return { state: "ready", detail: "GitHub MCP auth from existing gh auth, mounted read-only." };
        if (/^github\.com:/m.test(text))
          return {
            state: "error",
            detail:
              "GitHub MCP auth: gh is signed in on the host but its token is in the OS keyring, which Docker cannot read. Save GITHUB_MCP_TOKEN in Settings credential store (seed it from gh auth token on the host), then reopen the folder. Never paste a token into repo or config files.",
          };
      } catch {}
    }
    return {
      state: "error",
      detail:
        "GitHub MCP auth missing. Run gh auth login on the host or save GITHUB_MCP_TOKEN in Settings credential store, then reopen the folder or restart the stack. Never paste a token into repo or config files.",
    };
  };
  const startIndex = (entry: WorkspaceEntry) => {
    const cacheDir = cacheDirFor(entry.path);
    if (indexRunningFor === entry.path && indexState?.state === "indexing") return;
    if (indexState?.workspace === entry.displayPath && indexState.state === "ready" && existsSync(join(cacheDir, "graph.db"))) {
      toolLog(`code-review-graph ready (cached) workspace=${entry.displayPath} cache=${cacheDir}`);
      return;
    }
    indexRunningFor = entry.path;
    indexState = {
      state: "indexing",
      workspace: entry.displayPath,
      cacheDir,
      detail: `code-review-graph indexing ${entry.displayPath} into single keyed cache.`,
      updatedAt: new Date().toISOString(),
    };
    toolLog(indexState.detail);
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(join(options.dataDir, "home"), { recursive: true });
    const child = spawn(
      process.env.AKHO_CODE_REVIEW_GRAPH_BIN || "code-review-graph",
      ["build", "--repo", entry.path, "--data-dir", cacheDir, "--wait", "-q"],
      {
        env: {
          ...process.env,
          CRG_DATA_DIR: cacheDir,
          HOME: join(options.dataDir, "home"),
        },
      },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2000);
    });
    child.on("error", (error) => {
      indexRunningFor = "";
      indexState = {
        state: "error",
        workspace: entry.displayPath,
        cacheDir,
        detail: `code-review-graph auto-index failed: ${error.message}. The pinned binary should be in the Docker image; rebuild or update the stack, no host install needed.`,
        updatedAt: new Date().toISOString(),
      };
      toolLog(indexState.detail);
    });
    child.on("exit", (code) => {
      if (indexRunningFor !== entry.path) return;
      indexRunningFor = "";
      indexState =
        code === 0
          ? {
              state: "ready",
              workspace: entry.displayPath,
              cacheDir,
              detail: `code-review-graph ready for ${entry.displayPath}.`,
              updatedAt: new Date().toISOString(),
            }
          : {
              state: "error",
              workspace: entry.displayPath,
              cacheDir,
              detail: `code-review-graph auto-index failed (exit ${code}): ${stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? "unknown error"}`,
              updatedAt: new Date().toISOString(),
            };
      toolLog(indexState.detail);
    });
  };
  const toolStatus = () => {
    const entry = registry.list()[0];
    const auth = githubAuth();
    return {
      codeReview: indexState ?? {
        state: "error",
        workspace: entry?.displayPath ?? "",
        cacheDir: entry ? cacheDirFor(entry.path) : "",
        detail: "code-review-graph has not indexed a workspace yet. Open a folder to auto-index it.",
        updatedAt: new Date().toISOString(),
      },
      github: {
        ...auth,
        repo: entry ? (githubRepoFor(entry.path) ?? null) : null,
        detail:
          auth.state === "ready" && entry && githubRepoFor(entry.path)
            ? `${auth.detail} Repository ${githubRepoFor(entry.path)!.owner}/${githubRepoFor(entry.path)!.repo} derived from git remote.`
            : auth.detail,
      },
    };
  };
  for (const entry of registry.list()) startIndex(entry);
  toolLog(`github MCP ${githubAuth().state}: ${githubAuth().detail}`);
  const sshLastResult = new Map<
    string,
    { state: string; error: string; approvalUrl?: string; machine: SshMachine }
  >();
  const sshTunnels = new Map<
    string,
    {
      child: ChildProcess;
      localPort: number;
      models: string[];
      modelIdentities: DiscoveredModelIdentity[];
      machine: SshMachine;
    }
  >();
  const sshMachinesFile = join(options.dataDir, "ssh-machines.json");
  const savedSshMachines = (): SshMachine[] => {
    try {
      const parsed = JSON.parse(readFileSync(sshMachinesFile, "utf8"));
      return (Array.isArray(parsed) ? parsed : []).flatMap((entry) => {
        try {
          return [validateSshMachine(entry, process.env, true)];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  };
  const saveSshMachine = (machine: SshMachine) => {
    const all = savedSshMachines().filter(
      (entry) => sshMachineKey(entry) !== sshMachineKey(machine),
    );
    all.push(machine);
    writeFileSync(sshMachinesFile, JSON.stringify(all, null, 2) + "\n", {
      mode: 0o600,
    });
    chmodSync(sshMachinesFile, 0o600);
  };
  const knownSshMachines = (): (SshMachine & { source: string })[] => {
    let configHosts: string[] = [];
    try {
      configHosts = parseSshHosts(readFileSync(options.sshConfigPath, "utf8"));
    } catch {}
    const byKey = new Map<string, SshMachine & { source: string }>();
    for (const host of configHosts) {
      const machine = validateSshMachine({ host, sshPort: 22 });
      byKey.set(sshMachineKey(machine), { ...machine, source: "ssh-config" });
    }
    for (const machine of savedSshMachines()) {
      byKey.set(sshMachineKey(machine), { ...machine, source: "saved" });
    }
    return [...byKey.values()];
  };
  const sshModelInfo = (identities: DiscoveredModelIdentity[]) =>
    Object.fromEntries(
      identities.map((identity) => [
        identity.upstreamId,
        {
          ...identity.metadata,
          id: identity.upstreamId,
          displayName: identity.displayName,
          legacyAliases: identity.legacyAliases,
        },
      ]),
    );
  const sshConnectedDetail = (
    models: string[],
    identities: DiscoveredModelIdentity[],
  ) => {
    const names = identities
      .map((identity) => identity.displayName)
      .filter(Boolean);
    return `Connected, ${models.length} models${names.length ? `: ${names.join(", ")}` : ""}`;
  };
  const sshStatusHosts = () => {
    const blockers = readFleetBlockers();
    const machines = new Map<string, SshMachine & { source: string }>();
    for (const machine of knownSshMachines()) {
      machines.set(sshMachineKey(machine), machine);
    }
    for (const tunnel of sshTunnels.values()) {
      const key = sshMachineKey(tunnel.machine);
      if (!machines.has(key)) {
        machines.set(key, { ...tunnel.machine, source: "connected" });
      }
    }
    for (const last of sshLastResult.values()) {
      const key = sshMachineKey(last.machine);
      if (!machines.has(key)) {
        machines.set(key, { ...last.machine, source: "last-attempt" });
      }
    }
    return [...machines.values()].map((known) => {
      const key = sshMachineKey(known);
      let tunnel = sshTunnels.get(key);
      if (tunnel && tunnel.child.exitCode !== null) {
        sshTunnels.delete(key);
        tunnel = undefined;
        try {
          purgeSshProviderModels(known.host);
        } catch {}
        sshLog(`ssh tunnel exited host=${known.host} models purged`);
      }
      const machine = tunnel
        ? { ...known, ...tunnel.machine, source: known.source }
        : known;
      const last = tunnel ? undefined : sshLastResult.get(key);
      const approvalUrl = validateTailscaleApprovalUrl(last?.approvalUrl);
      const blocker = tunnel
        ? undefined
        : blockers.find(
            (entry) =>
              entry.machine === machine.host &&
              (entry.user ?? "") === (machine.user ?? "") &&
              entry.sshPort === machine.sshPort &&
              entry.remotePort === machine.remotePort,
          );
      const models = tunnel?.models ?? [];
      const modelIdentities = tunnel?.modelIdentities ?? [];
      return {
        ...machine,
        id: machine.host,
        label: machine.host,
        displayName: machine.host,
        detail: tunnel
          ? sshConnectedDetail(models, modelIdentities)
          : (last?.error ?? "Disconnected, 0 models"),
        connected: Boolean(tunnel),
        state: tunnel ? "connected" : (last?.state ?? "disconnected"),
        models,
        modelIdentities,
        modelInfo: sshModelInfo(modelIdentities),
        ...(tunnel
          ? {
              inferenceUrl: sshInferenceUrl(machine, tunnel.localPort),
              ...(machine.provider === "ollama"
                ? { ollamaUrl: `http://127.0.0.1:${tunnel.localPort}` }
                : {}),
            }
          : {}),
        ...(last
          ? {
              error: last.error,
              ...(approvalUrl ? { approvalUrl } : {}),
            }
          : {}),
        ...(blocker ? { blocker } : {}),
      };
    });
  };
  let lastSshStatusSignature = (() => {
    try {
      const lines = readFileSync(sshJournalFile, "utf8")
        .split(/\n/)
        .filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const match = lines[i].match(/ssh status served hosts=\d+ ?(.*)$/);
        if (match) return match[1];
      }
    } catch {}
    return "";
  })();
  const ollamaParallelFile = join(options.dataDir, "ollama-parallel.json");
  const ollamaParallelSettings = (): Record<string, any> => {
    try {
      const parsed = JSON.parse(readFileSync(ollamaParallelFile, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };
  const validateOllamaParallel = (input: any) => {
    const scope = String(input?.scope ?? "local").trim();
    if (!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(scope) && !/^https?:\/\//i.test(scope)) {
      throw new Error("Ollama scope must be a device name or endpoint URL.");
    }
    const parallelSlots = Number(input?.parallelSlots ?? 1);
    const maxLoadedModels = Number(input?.maxLoadedModels ?? 1);
    const contextWarningTokens = Number(input?.contextWarningTokens ?? 32768);
    if (!Number.isInteger(parallelSlots) || parallelSlots < 1 || parallelSlots > 16) {
      throw new Error("Parallel slots must be a whole number from 1 to 16.");
    }
    if (!Number.isInteger(maxLoadedModels) || maxLoadedModels < 1 || maxLoadedModels > 8) {
      throw new Error("Max loaded models must be a whole number from 1 to 8.");
    }
    if (!Number.isInteger(contextWarningTokens) || contextWarningTokens < 0 || contextWarningTokens > 1048576) {
      throw new Error("Context warning tokens must be from 0 to 1048576.");
    }
    return { scope, parallelSlots, maxLoadedModels, contextWarningTokens };
  };
  const ollamaParallelFor = (scope: string) =>
    validateOllamaParallel({
      scope,
      ...(ollamaParallelSettings()[scope] ?? {}),
    });
  const ollamaEndpointForScope = (
    scope: string,
  ): { endpoint?: string; configured: boolean; error?: string } => {
    if (scope === "local") {
      return options.ollamaUrl
        ? { endpoint: options.ollamaUrl, configured: true }
        : {
            configured: false,
            error:
              "Ollama is legacy explicit only: set OLLAMA_URL or configure an Ollama provider explicitly. No default Ollama endpoint is probed.",
          };
    }
    if (/^https?:\/\//i.test(scope)) {
      const endpoint = scope.replace(/\/+$/, "");
      return options.ollamaUrl && endpoint === options.ollamaUrl
        ? { endpoint, configured: true }
        : {
            configured: false,
            error:
              "Ollama is legacy explicit only: a URL scope must match the explicitly configured OLLAMA_URL. No other endpoint is probed.",
          };
    }
    const machine = knownSshMachines().find((entry) => entry.host === scope);
    if (!machine) {
      return { configured: false, error: "device disconnected" };
    }
    if (machine.provider !== "ollama") {
      return {
        configured: false,
        error: `Ollama is legacy explicit only: ${scope} uses ${machine.provider}, so no Ollama endpoint is probed.`,
      };
    }
    const tunnel = sshTunnels.get(sshMachineKey(machine));
    return tunnel
      ? { endpoint: `http://127.0.0.1:${tunnel.localPort}`, configured: true }
      : { configured: true, error: "device disconnected" };
  };
  const ollamaParallelHealth = async (scope: string) => {
    const resolved = ollamaEndpointForScope(scope);
    const endpoint = resolved.endpoint;
    if (!endpoint) {
      return {
        ok: false,
        configured: resolved.configured,
        legacy: true,
        endpoint: null,
        models: [],
        loaded: [],
        error: resolved.error ?? "device disconnected",
      };
    }
    try {
      const [tags, ps] = await Promise.all([
        fetch(new URL("api/tags", `${endpoint}/`), { signal: AbortSignal.timeout(5000) }),
        fetch(new URL("api/ps", `${endpoint}/`), { signal: AbortSignal.timeout(5000) }).catch(() => null),
      ]);
      if (!tags.ok) return { ok: false, configured: true, legacy: true, endpoint, models: [], loaded: [], status: tags.status };
      const tagPayload = (await tags.json()) as { models?: { name?: string }[] };
      const psPayload = ps?.ok ? ((await ps.json()) as { models?: any[] }) : { models: [] };
      return {
        ok: true,
        configured: true,
        legacy: true,
        endpoint,
        models: (tagPayload.models ?? []).map((model) => model.name).filter(Boolean),
        loaded: (psPayload.models ?? []).map((model) => ({
          name: model.name,
          contextLength: model.context_length,
          sizeVram: model.size_vram,
        })),
      };
    } catch (error) {
      return { ok: false, configured: true, legacy: true, endpoint, models: [], loaded: [], error: String((error as Error)?.message ?? error) };
    }
  };
  const ollamaParallelWarning = (settings: any) =>
    settings.contextWarningTokens > 0 &&
    settings.parallelSlots * settings.contextWarningTokens > settings.contextWarningTokens
      ? `Warning: ${settings.parallelSlots} slots can multiply context memory toward ${settings.parallelSlots * settings.contextWarningTokens} tokens before queueing.`
      : "";
  const pairing = {
    code: normalizePairingCode(options.pairingCode ?? ""),
    expiresAt: options.pairingCodeExpiresAt ?? Date.now() + 10 * 60 * 1000,
    attempts: 0,
    used: false,
  };
  const shellManager = new ShellRunManager();
  const shellRuns = new Map<
    string,
    { workspaceId: string; outcome?: unknown; error?: string }
  >();
  const terminals = new Map<
    string,
    { workspaceId: string; proc: pty.IPty; output: string; exited?: number }
  >();
  const managers = new Map<string, EngineManager>();
  const clients = new Map<string, Set<WebSocket>>();
  const requestClients = new Map<string, WebSocket>();

  function managerFor(entry: WorkspaceEntry): EngineManager {
    let manager = managers.get(entry.id);
    if (manager) return manager;
    manager = new EngineManager({
      workspaceId: entry.id,
      workspacePath: entry.path,
      spawnSpec: (generation) => ({
        command: process.execPath,
        args: [options.enginePath, entry.path],
        env: {
          ...process.env,
          ...secrets.env(),
          OLLAMA_URL: options.ollamaUrl,
          AKHO_LLAMARACK_URL: options.llamarackUrl,
          AKHO_TOKEN: undefined,
          CONTINUE_GLOBAL_DIR: join(options.dataDir, "global"),
          CONTINUE_USER_DATA_DIR: join(options.dataDir, "global"),
          CONTINUE_WORKSPACE_ID: entry.id,
          AKHO_WORKSPACE_HOST_PATH: entry.hostPath ?? entry.path,
          CONTINUE_ENGINE_GENERATION: String(generation),
        },
      }),
      onMessage: (msg) => {
        const text = JSON.stringify(msg);
        const requester = msg.messageId
          ? requestClients.get(msg.messageId)
          : undefined;
        if (requester) {
          if (requester.readyState === requester.OPEN) requester.send(text);
          if (msg.data?.done) requestClients.delete(msg.messageId);
          return;
        }
        for (const client of clients.get(entry.id) ?? []) {
          if (client.readyState === client.OPEN) client.send(text);
        }
      },
      onStateChange: (state, generation) => {
        const text = JSON.stringify({
          messageType: "akho/engineState",
          messageId: `state-${generation}-${state}`,
          data: { state, generation, workspaceId: entry.id },
          schemaVersion: IPC_SCHEMA_VERSION,
        });
        for (const client of clients.get(entry.id) ?? []) {
          if (client.readyState === client.OPEN) client.send(text);
        }
      },
    });
    managers.set(entry.id, manager);
    return manager;
  }

  async function retireWorkspaces(ids: Set<string>) {
    for (const [id, session] of terminals) {
      if (!ids.has(session.workspaceId)) continue;
      try {
        session.proc.kill();
      } catch {}
      terminals.delete(id);
    }
    for (const [runId, record] of shellRuns) {
      if (!ids.has(record.workspaceId)) continue;
      shellManager.cancel(runId);
      shellRuns.delete(runId);
    }
    for (const id of ids) {
      for (const client of clients.get(id) ?? []) client.close();
      clients.delete(id);
      const manager = managers.get(id);
      managers.delete(id);
      if (manager) await manager.stop().catch(() => undefined);
    }
  }

  const server = createServer(async (req, res) => {
    let sshAttempt = false;
    let sshLabel = "ssh connect";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") {
        return sendJson(res, 200, {
          ok: true,
          service: "akho-backend",
          schemaVersion: IPC_SCHEMA_VERSION,
        });
      }
      if (url.pathname === "/api/pairing/exchange") {
        if (req.headers.origin) {
          return sendJson(res, 403, {
            error: "pairing is restricted to origin-less native clients",
          });
        }
        if (req.method !== "POST") {
          return sendJson(res, 405, { error: "method not allowed" });
        }
        const body = JSON.parse(await readBody(req));
        const client = body?.client;
        if (
          client !== undefined &&
          (typeof client !== "string" || client.length > 64)
        ) {
          return sendJson(res, 400, { error: "invalid client" });
        }
        const presented = normalizePairingCode(String(body?.code ?? ""));
        const valid =
          !pairing.used &&
          pairing.attempts < 5 &&
          Date.now() <= pairing.expiresAt &&
          secretEqual(presented, pairing.code);
        if (!valid) {
          pairing.attempts += 1;
          return sendJson(res, 401, { error: "invalid pairing code" });
        }
        pairing.used = true;
        if (options.pairingCodePath) {
          rmSync(options.pairingCodePath, { force: true });
        }
        const workspace = registry.list()[0];
        return sendJson(res, 200, {
          token: options.token,
          workspaceId: workspace?.id,
          workspace,
          client,
        });
      }
      const pathname =
        url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
      const sshConnectPath = pathname === "/api/ssh/connect";
      const sshStatusPath = pathname === "/api/ssh/status";
      const sshUnknownPath =
        pathname.startsWith("/api/ssh/") && !sshConnectPath && !sshStatusPath;
      sshAttempt = sshConnectPath || sshStatusPath || sshUnknownPath;
      sshLabel = sshStatusPath ? "ssh status" : "ssh connect";
      const corsHeaders: Record<string, string> =
        req.headers.origin &&
        isAllowedOrigin(req.headers.origin, options.allowedOrigins)
          ? {
              "access-control-allow-origin": req.headers.origin,
              vary: "Origin",
            }
          : {};
      if (sshAttempt && req.method === "OPTIONS") {
        if (
          !req.headers.origin ||
          !isAllowedOrigin(req.headers.origin, options.allowedOrigins)
        ) {
          sshLog(`${sshLabel} rejected state=untrusted-origin`);
          return sendJson(res, 403, {
            ok: false,
            state: "untrusted-origin",
            error: "untrusted request origin",
          });
        }
        console.error(
          `akho-backend: ${sshLabel} preflight state=allowed origin=${req.headers.origin}`,
        );
        res.writeHead(204, {
          ...corsHeaders,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, authorization",
          "access-control-max-age": "600",
        });
        return res.end();
      }
      if (!authorized(req, options.token)) {
        if (sshAttempt) sshLog(`${sshLabel} rejected state=unauthorized`);
        return sendJson(
          res,
          401,
          { error: "unauthorized" },
          sshAttempt ? corsHeaders : {},
        );
      }
      if (
        req.headers.origin &&
        !isAllowedOrigin(req.headers.origin, options.allowedOrigins)
      ) {
        if (sshAttempt) sshLog(`${sshLabel} rejected state=untrusted-origin`);
        return sendJson(res, 403, { error: "untrusted request origin" });
      }
      if (
        isMutationMethod(req.method) &&
        !req.headers.origin &&
        !authorizedWs(req, options.token)
      ) {
        if (sshAttempt) sshLog(`${sshLabel} rejected state=missing-origin`);
        return sendJson(
          res,
          403,
          { error: "missing request origin" },
          sshAttempt ? corsHeaders : {},
        );
      }
      if (sshUnknownPath) {
        const safePath =
          /^[A-Za-z0-9/_-]+$/.test(pathname) && pathname.length < 80
            ? pathname
            : "redacted";
        sshLog(`ssh connect rejected state=unknown-route path=${safePath}`);
        return sendJson(
          res,
          404,
          {
            ok: false,
            connected: false,
            state: "unknown-route",
            models: [],
            modelIdentities: [],
            modelInfo: {},
            hosts: sshStatusHosts(),
            error: "unknown SSH route",
          },
          corsHeaders,
        );
      }
      if (
        (sshConnectPath && req.method !== "POST") ||
        (sshStatusPath && req.method !== "GET")
      ) {
        sshLog(
          `${sshLabel} rejected state=method-not-allowed method=${String(req.method ?? "").replace(/[^A-Z]/g, "")}`,
        );
        return sendJson(
          res,
          405,
          {
            ok: false,
            state: "method-not-allowed",
            error: "method not allowed",
          },
          corsHeaders,
        );
      }
      if (url.pathname === "/api/ollama/health" && req.method === "GET") {
        if (!options.ollamaUrl) {
          return sendJson(res, 200, {
            ok: false,
            configured: false,
            legacy: true,
            provider: "ollama",
            url: null,
            models: [],
            modelCount: 0,
            error:
              "Ollama is legacy explicit only: set OLLAMA_URL or configure an Ollama provider explicitly. No default Ollama endpoint is probed.",
          });
        }
        try {
          const response = await fetch(
            new URL("api/tags", `${options.ollamaUrl}/`),
            { signal: AbortSignal.timeout(5000) },
          );
          if (!response.ok) {
            return sendJson(res, 503, {
              ok: false,
              configured: true,
              legacy: true,
              provider: "ollama",
              url: options.ollamaUrl,
              models: [],
              status: response.status,
            });
          }
          const payload = (await response.json()) as {
            models?: { name?: string }[];
          };
          const models = (payload.models ?? [])
            .map((model) => model.name)
            .filter((name): name is string => Boolean(name));
          return sendJson(res, 200, {
            ok: true,
            configured: true,
            legacy: true,
            provider: "ollama",
            url: options.ollamaUrl,
            models,
            modelCount: models.length,
          });
        } catch (error) {
          return sendJson(res, 503, {
            ok: false,
            configured: true,
            legacy: true,
            provider: "ollama",
            url: options.ollamaUrl,
            models: [],
            error: String((error as Error)?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/ollama/parallel" && req.method === "GET") {
        try {
          const settings = ollamaParallelFor(url.searchParams.get("scope") ?? "local");
          return sendJson(res, 200, {
            scope: settings.scope,
            settings,
            health: await ollamaParallelHealth(settings.scope),
            warning: ollamaParallelWarning(settings),
          });
        } catch (error) {
          return sendJson(res, 400, { error: String((error as Error)?.message ?? error) });
        }
      }
      if (url.pathname === "/api/ollama/parallel" && req.method === "POST") {
        try {
          const body = JSON.parse(await readBody(req));
          const settings = validateOllamaParallel(body);
          if (
            /^https?:\/\//i.test(settings.scope) &&
            settings.scope.replace(/\/+$/, "") !== options.ollamaUrl
          ) {
            return sendJson(res, 400, {
              error:
                "Ollama is legacy explicit only: a URL scope must match the explicitly configured OLLAMA_URL.",
            });
          }
          const all = ollamaParallelSettings();
          all[settings.scope] = settings;
          writeFileSync(ollamaParallelFile, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
          chmodSync(ollamaParallelFile, 0o600);
          const restart = body?.restart === true;
          return sendJson(res, 200, {
            scope: settings.scope,
            settings,
            applied: true,
            restarted: false,
            restartHint: restart
              ? `Restart Ollama explicitly with OLLAMA_NUM_PARALLEL=${settings.parallelSlots} OLLAMA_MAX_LOADED_MODELS=${settings.maxLoadedModels}, then rediscovery health is checked here. Managed SSH start uses these scoped settings on reconnect.`
              : "Saved. Restart Ollama explicitly to apply server slots.",
            health: await ollamaParallelHealth(settings.scope),
            warning: ollamaParallelWarning(settings),
          });
        } catch (error) {
          return sendJson(res, 400, { error: String((error as Error)?.message ?? error) });
        }
      }
      if (url.pathname === "/api/capabilities" && req.method === "GET") {
        return sendJson(
          res,
          200,
          capabilities({
            llamarackUrl: options.llamarackUrl,
            ollamaUrl: options.ollamaUrl,
            secretNames: secrets.names(),
          }),
        );
      }
      if (sshStatusPath && req.method === "GET") {
        const hosts = sshStatusHosts();
        const signature = hosts
          .map((host) => `${host.host}:${host.state}:${host.models.length}`)
          .join(" ");
        if (signature !== lastSshStatusSignature) {
          lastSshStatusSignature = signature;
          sshLog(`ssh status served hosts=${hosts.length} ${signature}`);
        }
        return sendJson(
          res,
          200,
          {
            capability: true,
            configPath: options.sshConfigPath,
            blockers: readFleetBlockers(),
            hosts,
            warning: HOST_WARNING,
          },
          corsHeaders,
        );
      }
      if (sshConnectPath && req.method === "POST") {
        let body: any;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          sshLog("ssh connect rejected state=invalid error=invalid-json");
          return sendJson(
            res,
            400,
            {
              ok: false,
              connected: false,
              state: "invalid",
              detail: "SSH connect body must be JSON",
              models: [],
              modelIdentities: [],
              modelInfo: {},
              hosts: sshStatusHosts(),
              error: "SSH connect body must be JSON",
            },
            corsHeaders,
          );
        }
        let machine: SshMachine;
        try {
          const known = knownSshMachines().find(
            (entry) =>
              entry.host.toLowerCase() ===
              String(body?.host ?? "").trim().toLowerCase(),
          );
          machine = validateSshMachine({
            host: body?.host,
            user: body?.user ?? known?.user,
            sshPort: body?.sshPort ?? known?.sshPort ?? 22,
            provider: body?.provider ?? known?.provider,
            remotePort:
              body?.remotePort ??
              (body?.provider ? undefined : known?.remotePort),
          });
        } catch (error) {
          const message = String((error as Error)?.message ?? error);
          sshLog(`ssh connect rejected state=invalid error=${message}`);
          return sendJson(
            res,
            400,
            {
              ok: false,
              connected: false,
              state: "invalid",
              detail: message,
              models: [],
              modelIdentities: [],
              modelInfo: {},
              hosts: sshStatusHosts(),
              error: message,
            },
            corsHeaders,
          );
        }
        const key = sshMachineKey(machine);
        sshLog(
          `ssh ${body?.disconnect ? "disconnect" : "connect"} requested host=${machine.host} user=${machine.user ?? ""} provider=${machine.provider} remotePort=${machine.remotePort}`,
        );
        if (body?.save) saveSshMachine(machine);
        if (body?.disconnect) {
          sshTunnels.get(key)?.child.kill();
          sshTunnels.delete(key);
          sshLastResult.delete(key);
          clearFleetBlocker(machine);
          try {
            purgeSshProviderModels(machine.host);
          } catch {}
          for (const manager of managers.values()) {
            void manager.restartWhenIdle().catch(() => undefined);
          }
          sshLog(`ssh disconnect succeeded host=${machine.host}`);
          return sendJson(res, 200, {
            ok: true,
            ...machine,
            id: machine.host,
            label: machine.host,
            displayName: machine.host,
            detail: "Disconnected, 0 models",
            modelInfo: {},
            hosts: sshStatusHosts(),
            connected: false,
            state: "disconnected",
            models: [],
            modelIdentities: [],
          }, corsHeaders);
        }
        const existing = sshTunnels.get(key);
        if (existing) {
          const sameMachine =
            existing.child.exitCode === null &&
            (existing.machine.user ?? "") === (machine.user ?? "") &&
            existing.machine.sshPort === machine.sshPort &&
            existing.machine.provider === machine.provider &&
            existing.machine.remotePort === machine.remotePort;
          if (sameMachine) {
            clearFleetBlocker(machine);
            sshLastResult.delete(key);
            sshLog(
              `ssh connect already-connected host=${machine.host} provider=${machine.provider} models=${existing.models.join(",")}`,
            );
            return sendJson(res, 200, {
              ok: true,
              ...machine,
              id: machine.host,
              label: machine.host,
              displayName: machine.host,
              detail: sshConnectedDetail(
                existing.models,
                existing.modelIdentities,
              ),
              modelInfo: sshModelInfo(existing.modelIdentities),
              hosts: sshStatusHosts(),
              connected: true,
              state: "connected",
              models: existing.models,
              modelIdentities: existing.modelIdentities,
              inferenceUrl: sshInferenceUrl(machine, existing.localPort),
              ...(machine.provider === "ollama"
                ? { ollamaUrl: `http://127.0.0.1:${existing.localPort}` }
                : {}),
            }, corsHeaders);
          }
          sshLog(`ssh connect replacing stale tunnel host=${machine.host}`);
          existing.child.kill();
          sshTunnels.delete(key);
          try {
            purgeSshProviderModels(machine.host);
          } catch {}
        }
        let localPort =
          18100 +
          (createHash("sha256").update(key).digest().readUInt16BE(0) % 500);
        while (
          [...sshTunnels.values()].some(
            (tunnel) => tunnel.localPort === localPort,
          )
        ) {
          localPort += 1;
        }
        const destination = machine.user
          ? `${machine.user}@${machine.host}`
          : machine.host;
        const child = spawn(
          "ssh",
          [
            "-F",
            options.sshConfigPath,
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            `UserKnownHostsFile=${join(options.dataDir, "known_hosts")}`,
            "-p",
            String(machine.sshPort),
            "-N",
            "-L",
            `127.0.0.1:${localPort}:127.0.0.1:${machine.remotePort}`,
            destination,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr?.on("data", (chunk) => {
          stderr = (stderr + String(chunk)).slice(-2000);
        });
        child.on("error", (error) => {
          stderr = (stderr + String(error.message)).slice(-2000);
        });
        let models: string[] | undefined;
        let modelIdentities: DiscoveredModelIdentity[] = [];
        const modelContextLengths = new Map<string, number>();
        let approvalUrl: string | undefined;
        let probeStatus: number | undefined;
        const secretName = sshInferenceSecretName(machine);
        const inferenceKey = secretName
          ? (secrets.env()[secretName] ?? process.env[secretName])
          : undefined;
        for (let attempt = 0; attempt < 40 && !models; attempt++) {
          if (child.exitCode !== null) break;
          approvalUrl = extractTailscaleApprovalUrl(stderr);
          if (approvalUrl) break;
          try {
            const probePath =
              machine.provider === "ollama" ? "api/tags" : "v1/models";
            const response = await fetch(
              `http://127.0.0.1:${localPort}/${probePath}`,
              {
                signal: AbortSignal.timeout(2000),
                headers: inferenceKey
                  ? { authorization: `Bearer ${inferenceKey}` }
                  : undefined,
              },
            );
            probeStatus = response.status;
            if (response.ok) {
              const payload = (await response.json()) as {
                models?: { name?: string }[];
                data?: { id?: string }[];
              };
              const rawEntries =
                machine.provider === "ollama"
                  ? (payload.models ?? []).map((model: any) => ({
                      ...model,
                      id: model.name,
                    }))
                  : (payload.data ?? []);
              modelIdentities = deriveModelIdentities(rawEntries, {
                provider: machine.provider,
                origin: "ssh",
                originName: machine.host,
              });
              models = modelIdentities
                .filter((identity) => identity.publishable)
                .map((identity) => identity.upstreamId);
              for (const identity of modelIdentities) {
                if (identity.metadata.contextLength) {
                  modelContextLengths.set(
                    identity.upstreamId,
                    identity.metadata.contextLength,
                  );
                }
              }
            }
          } catch {}
          if (probeStatus === 401 || probeStatus === 403) break;
          if (!models) await new Promise((r) => setTimeout(r, 500));
        }
        if (!models) {
          child.kill();
          approvalUrl ??= extractTailscaleApprovalUrl(stderr);
          const detail = stderr
            .split(/\r?\n/)
            .filter(
              (line) =>
                line.trim() && !line.includes("Warning: Permanently added"),
            )
            .join(" ")
            .trim();
          const probeAuthFailed = probeStatus === 401 || probeStatus === 403;
          const state = approvalUrl
            ? "approval-needed"
            : probeAuthFailed
              ? "auth-failed"
              : /timed out|Connection timed out|No route to host|Network is unreachable|Could not resolve hostname/i.test(detail)
                ? "offline"
                : /Permission denied|publickey/i.test(detail)
                  ? "auth-failed"
                  : "unreachable";
          const message =
            state === "approval-needed"
              ? `Tailscale check approval needed for ${machine.host}: ${approvalUrl}`
              : state === "offline"
                ? `${machine.host} appears offline: SSH could not reach it. Check the machine is powered on and Tailscale is connected, then click Connect again.`
                : probeAuthFailed
                  ? `${machine.provider} on ${machine.host} requires an inference API key. Save that machine key in Settings credential store as ${secretName}, then click Connect again.`
                  : state === "auth-failed"
                    ? `SSH authentication failed for ${machine.host}. Check the SSH key for this machine, then click Connect again.`
                    : `SSH tunnel did not reach ${machine.provider} on ${machine.host} loopback port ${machine.remotePort}. Check the inference service is running there, or set provider/remotePort explicitly, then click Connect again.`;
          sshLastResult.set(key, {
            state,
            error: message,
            machine,
            ...(approvalUrl ? { approvalUrl } : {}),
          });
          const blocker = approvalUrl
            ? recordTailscaleApprovalBlocker(machine, approvalUrl)
            : undefined;
          if (!blocker) clearFleetBlocker(machine);
          sshLog(
            `ssh connect failed host=${machine.host} provider=${machine.provider} state=${state}`,
          );
          // Expected connect outcomes are structured 200 results, not
          // HTTP errors: a 502 only adds console noise in the browser.
          return sendJson(res, 200, {
            ok: false,
            ...machine,
            id: machine.host,
            label: machine.host,
            displayName: machine.host,
            detail: message,
            modelInfo: {},
            hosts: sshStatusHosts(),
            connected: false,
            state,
            models: [],
            modelIdentities: [],
            ...(approvalUrl ? { approvalUrl } : {}),
            ...(blocker ? { blocker } : {}),
            message,
            error: message,
          }, corsHeaders);
        }
        sshLastResult.delete(key);
        clearFleetBlocker(machine);
        const publishableIdentities = modelIdentities.filter((i) => i.publishable);
        sshTunnels.set(key, {
          child,
          localPort,
          models,
          modelIdentities: publishableIdentities,
          machine,
        });
        sshLog(
          `ssh connect succeeded host=${machine.host} provider=${machine.provider} models=${models.join(",")}`,
        );
        const registrations = publishableIdentities;
        if (!registrations.length) {
          try {
            addCustomProviderModel({
              name: machine.host,
              apiBase: sshInferenceUrl(machine, localPort),
              model: "AUTODETECT",
              provider: machine.provider as
                | "openai"
                | "ollama"
                | "llamarack"
                | "llama.cpp",
              origin: "ssh",
              originName: machine.host,
              ...(secretName && inferenceKey
                ? { secretName, secretRef: secretRefForName(secretName) }
                : {}),
            });
          } catch (error) {
            sshLog(
              `ssh connect registration failed host=${machine.host} model=AUTODETECT error=${String((error as Error)?.message ?? error)}`,
            );
          }
        }
        for (const identity of registrations) {
          const model = identity.upstreamId;
          try {
            addCustomProviderModel({
              name: identity.displayName ?? model,
              modelIdentity: identity,
              apiBase: sshInferenceUrl(machine, localPort),
              model,
              provider: machine.provider as
                | "openai"
                | "ollama"
                | "llamarack"
                | "llama.cpp",
              origin: "ssh",
              originName: machine.host,
              contextLength: modelContextLengths.get(model),
              ...(secretName && inferenceKey
                ? {
                    secretName,
                    secretRef: secretRefForName(secretName),
                  }
                : {}),
            });
          } catch {}
        }
        for (const manager of managers.values()) {
          void manager.restartWhenIdle().catch(() => undefined);
        }
        child.on("exit", () => {
          if (sshTunnels.get(key)?.child !== child) return;
          sshLog(`ssh tunnel exited host=${machine.host} provider=${machine.provider}`);
          sshTunnels.delete(key);
          clearFleetBlocker(machine);
          try {
            purgeSshProviderModels(machine.host);
          } catch {}
          for (const manager of managers.values()) {
            void manager.restartWhenIdle().catch(() => undefined);
          }
        });
        return sendJson(res, 200, {
          ok: true,
          ...machine,
          id: machine.host,
          label: machine.host,
          displayName: machine.host,
          detail: sshConnectedDetail(models, publishableIdentities),
          modelInfo: sshModelInfo(publishableIdentities),
          hosts: sshStatusHosts(),
          connected: true,
          state: "connected",
          models,
          modelIdentities: publishableIdentities,
          ...(models.length
            ? {}
            : {
                warning:
                  "Connected, but no publishable model identities were discovered on this machine.",
              }),
          inferenceUrl: sshInferenceUrl(machine, localPort),
          ...(machine.provider === "ollama"
            ? { ollamaUrl: `http://127.0.0.1:${localPort}` }
            : {}),
        }, corsHeaders);
      }
      if (url.pathname === "/api/secrets" && req.method === "GET") {
        return sendJson(res, 200, { names: secrets.names() });
      }
      if (url.pathname === "/api/secrets" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        try {
          secrets.set(String(body?.name ?? ""), String(body?.value ?? ""));
        } catch (error) {
          return sendJson(res, 400, {
            error: String((error as Error)?.message ?? error),
          });
        }
        for (const manager of managers.values()) {
          void manager.restartWhenIdle().catch(() => undefined);
        }
        return sendJson(res, 201, { ok: true, names: secrets.names() });
      }
      if (url.pathname === "/api/secrets" && req.method === "DELETE") {
        const body = JSON.parse(await readBody(req));
        secrets.delete(String(body?.name ?? ""));
        return sendJson(res, 200, { ok: true, names: secrets.names() });
      }
      if (url.pathname === "/api/tools-status" && req.method === "GET") {
        return sendJson(res, 200, toolStatus());
      }
      if (url.pathname === "/api/logs" && req.method === "GET") {
        let sessionLines: string[] = [];
        try {
          sessionLines = readFileSync(
            join(options.dataDir, "global", "logs", "session-debug.log"),
            "utf8",
          )
            .split(/\n/)
            .filter(Boolean)
            .slice(-500);
        } catch {}
        let sshJournalLines: string[] = [];
        try {
          sshJournalLines = readFileSync(sshJournalFile, "utf8")
            .split(/\n/)
            .filter(Boolean)
            .slice(-500);
        } catch {}
        return sendJson(res, 200, {
          logs: mergeLogLines([toolLogs, sshJournalLines, sessionLines]),
        });
      }
      if (url.pathname === "/api/workspaces" && req.method === "GET") {
        return sendJson(res, 200, {
          workspaces: registry.list(),
          root: registry.rootPath(),
          warning: HOST_WARNING,
        });
      }
      if (url.pathname === "/api/folders" && req.method === "GET") {
        try {
          return sendJson(
            res,
            200,
            registry.browse(url.searchParams.get("path") ?? ""),
          );
        } catch (error) {
          return sendJson(res, 400, {
            error: String((error as Error)?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/workspaces" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        try {
          const previous = new Set(registry.list().map((entry) => entry.id));
          const entry = registry.add(String(body.path ?? ""));
          startIndex(entry);
          toolLog(`github MCP ${githubAuth().state}: ${githubAuth().detail}`);
          previous.delete(entry.id);
          await retireWorkspaces(previous);
          return sendJson(res, 201, { workspace: entry, workspaces: [entry] });
        } catch (error) {
          return sendJson(res, 400, {
            error: String((error as Error)?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/workspaces" && req.method === "DELETE") {
        const previous = new Set(registry.list().map((entry) => entry.id));
        registry.clear();
        await retireWorkspaces(previous);
        return sendJson(res, 200, { ok: true, workspaces: [] });
      }
      const actionMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/(git|shell\/argv|shell\/raw|shell\/cancel|shell\/([^/]+)|terminal|terminal\/([^/]+)\/(input|output|resize|kill))$/,
      );
      if (actionMatch) {
        const entry = registry.get(decodeURIComponent(actionMatch[1]));
        if (!entry) return sendJson(res, 404, { error: "unknown workspace" });
        const action = actionMatch[2];
        if (action === "git" && req.method === "POST") {
          const body = JSON.parse(await readBody(req)) as GitRequest;
          const allowed = new Set(capabilities().git.actions);
          if (!allowed.has(body?.action)) {
            return sendJson(res, 501, {
              ok: false,
              error: capabilities().git.reason,
              capability: `git.${String(body?.action ?? "unknown")}`,
            });
          }
          return sendJson(res, 200, await handleGitRequest(entry.path, body));
        }
        if (action === "terminal" && req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}");
          const cols = Math.min(400, Math.max(20, Number(body.cols) || 80));
          const rows = Math.min(200, Math.max(5, Number(body.rows) || 24));
          const rcPath = join(options.dataDir, "terminal-rc.sh");
          writeFileSync(
            rcPath,
            [
              "akho_host_pwd() {",
              "  case \"$PWD\" in",
              "    /workspace) echo \"$AKHO_DISPLAY_PATH\" ;;",
              "    /workspace/*) echo \"$AKHO_DISPLAY_PATH${PWD#/workspace}\" ;;",
              "    /host) echo \"${AKHO_HOST_PREFIX:-/}\" ;;",
              "    /host/*) if [ \"$AKHO_HOST_PREFIX\" = \"/\" ]; then echo \"${PWD#/host}\"; else echo \"$AKHO_HOST_PREFIX${PWD#/host}\"; fi ;;",
              "    *) echo \"$PWD\" ;;",
              "  esac",
              "}",
              "pwd() { akho_host_pwd; }",
              "akho_host_label() { echo \"${AKHO_HOST_LABEL:-akho}\"; }",
              "akho_git_prompt() {",
              "  local branch status header dirty ahead behind",
              "  branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || git rev-parse --short HEAD 2>/dev/null) || return",
              "  status=$(git status --porcelain=v1 -b 2>/dev/null) || return",
              "  header=${status%%$'\\n'*}",
              "  dirty=; [ \"$status\" != \"$header\" ] && dirty=1",
              "  ahead=0; behind=0",
              "  [[ $header =~ ahead\\ ([0-9]+) ]] && ahead=${BASH_REMATCH[1]}",
              "  [[ $header =~ behind\\ ([0-9]+) ]] && behind=${BASH_REMATCH[1]}",
              "  printf ' \\e[35m(%s' \"$branch\"",
              "  [ -n \"$dirty\" ] && printf '\\e[33m*'",
              "  [ \"$ahead\" -gt 0 ] && printf '\\e[32m ↑%s' \"$ahead\"",
              "  [ \"$behind\" -gt 0 ] && printf '\\e[31m ↓%s' \"$behind\"",
              "  printf '\\e[35m)\\e[0m'",
              "}",
              "PS1='\\[\\e[32m\\]\\u@$(akho_host_label)\\[\\e[0m\\]:\\[\\e[34m\\]$(akho_host_pwd)\\[\\e[0m\\]$(akho_git_prompt)$ '",
              "",
            ].join("\n"),
          );
          const proc = pty.spawn(
            process.env.SHELL || "bash",
            ["--rcfile", rcPath, "-i"],
            {
              name: "xterm-256color",
              cols,
              rows,
              cwd: entry.path,
              env: {
                ...process.env,
                TERM: "xterm-256color",
                AKHO_DISPLAY_PATH: entry.displayPath,
                AKHO_HOST_PREFIX: options.hostPathPrefix,
              },
            },
          );
          const id = randomBytes(8).toString("hex");
          const session = { workspaceId: entry.id, proc, output: "", exited: undefined as number | undefined };
          terminals.set(id, session);
          proc.onData((data) => {
            session.output = (session.output + data).slice(-200000);
          });
          proc.onExit(({ exitCode }) => { session.exited = exitCode; });
          return sendJson(res, 201, { id, cols, rows });
        }
        if (action.startsWith("terminal/")) {
          const session = terminals.get(decodeURIComponent(actionMatch[4] ?? ""));
          if (!session || session.workspaceId !== entry.id)
            return sendJson(res, 404, { error: "unknown terminal" });
          const op = actionMatch[5];
          if (op === "output" && req.method === "GET") {
            const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
            return sendJson(res, 200, {
              data: session.output.slice(offset),
              offset: session.output.length,
              exited: session.exited ?? null,
            });
          }
          const body = JSON.parse((await readBody(req)) || "{}");
          if (op === "input" && req.method === "POST") {
            session.proc.write(String(body.data ?? ""));
            return sendJson(res, 200, { ok: true });
          }
          if (op === "resize" && req.method === "POST") {
            const cols = Math.min(400, Math.max(20, Number(body.cols) || 80));
            const rows = Math.min(200, Math.max(5, Number(body.rows) || 24));
            try { session.proc.resize(cols, rows); } catch {}
            return sendJson(res, 200, { ok: true, cols, rows });
          }
          if (op === "kill" && req.method === "POST") {
            try { session.proc.kill(); } catch {}
            terminals.delete(decodeURIComponent(actionMatch[4] ?? ""));
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 405, { error: "method not allowed" });
        }
        if (action === "shell/raw" && req.method === "POST") {
          return sendJson(res, 501, {
            ok: false,
            error: capabilities().shell.reason,
            capability: "shell.raw",
          });
        }
        if (action === "shell/argv" && req.method === "POST") {
          const body = JSON.parse(await readBody(req));
          try {
            const handle = shellManager.startArgv(entry.path, body);
            const record: {
              workspaceId: string;
              outcome?: unknown;
              error?: string;
            } = { workspaceId: entry.id };
            shellRuns.set(handle.runId, record);
            void handle.done.then(
              (outcome) => {
                record.outcome = outcome;
              },
              (error) => {
                record.error = String(error?.message ?? error);
              },
            );
            return sendJson(res, 202, { runId: handle.runId, kind: "argv" });
          } catch (error) {
            const status =
              error instanceof ShellServiceError &&
              error.code === "RAW_SHELL_NOT_GRANTED"
                ? 403
                : 400;
            return sendJson(res, status, {
              ok: false,
              error: String((error as Error)?.message ?? error),
            });
          }
        }
        if (action === "shell/cancel" && req.method === "POST") {
          const body = JSON.parse(await readBody(req));
          return sendJson(res, 200, {
            cancelled: shellManager.cancel(String(body?.runId ?? "")),
          });
        }
        if (action.startsWith("shell/") && req.method === "GET") {
          const record = shellRuns.get(
            decodeURIComponent(actionMatch[3] ?? ""),
          );
          if (!record || record.workspaceId !== entry.id) {
            return sendJson(res, 404, { error: "unknown shell run" });
          }
          if (record.error)
            return sendJson(res, 200, {
              done: true,
              ok: false,
              error: record.error,
            });
          if (record.outcome)
            return sendJson(res, 200, {
              done: true,
              ok: true,
              outcome: record.outcome,
            });
          return sendJson(res, 200, { done: false });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }

      const plansMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/plans(?:\/([^/]+))?$/,
      );
      if (plansMatch) {
        const entry = registry.get(decodeURIComponent(plansMatch[1]));
        if (!entry) return sendJson(res, 404, { error: "unknown workspace" });
        const policy = createWorkspaceFsPolicy({
          actor: "human",
          workspaceRoot: entry.path,
        });
        const plansDir = join(entry.path, ".continue", "plans");
        const planInfo = async (id: string) => {
          const dir = join(plansDir, id);
          const file = join(dir, "PLAN.md");
          const dirStat = lstatSync(dir);
          const fileStat = lstatSync(file);
          if (
            dirStat.isSymbolicLink() ||
            !dirStat.isDirectory() ||
            fileStat.isSymbolicLink() ||
            !fileStat.isFile()
          ) {
            throw new Error("managed plan path is not a regular plan file");
          }
          const content = (
            await readAuthorizedText(policy, `.continue/plans/${id}/PLAN.md`)
          ).slice(0, 65536);
          let status = "unknown";
          const meta = content.match(/<!--\s*continue-plan:\s*(\{[^}]*\})\s*-->/);
          if (meta) {
            try {
              const parsed = JSON.parse(meta[1]) as { status?: unknown };
              if (typeof parsed.status === "string") status = parsed.status;
            } catch {}
          }
          return {
            id,
            path: `.continue/plans/${id}/PLAN.md`,
            title: content.match(/^#\s+(.+)$/m)?.[1]?.slice(0, 200) ?? id,
            status,
            terminal: status === "completed",
            updatedAt: fileStat.mtimeMs,
            size: fileStat.size,
          };
        };
        if (!plansMatch[2] && req.method === "GET") {
          let ids: string[] = [];
          try {
            const dirStat = lstatSync(plansDir);
            if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
              ids = readdirSync(plansDir)
                .filter((id) =>
                  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id),
                )
                .slice(0, 200);
            }
          } catch {}
          const plans = [];
          for (const id of ids) {
            try {
              plans.push(await planInfo(id));
            } catch {}
          }
          plans.sort(
            (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
          );
          return sendJson(res, 200, { plans });
        }
        if (plansMatch[2] && req.method === "DELETE") {
          const id = decodeURIComponent(plansMatch[2]);
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id === "..") {
            return sendJson(res, 400, { error: "invalid managed plan id" });
          }
          let info;
          try {
            info = await planInfo(id);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            return sendJson(res, code === "ENOENT" ? 404 : 400, {
              error: String((error as Error)?.message ?? error),
            });
          }
          if (
            (info.status === "in_progress" || info.status === "unknown") &&
            url.searchParams.get("confirm") !== "1"
          ) {
            return sendJson(res, 409, {
              error: `managed plan is ${info.status}; confirm deletion explicitly`,
              plan: info,
            });
          }
          await deleteAuthorized(policy, info.path);
          let dirRemoved = false;
          try {
            rmdirSync(join(plansDir, id));
            dirRemoved = true;
          } catch {}
          return sendJson(res, 200, {
            id,
            path: info.path,
            deleted: true,
            dirRemoved,
          });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }
      const fileMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/(file|files|binary)$/,
      );
      if (fileMatch) {
        const entry = registry.get(decodeURIComponent(fileMatch[1]));
        if (!entry) return sendJson(res, 404, { error: "unknown workspace" });
        const policy = createWorkspaceFsPolicy({
          actor: "human",
          workspaceRoot: entry.path,
        });
        const relPath = url.searchParams.get("path") ?? ".";
        if (fileMatch[2] === "files" && req.method === "GET") {
          const entries = await listAuthorized(policy, relPath);
          return sendJson(res, 200, {
            entries: entries
              .filter((e) => !policy.isHiddenEntryName(e.name))
              .map((e) => ({ name: e.name, isDir: e.isDirectory() })),
          });
        }
        if (fileMatch[2] === "file" && req.method === "GET") {
          const content = await readAuthorizedText(policy, relPath);
          return sendJson(res, 200, { path: relPath, content });
        }
        if (fileMatch[2] === "binary" && req.method === "GET") {
          const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
          const type = BINARY_TYPES[ext];
          if (!type) {
            return sendJson(res, 415, {
              error: "binary endpoint serves image and PDF files only",
            });
          }
          const bytes = await readAuthorizedBytes(
            policy,
            relPath,
            16 * 1024 * 1024,
          );
          if (!type.magic(bytes)) {
            return sendJson(res, 415, {
              error: "file content does not match its extension",
            });
          }
          return sendJson(res, 200, {
            path: relPath,
            contentType: type.contentType,
            size: bytes.length,
            base64: Buffer.from(bytes).toString("base64"),
          });
        }
        if (fileMatch[2] === "file" && req.method === "PATCH") {
          const body = JSON.parse(await readBody(req));
          const newPath = String(body.newPath ?? "");
          if (!newPath)
            return sendJson(res, 400, { error: "newPath is required" });
          await renameAuthorized(policy, relPath, newPath);
          return sendJson(res, 200, { path: relPath, newPath, renamed: true });
        }
        if (
          fileMatch[2] !== "file" &&
          ["PUT", "PATCH", "DELETE"].includes(req.method ?? "")
        ) {
          return sendJson(res, 405, { error: "method not allowed" });
        }
        if (fileMatch[2] === "file" && req.method === "DELETE") {
          if (isManagedPlanRelativePath(relPath)) {
            if (!isManagedPlanFileRelativePath(relPath)) {
              return sendJson(res, 400, {
                error:
                  "managed plan deletion is limited to .continue/plans/<id>/PLAN.md",
              });
            }
            const planDir = join(
              entry.path,
              ".continue",
              "plans",
              relPath.split("/")[2],
            );
            const dirStat = lstatSync(planDir);
            const fileStat = lstatSync(join(planDir, "PLAN.md"));
            if (
              dirStat.isSymbolicLink() ||
              !dirStat.isDirectory() ||
              fileStat.isSymbolicLink() ||
              !fileStat.isFile()
            ) {
              return sendJson(res, 400, {
                error: "managed plan path is not a regular plan file",
              });
            }
            await deleteAuthorized(policy, relPath);
            let dirRemoved = false;
            try {
              rmdirSync(planDir);
              dirRemoved = true;
            } catch {}
            return sendJson(res, 200, {
              path: relPath,
              deleted: true,
              dirRemoved,
            });
          }
          await deleteAuthorized(policy, relPath);
          return sendJson(res, 200, { path: relPath, deleted: true });
        }
        if (req.method === "PUT") {
          const body = JSON.parse(await readBody(req));
          await writeAuthorizedText(
            policy,
            relPath,
            String(body.content ?? ""),
          );
          if (isManagedPlanFileRelativePath(relPath)) {
            try {
              lstatSync(join(entry.path, ".continue", "plans", ".gitignore"));
            } catch {
              await writeAuthorizedText(
                policy,
                ".continue/plans/.gitignore",
                "*\n",
              ).catch(() => undefined);
            }
          }
          return sendJson(res, 200, { path: relPath, written: true });
        }
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (error: any) {
      const message = String(error?.message ?? error);
      if (sshAttempt) {
        sshLog(
          `${sshLabel} rejected state=error error=${message.replace(/\s+/g, " ").slice(0, 200)}`,
        );
      }
      if (res.headersSent) return;
      return sendJson(res, 400, { error: message });
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("akho.v1") ? "akho.v1" : false,
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, options.allowedOrigins)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws" || !authorizedWs(req, options.token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const workspaceId =
      url.searchParams.get("workspace") ?? registry.list()[0]?.id;
    const entry = workspaceId ? registry.get(workspaceId) : undefined;
    if (!entry) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      let set = clients.get(entry.id);
      if (!set) clients.set(entry.id, (set = new Set()));
      set.add(client);
      const manager = managerFor(entry);
      void manager.start().catch((error) => {
        client.send(
          JSON.stringify({
            messageType: "akho/engineState",
            messageId: "state-error",
            data: { state: "crashed", error: String(error?.message ?? error) },
            schemaVersion: IPC_SCHEMA_VERSION,
          }),
        );
      });
      client.send(
        JSON.stringify({
          messageType: "akho/hello",
          messageId: "hello",
          data: { workspace: entry, schemaVersion: IPC_SCHEMA_VERSION },
          schemaVersion: IPC_SCHEMA_VERSION,
        }),
      );
      client.on("message", (raw) => {
        const checked = validateEnvelope(String(raw), {
          workspaceId: entry.id,
        });
        if (!checked.ok) {
          client.send(
            JSON.stringify({
              messageType: "akho/error",
              messageId: "invalid",
              data: { error: `invalid envelope: ${checked.reason}` },
              schemaVersion: IPC_SCHEMA_VERSION,
            }),
          );
          return;
        }
        const msg = checked.message as EngineMessage;
        if (msg.messageId) requestClients.set(msg.messageId, client);
        const tracked = manager.trackRequest(msg);
        tracked?.catch((error) => {
          if (client.readyState === client.OPEN) {
            client.send(
              JSON.stringify({
                messageType: msg.messageType,
                messageId: msg.messageId,
                data: {
                  done: true,
                  status: "error",
                  error: String(error?.message ?? error),
                },
                schemaVersion: IPC_SCHEMA_VERSION,
                workspaceId: entry.id,
              }),
            );
          }
        });
        try {
          manager.send(msg);
        } catch (error) {
          // Engine stopping or crashed during a restart: the tracked
          // request already rejected with an error frame above. A
          // configUpdate here must never crash the backend process.
          if (!tracked && client.readyState === client.OPEN) {
            client.send(
              JSON.stringify({
                messageType: msg.messageType,
                messageId: msg.messageId,
                data: {
                  done: true,
                  status: "error",
                  error: String((error as Error)?.message ?? error),
                },
                schemaVersion: IPC_SCHEMA_VERSION,
                workspaceId: entry.id,
              }),
            );
          }
        }
      });
      client.on("close", () => {
        set.delete(client);
        for (const [messageId, owner] of requestClients) {
          if (owner === client) requestClients.delete(messageId);
        }
      });
    });
  });

  return {
    server,
    registry,
    async listen(): Promise<number> {
      await new Promise<void>((resolveListen) =>
        server.listen(options.port, options.host, resolveListen),
      );
      const address = server.address();
      return typeof address === "object" && address
        ? address.port
        : options.port;
    },
    async close() {
      for (const manager of managers.values())
        await manager.stop().catch(() => undefined);
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    },
  };
}

export function installPluginSkills(env: NodeJS.ProcessEnv = process.env) {
  const pluginsDir = env.AKHO_PLUGINS_DIR;
  if (!pluginsDir) return 0;
  const source = join(pluginsDir, "skills");
  if (!existsSync(source)) return 0;
  const globalDir =
    env.CONTINUE_GLOBAL_DIR ??
    join(env.AKHO_DATA_DIR ?? ".akho-data", "global");
  const target = join(globalDir, "skills");
  mkdirSync(target, { recursive: true });
  installBundledSkills(source, target);
  return 1;
}

async function main() {
  installPluginSkills();
  const options = loadOptions();
  const backend = createBackendServer(options);
  const port = await backend.listen();
  console.error(`akho-backend listening on ${options.host}:${port}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void backend.close().then(() => process.exit(0)));
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main();
}
