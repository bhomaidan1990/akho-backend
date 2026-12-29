import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer, type WebSocket } from "ws";

import { validateEnvelope, IPC_SCHEMA_VERSION } from "../host/ipc/envelope";
import { workspaceIdForPath } from "../host/ipc/workspaceId";
import { EngineManager, type EngineMessage } from "../host/main/engineManager";
import { handleGitRequest, type GitRequest } from "../host/main/gitService";
import { ShellRunManager, ShellServiceError } from "../host/main/shellService";
import { createWorkspaceFsPolicy } from "../host/security/workspaceFsPolicy";
import { installBundledSkills } from "../host/main/bundledSkills";
import { SshMachineManager } from "../host/main/sshMachine";
import {
  discoverHooks,
  fireHooks,
  HOOK_EVENTS,
  type HookEvent,
  type HookResult,
} from "../host/main/hooks";
import { colorsEnabled } from "../internal/util/colorEnv";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  deleteAuthorized,
  listAuthorized,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  writeAuthorizedText,
} from "../host/security/safeFs";

const logLines: string[] = [];
export function captureLogLine(chunk: string) {
  for (const line of chunk.split("\n")) {
    if (!line) continue;
    logLines.push(line);
    if (logLines.length > 500) logLines.shift();
  }
}
export function recentLogLines() {
  return [...logLines];
}

export function colorLog(level: "info" | "warn" | "error", message: string) {
  if (!colorsEnabled(process.env, Boolean(process.stderr?.isTTY))) {
    return `akho-backend ${level.toUpperCase()}: ${message}`;
  }
  const code = level === "error" ? "31;1" : level === "warn" ? "33" : "36";
  return `\x1b[${code}makho-backend ${level.toUpperCase()}\x1b[0m: ${message}`;
}

function upsertSshModel(dataDir: string, endpoint: string | undefined, name: string, unavailable = false) {
  const file = join(dataDir, "global", "app-config.yaml");
  mkdirSync(dirname(file), { recursive: true });
  let config: any = {};
  if (existsSync(file)) {
    try {
      config = parseYaml(readFileSync(file, "utf8")) ?? {};
    } catch {
      config = {};
    }
  }
  config.name ??= "App Settings";
  config.version ??= "1.0.0";
  config.schema ??= "v1";
  const models = Array.isArray(config.models) ? config.models : [];
  const index = models.findIndex((m: any) => m?.name === name);
  const entry: any = {
    ...(index >= 0 ? models[index] : {}),
    name,
    provider: "ollama",
    model: "AUTODETECT",
    roles: ["chat", "edit", "apply"],
  };
  if (endpoint) entry.apiBase = endpoint;
  if (unavailable) entry.unavailable = true;
  else delete entry.unavailable;
  if (index >= 0) models[index] = entry;
  else models.push(entry);
  config.models = models;
  writeFileSync(file, stringifyYaml(config));
}

export interface WorkspaceEntry {
  id: string;
  path: string;
  name: string;
}

export interface ServerOptions {
  host: string;
  port: number;
  token: string;
  dataDir: string;
  workspaceRoot: string;
  workspaces: string[];
  enginePath: string;
  pairingCode?: string;
  pairingCodeExpiresAt?: number;
  pairingCodePath?: string;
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
  const hereForSkills = dirname(fileURLToPath(import.meta.url));
  for (const source of [join(hereForSkills, "skills"), join(hereForSkills, "..", "skills")]) {
    if (existsSync(source)) {
      try {
        installBundledSkills(source, join(dataDir, "global", "skills"));
      } catch (error) {
        console.error(`akho-backend: bundled skills install failed: ${String(error)}`);
      }
      break;
    }
  }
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
    env.AKHO_WORKSPACE_ROOT ?? dirname(resolve(workspaces[0])),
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
    workspaces,
    enginePath,
    pairingCode,
    pairingCodeExpiresAt,
    pairingCodePath,
  };
}

export class WorkspaceRegistry {
  private entries = new Map<string, WorkspaceEntry>();
  private file: string;

  constructor(
    private root: string,
    dataDir: string,
    initial: string[],
  ) {
    this.file = join(dataDir, "workspaces.json");
    if (existsSync(this.file)) {
      try {
        for (const entry of JSON.parse(readFileSync(this.file, "utf8"))) {
          if (entry?.path) this.add(entry.path, false);
        }
      } catch {
        console.error("akho-backend: ignoring unreadable workspaces.json");
      }
    }
    for (const path of initial) this.add(path, false);
    this.persist();
  }

