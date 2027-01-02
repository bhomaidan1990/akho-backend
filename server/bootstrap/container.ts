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
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  appendFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer, type WebSocket } from "ws";

import type { ServerOptions } from "./configuration";
import {
  createWebSocketGateway,
  wsProtocols,
} from "../transport/websocket/gateway";

export { wsProtocols };
import * as pty from "node-pty";

import {
  validateEnvelope,
  IPC_SCHEMA_VERSION,
} from "../../shared/contracts/envelope";
import { workspaceIdForPath } from "../../shared/contracts/workspaceId";
import { EngineManager } from "../../runtime/engine/EngineManager";
import type { EngineMessage } from "../../shared/contracts/envelope";
import { installBundledSkills } from "../../host/main/bundledSkills";
import { handleGitRequest, type GitRequest } from "../../host/main/gitService";
import {
  ShellRunManager,
  ShellServiceError,
} from "../../host/main/shellService";
import {
  addCustomProviderModel,
  purgeSshProviderModels,
  secretRefForName,
} from "../../config/customProvider";
import {
  clearFleetBlocker,
  readFleetBlockers,
  recordTailscaleApprovalBlocker,
} from "../../subagents/fleetBlockers";
import { validateTailscaleApprovalUrl } from "../../internal/subagents/workerResult";
import { createWorkspaceFsPolicy } from "../../host/security/workspaceFsPolicy";
import {
  deleteAuthorized,
  listAuthorized,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  writeAuthorizedText,
} from "../../host/security/safeFs";

import {
  HOST_WARNING,
  WorkspaceRegistry,
  type WorkspaceEntry,
} from "../../modules/workspaces/registry";
import {
  extractTailscaleApprovalUrl,
  parseSshHosts,
  sshInferenceSecretName,
  sshInferenceUrl,
  sshMachineKey,
  validateSshMachine,
  type SshMachine,
} from "./providerServices";
import { SecretStoreFile } from "../../infrastructure/secrets/SecretStore";
import { createHttpHandler } from "./httpServices";
import { BrowserBroker } from "../../host/main/browser/browserBroker";
import { normalizePairingCode } from "../transport/http/middleware";
export * from "../../modules/workspaces/registry";
export * from "./providerServices";
export * from "../../infrastructure/secrets/SecretStore";
export * from "./capabilityServices";