  add(path: string, persist = true): WorkspaceEntry {
    const canonical = realpathSync(resolve(path));
    if (!statSync(canonical).isDirectory()) {
      throw new Error("workspace path is not a directory");
    }
    if (!isUnder(realpathSync(this.root), canonical)) {
      throw new Error("workspace path is outside AKHO_WORKSPACE_ROOT");
    }
    const entry: WorkspaceEntry = {
      id: workspaceIdForPath(canonical),
      path: canonical,
      name: canonical.split(sep).filter(Boolean).pop() ?? canonical,
    };
    this.entries.set(entry.id, entry);
    if (persist) this.persist();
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
  if (authorized(req, token)) return true;
  for (const protocol of wsProtocols(req)) {
    if (!protocol.startsWith("akho.bearer.")) continue;
    try {
      const presented = Buffer.from(
        protocol.slice("akho.bearer.".length),
        "base64url",
      ).toString("utf8");
      if (secretEqual(presented, token)) return true;
    } catch {}
  }
  return false;
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ")
    ? header.slice(7)
    : String(req.headers["x-akho-token"] ?? "");
  return secretEqual(presented, token);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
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

export function capabilities() {
  return {
    schemaVersion: IPC_SCHEMA_VERSION,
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
      rawShell: false,
      cancel: true,
      reason:
        "Raw shell and destructive argv need per-run native confirmation; the HTTP API has no such channel.",
    },
    ssh: {
      status: true,
      connect: true,
      disconnect: true,
      reason:
        "SSH is down by default and connects only on explicit activation. Mount SSH credentials read-only and set AKHO_SSH_IDENTITY_FILE and AKHO_SSH_KNOWN_HOSTS_FILE, or use Tailscale SSH from the host network identity.",
    },
    hooks: {
      events: [...HOOK_EVENTS],
      trustRequired: true,
    },
  };
}

export function createBackendServer(options: ServerOptions) {
  const registry = new WorkspaceRegistry(
    options.workspaceRoot,
    options.dataDir,
    options.workspaces,
  );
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
  const managers = new Map<string, EngineManager>();
  const clients = new Map<string, Set<WebSocket>>();
  const sshMachine = new SshMachineManager({
    onConnected: (endpoint, name) => {
      upsertSshModel(options.dataDir, endpoint, name);
      console.error(
        colorLog("info", `SSH machine ${name} connected, Ollama at ${endpoint}`),
      );
    },
    onDisconnected: (name) => {
      if (name) upsertSshModel(options.dataDir, undefined, name, true);
      console.error(
        colorLog("warn", `SSH machine ${name ?? ""} disconnected, models unpublished`),
      );
    },
  });
  const trustedHooksFile = join(options.dataDir, "global", "trustedHooks.json");
  const loadTrustedHooks = (): Set<string> => {
    try {
      return new Set(JSON.parse(readFileSync(trustedHooksFile, "utf8")));
    } catch {
      return new Set();
    }
  };
  let lastHookResults: HookResult[] = [];
  const hookDirs = () => [
    { dir: join(options.dataDir, "global"), source: "user" },
    ...registry.list().map((entry) => ({
      dir: join(entry.path, ".continue"),
      source: `workspace:${entry.id}`,
    })),
  ];
  const runHooks = async (event: HookEvent, payload: unknown, cwd: string) => {
    const results = await fireHooks(
      discoverHooks(hookDirs(), loadTrustedHooks()),
      hookDirs(),
      event,
      payload,
      cwd,
    );
    if (results.length) {
      lastHookResults = results;
      for (const result of results) {
        console.error(
          colorLog(
            result.ok ? "info" : "warn",
            result.ok
              ? `hook ${event} ${result.id} ok`
              : `hook ${event} failed: ${result.error}`,
          ),
        );
      }
    }
    return results;
  };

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
          AKHO_TOKEN: undefined,
          CONTINUE_GLOBAL_DIR: join(options.dataDir, "global"),
          CONTINUE_USER_DATA_DIR: join(options.dataDir, "global"),
          CONTINUE_WORKSPACE_ID: entry.id,
          CONTINUE_ENGINE_GENERATION: String(generation),
        },
      }),
      onMessage: (msg) => {
        const text = JSON.stringify(msg);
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

  const server = createServer(async (req, res) => {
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
      if (!authorized(req, options.token)) {
        return sendJson(res, 401, { error: "unauthorized" });
      }
      if (url.pathname === "/api/capabilities" && req.method === "GET") {
        return sendJson(res, 200, capabilities());
      }
      if (url.pathname === "/api/logs" && req.method === "GET") {
        return sendJson(res, 200, { lines: recentLogLines() });
      }
      if (url.pathname === "/api/ssh/status" && req.method === "GET") {
        return sendJson(res, 200, sshMachine.status());
      }
      if (url.pathname === "/api/ssh/connect" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        try {
          const status = await sshMachine.connect(body);
          return sendJson(
            res,
            status.state === "connected" ? 200 : 202,
            status,
          );
        } catch (error: any) {
          return sendJson(res, 400, {
            ok: false,
            error: String(error?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/ssh/disconnect" && req.method === "POST") {
        return sendJson(res, 200, await sshMachine.disconnect());
      }
      if (url.pathname === "/api/hooks" && req.method === "GET") {
        return sendJson(res, 200, {
          events: [...HOOK_EVENTS],
          hooks: discoverHooks(hookDirs(), loadTrustedHooks()),
          lastResults: lastHookResults,
        });
      }
      if (url.pathname === "/api/hooks/trust" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const id = String(body?.id ?? "");
        const known = discoverHooks(hookDirs(), loadTrustedHooks());
        if (!known.some((hook) => hook.id === id && hook.valid)) {
          return sendJson(res, 404, { error: "unknown or invalid hook id" });
        }
        const trusted = loadTrustedHooks();
        trusted.add(id);
        mkdirSync(dirname(trustedHooksFile), { recursive: true });
        writeFileSync(trustedHooksFile, JSON.stringify([...trusted]) + "\n", {
          mode: 0o600,
        });
        return sendJson(res, 200, {
          hooks: discoverHooks(hookDirs(), loadTrustedHooks()),
        });
      }
      if (url.pathname === "/api/hooks/fire" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const event = String(body?.event ?? "") as HookEvent;
        if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
          return sendJson(res, 400, {
            error: `unknown hook event, known events: ${HOOK_EVENTS.join(", ")}`,
          });
        }
        const workspace = registry.list()[0];
        const results = await runHooks(
          event,
          body?.payload ?? {},
          workspace?.path ?? options.workspaceRoot,
        );
        return sendJson(res, 200, { event, results });
      }
      if (url.pathname === "/api/workspaces" && req.method === "GET") {
        return sendJson(res, 200, { workspaces: registry.list() });
      }
      if (url.pathname === "/api/workspaces" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        const entry = registry.add(String(body.path ?? ""));
        return sendJson(res, 201, { workspace: entry });
      }
      const actionMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/(git|shell\/argv|shell\/raw|shell\/cancel|shell\/([^/]+))$/,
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
      const fileMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/(file|files|binary)$/,
      );
      if (fileMatch) {
        const entry = registry.get(decodeURIComponent(fileMatch[1]));
        if (!entry) return sendJson(res, 404, { error: "unknown workspace" });
        const policy = createWorkspaceFsPolicy({ workspaceRoot: entry.path });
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
        if (fileMatch[2] === "file" && req.method === "DELETE") {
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
          return sendJson(res, 200, { path: relPath, written: true });
        }
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (error: any) {
      return sendJson(res, 400, { error: String(error?.message ?? error) });
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("akho.v1") ? "akho.v1" : false,
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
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
      void runHooks("SessionStart", { workspaceId: entry.id }, entry.path);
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
        if (msg.messageType === "llm/streamChat") {
          void runHooks(
            "UserPromptSubmit",
            { workspaceId: entry.id },
            entry.path,
          );
        }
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
        manager.send(msg);
      });
      client.on("close", () => {
        set.delete(client);
        void runHooks("Stop", { workspaceId: entry.id }, entry.path);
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
      await sshMachine.disconnect(false).catch(() => undefined);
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

async function main() {
  const writeStderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...rest: any[]) => {
    captureLogLine(String(chunk));
    return (writeStderr as any)(chunk, ...rest);
  }) as typeof process.stderr.write;
  const options = loadOptions();
  const backend = createBackendServer(options);
  const port = await backend.listen();
  console.error(colorLog("info", `listening on ${options.host}:${port}`));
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