export function createBackendServer(options: ServerOptions) {
  process.env.CONTINUE_GLOBAL_DIR = join(options.dataDir, "global");
  process.env.CONTINUE_APP_CONFIG_PATH = join(
    options.dataDir,
    "global",
    "app-config.yaml",
  );
  try {
    purgeSshProviderModels();
  } catch {}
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
  const toolLog = (line: string) => {
    const source = line.startsWith("code-review-graph")
      ? "CodeReview"
      : line.startsWith("github MCP")
        ? "GitHubMCP"
        : "Backend";
    const severity = /error|failed|missing/i.test(line) ? "ERROR" : "INFO";
    const stamped = `${new Date().toISOString()} ${severity} [${source}] ${line}`;
    if (line.startsWith("ssh ")) {
      try { appendFileSync(join(options.dataDir, "ssh-journal.log"), stamped + "\n", { mode: 0o600 }); } catch { toolLogs.push(stamped); }
    } else {
      toolLogs.push(stamped);
    }
    if (toolLogs.length > 500) toolLogs.splice(0, toolLogs.length - 500);
    console.error(`akho-backend: ${line}`);
  };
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
      createHash("sha256")
        .update(resolve(workspacePath))
        .digest("hex")
        .slice(0, 16),
    );
  const githubRepoFor = (workspacePath: string) => {
    try {
      const config = readFileSync(
        join(workspacePath, ".git", "config"),
        "utf8",
      );
      const url = config.match(/url\s*=\s*(\S+)/)?.[1] ?? "";
      const match = url.match(
        /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
      );
      return match ? { owner: match[1], repo: match[2] } : undefined;
    } catch {
      return undefined;
    }
  };
  const githubAuth = () => {
    if (secrets.names().includes("GITHUB_MCP_TOKEN"))
      return {
        state: "ready",
        detail:
          "GitHub MCP auth from credential store secret GITHUB_MCP_TOKEN.",
      };
    if (
      process.env.GITHUB_MCP_TOKEN ||
      process.env.GITHUB_PERSONAL_ACCESS_TOKEN
    )
      return {
        state: "ready",
        detail: "GitHub MCP auth from env secret reference.",
      };
    const dirs = [
      process.env.AKHO_GH_CONFIG_DIR,
      process.env.GH_CONFIG_DIR,
      process.env.HOME ? join(process.env.HOME, ".config", "gh") : undefined,
    ].filter(Boolean) as string[];
    for (const dir of dirs) {
      try {
        const text = readFileSync(join(dir, "hosts.yml"), "utf8");
        if (/^github\.com:/m.test(text) && /^\s+oauth_token:\s*\S+/m.test(text))
          return {
            state: "ready",
            detail: "GitHub MCP auth from existing gh auth, mounted read-only.",
          };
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
    if (indexRunningFor === entry.path && indexState?.state === "indexing")
      return;
    if (
      indexState?.workspace === entry.displayPath &&
      indexState.state === "ready" &&
      existsSync(join(cacheDir, "graph.db"))
    ) {
      toolLog(
        `code-review-graph ready (cached) workspace=${entry.displayPath} cache=${cacheDir}`,
      );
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
        detail:
          "code-review-graph has not indexed a workspace yet. Open a folder to auto-index it.",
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
    { state: string; error: string; approvalUrl?: string }
  >();
  const sshTunnels = new Map<
    string,
    {
      child: ChildProcess;
      localPort: number;
      models: string[];
      modelIdentities?: unknown[];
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
      byKey.set(machine.host, { ...machine, source: "ssh-config" });
    }
    for (const machine of savedSshMachines()) {
      byKey.set(machine.host, { ...machine, source: "saved" });
    }
    return [...byKey.values()];
  };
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
    if (
      !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(scope) &&
      !/^https?:\/\//i.test(scope)
    ) {
      throw new Error("Ollama scope must be a device name or endpoint URL.");
    }
    const parallelSlots = Number(input?.parallelSlots ?? 1);
    const maxLoadedModels = Number(input?.maxLoadedModels ?? 1);
    const contextWarningTokens = Number(input?.contextWarningTokens ?? 32768);
    if (
      !Number.isInteger(parallelSlots) ||
      parallelSlots < 1 ||
      parallelSlots > 16
    ) {
      throw new Error("Parallel slots must be a whole number from 1 to 16.");
    }
    if (
      !Number.isInteger(maxLoadedModels) ||
      maxLoadedModels < 1 ||
      maxLoadedModels > 8
    ) {
      throw new Error("Max loaded models must be a whole number from 1 to 8.");
    }
    if (
      !Number.isInteger(contextWarningTokens) ||
      contextWarningTokens < 0 ||
      contextWarningTokens > 1048576
    ) {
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
        fetch(new URL("api/tags", `${endpoint}/`), {
          signal: AbortSignal.timeout(5000),
        }),
        fetch(new URL("api/ps", `${endpoint}/`), {
          signal: AbortSignal.timeout(5000),
        }).catch(() => null),
      ]);
      if (!tags.ok)
        return {
          ok: false,
          configured: true,
          legacy: true,
          endpoint,
          models: [],
          loaded: [],
          status: tags.status,
        };
      const tagPayload = (await tags.json()) as {
        models?: { name?: string }[];
      };
      const psPayload = ps?.ok
        ? ((await ps.json()) as { models?: any[] })
        : { models: [] };
      return {
        ok: true,
        configured: true,
        legacy: true,
        endpoint,
        models: (tagPayload.models ?? [])
          .map((model) => model.name)
          .filter(Boolean),
        loaded: (psPayload.models ?? []).map((model) => ({
          name: model.name,
          contextLength: model.context_length,
          sizeVram: model.size_vram,
        })),
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        legacy: true,
        endpoint,
        models: [],
        loaded: [],
        error: String((error as Error)?.message ?? error),
      };
    }
  };
  const ollamaParallelWarning = (settings: any) =>
    settings.contextWarningTokens > 0 &&
    settings.parallelSlots * settings.contextWarningTokens >
      settings.contextWarningTokens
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
          OLLAMA_HOST: "",
          AKHO_LEGACY_OLLAMA: options.ollamaUrl ? "1" : "",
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

  const httpHandler = createHttpHandler({
    options,
    registry,
    secrets,
    pairing,
    clients,
    managers,
    shellManager,
    shellRuns,
    terminals,
    sshLastResult,
    sshTunnels,
    toolLogs,
    toolLog,
    toolStatus,
    githubAuth,
    startIndex,
    knownSshMachines,
    saveSshMachine,
    ollamaParallelFile,
    ollamaParallelSettings,
    validateOllamaParallel,
    ollamaParallelFor,
    ollamaParallelHealth,
    ollamaParallelWarning,
    retireWorkspaces,
  });
  const server = createServer((req, res) => {
    void httpHandler(req, res);
  });

  const installationPath = join(options.dataDir, "browser-installation-id");
  let installationId = existsSync(installationPath)
    ? readFileSync(installationPath, "utf8").trim()
    : "";
  if (!/^[0-9a-f-]{36}$/i.test(installationId)) {
    installationId = randomUUID();
    writeFileSync(installationPath, installationId + "\n", { mode: 0o600 });
  }
  const browserBroker = new BrowserBroker({
    installationId,
    desktopVersion: "akho-backend",
    secretStore: {
      canPersist: true,
      get: (name: string) => secrets.env()[name],
      set: async (name: string, value: string) => secrets.set(name, value),
      names: () => secrets.names(),
      delete: (name: string) => secrets.delete(name),
    } as never,
    appendAudit: async () => undefined,
    showPairingCode: async ({ sas, signal }) => {
      toolLog(`browser pairing code ${sas}`);
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    confirmPairing: async () => true,
    confirmAction: async () => false,
  });
  void browserBroker.prepareTransport().catch((error) => {
    toolLog(`browser broker unavailable: ${String(error?.message ?? error)}`);
  });
  const wss = createWebSocketGateway({
    server,
    options,
    browserExtension: browserBroker,
    registry,
    clients,
    requestClients,
    managerFor,
    validateEnvelope,
    schemaVersion: IPC_SCHEMA_VERSION,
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
      await browserBroker.stop().catch(() => undefined);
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
