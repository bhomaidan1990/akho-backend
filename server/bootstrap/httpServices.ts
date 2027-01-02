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
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer, type WebSocket } from "ws";

import type { ServerOptions } from "./configuration";
import * as pty from "node-pty";

import {
  validateEnvelope,
  IPC_SCHEMA_VERSION,
} from "../../shared/contracts/envelope";
import { workspaceIdForPath } from "../../shared/contracts/workspaceId";
import { EngineManager } from "../../runtime/engine/EngineManager";
import type { EngineMessage } from "../../shared/contracts/envelope";
import { installBundledSkills } from "../../host/main/bundledSkills";
import { mergeLogLines } from "../../util/sessionLog";
import { deriveModelIdentities } from "../../internal/llm/modelSelection";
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
  writeManagedPlanAuthorized,
  deleteManagedPlanAuthorized,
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
import { BINARY_TYPES, capabilities } from "./capabilityServices";

import {
  authorized,
  isAllowedHost,
  isAllowedOrigin,
  isMutationMethod,
  normalizePairingCode,
  readBody,
  secretEqual,
  sendJson,
} from "../transport/http/middleware";
import { matchRoute } from "../transport/http/router";
import { authorizedWs } from "../transport/websocket/gateway";

export interface HttpContext {
  options: ServerOptions;
  registry: WorkspaceRegistry;
  secrets: SecretStoreFile;
  pairing: { code: string; expiresAt: number; attempts: number; used: boolean };
  clients: Map<string, Set<WebSocket>>;
  managers: Map<string, EngineManager>;
  shellManager: ShellRunManager;
  shellRuns: Map<
    string,
    { workspaceId: string; outcome?: unknown; error?: string }
  >;
  terminals: Map<
    string,
    { workspaceId: string; proc: pty.IPty; output: string; exited?: number }
  >;
  sshLastResult: Map<
    string,
    { state: string; error: string; approvalUrl?: string }
  >;
  sshTunnels: Map<
    string,
    {
      child: ChildProcess;
      localPort: number;
      models: string[];
      modelIdentities?: unknown[];
      machine: SshMachine;
    }
  >;
  toolLogs: string[];
  toolLog: (line: string) => void;
  toolStatus: () => unknown;
  githubAuth: () => { state: string; detail: string };
  startIndex: (entry: WorkspaceEntry) => void;
  knownSshMachines: () => (SshMachine & { source: string })[];
  saveSshMachine: (machine: SshMachine) => void;
  ollamaParallelFile: string;
  ollamaParallelSettings: () => Record<string, any>;
  validateOllamaParallel: (input: any) => {
    scope: string;
    parallelSlots: number;
    maxLoadedModels: number;
    contextWarningTokens: number;
  };
  ollamaParallelFor: (scope: string) => {
    scope: string;
    parallelSlots: number;
    maxLoadedModels: number;
    contextWarningTokens: number;
  };
  ollamaParallelHealth: (scope: string) => Promise<unknown>;
  ollamaParallelWarning: (settings: any) => string;
  retireWorkspaces: (ids: Set<string>) => Promise<void>;
}

export function createHttpHandler(ctx: HttpContext) {
  const {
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
  } = ctx;
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
      const route = matchRoute(url.pathname, req.method);
      if (
        !isAllowedHost(
          req.headers.host,
          options.allowedOrigins,
          options.host,
          options.port,
          options.allowedHosts,
        )
      ) {
        return sendJson(res, 403, { error: "untrusted request host" });
      }
      if (route === "healthz") {
        return sendJson(res, 200, {
          ok: true,
          service: "akho-backend",
          schemaVersion: IPC_SCHEMA_VERSION,
        });
      }
      if (route === "pairing") {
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
      if (
        req.method === "OPTIONS" &&
        (url.pathname === "/api/ssh/connect" ||
          url.pathname === "/api/ssh/status") &&
        req.headers.origin &&
        isAllowedOrigin(req.headers.origin, options.allowedOrigins)
      ) {
        res.writeHead(204, {
          "access-control-allow-origin": req.headers.origin,
          "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, authorization",
        });
        return res.end();
      }
      if (!authorized(req, options.token)) {
        if (url.pathname === "/api/ssh/connect") toolLog("ssh connect rejected state=unauthorized");
        return sendJson(res, 401, { error: "unauthorized" });
      }
      if (
        req.headers.origin &&
        !isAllowedOrigin(req.headers.origin, options.allowedOrigins)
      ) {
        if (url.pathname === "/api/ssh/connect") toolLog("ssh connect rejected state=untrusted-origin");
        return sendJson(res, 403, { error: "untrusted request origin" });
      }
      if (
        isMutationMethod(req.method) &&
        !req.headers.origin &&
        !authorizedWs(req, options.token)
      ) {
        return sendJson(res, 403, { error: "missing request origin" });
      }
      if (url.pathname === "/api/ollama/health" && req.method === "GET") {
        if (!options.ollamaUrl) {
          return sendJson(res, 404, {
            ok: false,
            configured: false,
            legacy: true,
            provider: "ollama",
            url: null,
            models: [],
            modelCount: 0,
            error:
              "Ollama legacy disabled: set AKHO_LEGACY_OLLAMA=1 with OLLAMA_URL, or configure an Ollama provider explicitly. No default Ollama endpoint is probed.",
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
        if (!options.ollamaUrl) return sendJson(res, 404, { ok: false, configured: false, legacy: true, models: [], error: "Ollama legacy disabled: set AKHO_LEGACY_OLLAMA=1 explicitly." });
        try {
          const settings = ollamaParallelFor(
            url.searchParams.get("scope") ?? "local",
          );
          return sendJson(res, 200, {
            scope: settings.scope,
            settings,
            health: await ollamaParallelHealth(settings.scope),
            warning: ollamaParallelWarning(settings),
          });
        } catch (error) {
          return sendJson(res, 400, {
            error: String((error as Error)?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/ollama/parallel" && req.method === "POST") {
        if (!options.ollamaUrl) return sendJson(res, 404, { ok: false, configured: false, legacy: true, models: [], error: "Ollama legacy disabled: set AKHO_LEGACY_OLLAMA=1 explicitly." });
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
          writeFileSync(
            ollamaParallelFile,
            JSON.stringify(all, null, 2) + "\n",
            { mode: 0o600 },
          );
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
          return sendJson(res, 400, {
            error: String((error as Error)?.message ?? error),
          });
        }
      }
      if (url.pathname === "/api/capabilities" && req.method === "GET") {
        return sendJson(res, 200, capabilities());
      }
      if (url.pathname === "/api/ssh/status" && req.method === "GET") {
        const sig = knownSshMachines().map((m) => m.host).join(",");
        const g = globalThis as any;
        if (g.__akhoSshStatusSig !== sig) { g.__akhoSshStatusSig = sig; toolLog(`ssh status served hosts=${knownSshMachines().length}`); }
        const blockers = readFleetBlockers();
        return sendJson(res, 200, {
          capability: true,
          configPath: options.sshConfigPath,
          blockers,
          hosts: knownSshMachines().map((machine) => {
            const key = sshMachineKey(machine);
            const tunnel = sshTunnels.get(key);
            const last = tunnel ? undefined : sshLastResult.get(key);
            const approvalUrl = validateTailscaleApprovalUrl(last?.approvalUrl);
            const blocker = blockers.find(
              (entry) =>
                entry.machine === machine.host &&
                (entry.user ?? "") === (machine.user ?? "") &&
                entry.sshPort === machine.sshPort &&
                entry.remotePort === machine.remotePort,
            );
            return {
              ...machine,
              id: machine.host,
              label: machine.host,
              displayName: machine.host,
              detail: tunnel ? (((tunnel.modelIdentities ?? []) as any[]).map((m) => m.displayName).filter(Boolean).join("; ") || `Connected, ${tunnel.models.length} models`) : (last?.error ?? "Disconnected, 0 models"),
              connected: Boolean(tunnel),
              reconnectable: !tunnel,
              state: tunnel ? "connected" : (last?.state ?? "disconnected"),
              models: tunnel?.models ?? [],
              modelIdentities: tunnel?.modelIdentities ?? [],
              modelInfo: Object.fromEntries(((tunnel?.modelIdentities ?? []) as any[]).map((m) => [m.upstreamId, m])),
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
          }),
          warning: HOST_WARNING,
        });
      }
      if (url.pathname === "/api/ssh/connect" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        let machine: SshMachine;
        try {
          const known = knownSshMachines().find(
            (entry) =>
              entry.host === String(body?.host ?? "") &&
              (body?.user === undefined ||
                (entry.user ?? "") === String(body.user ?? "")),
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
          toolLog("ssh connect rejected state=invalid");
          return sendJson(res, 400, {
            ok: false,
            connected: false,
            state: "invalid",
            models: [],
            error: String((error as Error)?.message ?? error),
          });
        }
        const key = sshMachineKey(machine);
        toolLog(body?.disconnect ? `ssh disconnect requested host=${machine.host}` : `ssh connect requested host=${machine.host} user=${machine.user ?? ""} provider=${machine.provider} remotePort=${machine.remotePort}`);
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
          return sendJson(res, 200, {
            ok: true,
            ...machine,
            connected: false,
            state: "disconnected",
            models: [],
            modelIdentities: [],
          });
        }
        let existing = sshTunnels.get(key);
        if (existing && typeof existing.child.exitCode === "number") {
          sshTunnels.delete(key);
          try { purgeSshProviderModels(machine.host); } catch {}
          existing = undefined;
        }
        if (existing) {
          clearFleetBlocker(machine);
          toolLog(`ssh connect already-connected host=${machine.host}`);
          return sendJson(res, 200, {
            ok: true,
            ...machine,
            connected: true,
            state: "connected",
            models: existing.models,
            id: machine.host, label: machine.host, displayName: machine.host,
            detail: ((existing.modelIdentities ?? []) as any[]).map((m) => m.displayName).filter(Boolean).join("; "),
            modelIdentities: existing.modelIdentities ?? [],
            modelInfo: Object.fromEntries(((existing.modelIdentities ?? []) as any[]).map((m) => [m.upstreamId, m])),
            hosts: knownSshMachines().map((m) => { const t = sshTunnels.get(sshMachineKey(m)); return { ...m, id: m.host, label: m.host, displayName: m.host, detail: t ? (((t.modelIdentities ?? []) as any[]).map((x) => x.displayName).filter(Boolean).join("; ") || `Connected, ${t.models.length} models`) : "Disconnected, 0 models", connected: Boolean(t), state: t ? "connected" : "disconnected", models: t?.models ?? [], modelIdentities: t?.modelIdentities ?? [], modelInfo: Object.fromEntries(((t?.modelIdentities ?? []) as any[]).map((x) => [x.upstreamId, x])) }; }),
            inferenceUrl: sshInferenceUrl(machine, existing.localPort),
            ...(machine.provider === "ollama"
              ? { ollamaUrl: `http://127.0.0.1:${existing.localPort}` }
              : {}),
          });
        }
        let localPort =
          18100 +
          (createHash("sha256").update(key).digest().readUInt16BE(0) % 500);
        for (let tries = 0; tries < 100; tries++) {
          if (
            [...sshTunnels.values()].some(
              (tunnel) => tunnel.localPort === localPort,
            )
          ) {
            localPort += 1;
            continue;
          }
          let occupied = false;
          try {
            await fetch(`http://127.0.0.1:${localPort}/`, {
              signal: AbortSignal.timeout(150),
            });
            occupied = true;
          } catch (error) {
            const code = (error as { cause?: { code?: string } })?.cause?.code;
            occupied = code !== "ECONNREFUSED";
          }
          if (!occupied) break;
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
        let models: string[] | undefined;
        let modelIdentities: unknown[] = [];
        const modelContextLengths = new Map<string, number>();
        let approvalUrl: string | undefined;
        let probeStatus: number | undefined;
        const secretName = sshInferenceSecretName(machine);
        const inferenceKey = secretName
          ? (secrets.env()[secretName] ?? process.env[secretName])
          : undefined;
        for (let attempt = 0; attempt < 40 && !models; attempt++) {
          if (typeof child.exitCode === "number") break;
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
                  ? (payload.models ?? [])
                  : (payload.data ?? []);
              const identities = deriveModelIdentities(rawEntries, {
                provider: machine.provider,
                origin: "ssh",
                originName: machine.host,
              }).filter((identity) => identity.publishable);
              modelIdentities = identities;
              models = [...new Set(identities.map((identity) => identity.upstreamId))];
              for (const identity of identities) {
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
        if (models && typeof child.exitCode === "number") {
          models = undefined;
          modelIdentities = [];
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
              : /timed out|Connection timed out|No route to host|Network is unreachable|Could not resolve hostname/i.test(
                    detail,
                  )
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
            ...(approvalUrl ? { approvalUrl } : {}),
          });
          toolLog(`ssh connect failed host=${machine.host} state=${state} models=0 approval=${approvalUrl ? "needed" : "none"}`);
          const blocker = approvalUrl
            ? recordTailscaleApprovalBlocker(machine, approvalUrl)
            : undefined;
          if (!blocker) clearFleetBlocker(machine);
          // Expected connect outcomes are structured 200 results, not
          // HTTP errors: a 502 only adds console noise in the browser.
          return sendJson(res, 200, {
            ok: false,
            ...machine,
            connected: false,
            state,
            models: [],
            ...(approvalUrl ? { approvalUrl } : {}),
            ...(blocker ? { blocker } : {}),
            message,
            error: message,
          });
        }
        sshLastResult.delete(key);
        clearFleetBlocker(machine);
        sshTunnels.set(key, { child, localPort, models, modelIdentities, machine });
        toolLog(`ssh connect succeeded host=${machine.host} provider=${machine.provider} models=${models.join(",")}`);
        for (const model of models) {
          try {
            const modelIdentity = (modelIdentities as any[]).find(
              (identity) => identity.upstreamId === model,
            );
            addCustomProviderModel({
              name: `${modelIdentity?.displayName ?? model} (${machine.host})`,
              apiBase: sshInferenceUrl(machine, localPort),
              model,
              provider: machine.provider as
                "openai" | "ollama" | "llamarack" | "llama.cpp",
              origin: "ssh",
              originName: machine.host,
              modelIdentity,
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
          connected: true,
          state: "connected",
          models,
          id: machine.host, label: machine.host, displayName: machine.host,
          detail: (modelIdentities as any[]).map((m) => m.displayName).filter(Boolean).join("; "),
          modelIdentities,
          modelInfo: Object.fromEntries((modelIdentities as any[]).map((m) => [m.upstreamId, m])),
          hosts: knownSshMachines().map((m) => { const t = sshTunnels.get(sshMachineKey(m)); return { ...m, id: m.host, label: m.host, displayName: m.host, detail: t ? (((t.modelIdentities ?? []) as any[]).map((x) => x.displayName).filter(Boolean).join("; ") || `Connected, ${t.models.length} models`) : "Disconnected, 0 models", connected: Boolean(t), state: t ? "connected" : "disconnected", models: t?.models ?? [], modelIdentities: t?.modelIdentities ?? [], modelInfo: Object.fromEntries(((t?.modelIdentities ?? []) as any[]).map((x) => [x.upstreamId, x])) }; }),
          inferenceUrl: sshInferenceUrl(machine, localPort),
          ...(machine.provider === "ollama"
            ? { ollamaUrl: `http://127.0.0.1:${localPort}` }
            : {}),
        });
      }
      if (url.pathname === "/api/secrets" && req.method === "GET") {
        return sendJson(res, 200, { names: secrets.names().filter((name) => !/^BROWSER_(DESKTOP_|PAIRING_|GRANTS_|STOP_LATCH$|LAST_START_ID$)/.test(name)) });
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
        return sendJson(res, 201, { ok: true, names: secrets.names().filter((name) => !/^BROWSER_(DESKTOP_|PAIRING_|GRANTS_|STOP_LATCH$|LAST_START_ID$)/.test(name)) });
      }
      if (url.pathname === "/api/secrets" && req.method === "DELETE") {
        const body = JSON.parse(await readBody(req));
        secrets.delete(String(body?.name ?? ""));
        return sendJson(res, 200, { ok: true, names: secrets.names().filter((name) => !/^BROWSER_(DESKTOP_|PAIRING_|GRANTS_|STOP_LATCH$|LAST_START_ID$)/.test(name)) });
      }
      if (url.pathname === "/api/tools-status" && req.method === "GET") {
        return sendJson(res, 200, toolStatus());
      }
      if (url.pathname === "/api/logs" && req.method === "GET") {
        const readLines = (file: string) => {
          try {
            return readFileSync(file, "utf8").split(/\n/).filter(Boolean).slice(-500);
          } catch { return []; }
        };
        return sendJson(res, 200, {
          logs: mergeLogLines([toolLogs, readLines(join(options.dataDir, "ssh-journal.log")), readLines(join(options.dataDir, "global", "logs", "session-debug.log"))]),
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
              '  case "$PWD" in',
              '    /workspace) echo "$AKHO_DISPLAY_PATH" ;;',
              '    /workspace/*) echo "$AKHO_DISPLAY_PATH${PWD#/workspace}" ;;',
              '    /host) echo "${AKHO_HOST_PREFIX:-/}" ;;',
              '    /host/*) if [ "$AKHO_HOST_PREFIX" = "/" ]; then echo "${PWD#/host}"; else echo "$AKHO_HOST_PREFIX${PWD#/host}"; fi ;;',
              '    *) echo "$PWD" ;;',
              "  esac",
              "}",
              "pwd() { akho_host_pwd; }",
              'akho_host_label() { echo "${AKHO_HOST_LABEL:-akho}"; }',
              "akho_git_prompt() {",
              "  local branch status header dirty ahead behind",
              "  branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || git rev-parse --short HEAD 2>/dev/null) || return",
              "  status=$(git status --porcelain=v1 -b 2>/dev/null) || return",
              "  header=${status%%$'\\n'*}",
              '  dirty=; [ "$status" != "$header" ] && dirty=1',
              "  ahead=0; behind=0",
              "  [[ $header =~ ahead\\ ([0-9]+) ]] && ahead=${BASH_REMATCH[1]}",
              "  [[ $header =~ behind\\ ([0-9]+) ]] && behind=${BASH_REMATCH[1]}",
              "  printf ' \\e[35m(%s' \"$branch\"",
              "  [ -n \"$dirty\" ] && printf '\\e[33m*'",
              '  [ "$ahead" -gt 0 ] && printf \'\\e[32m ↑%s\' "$ahead"',
              '  [ "$behind" -gt 0 ] && printf \'\\e[31m ↓%s\' "$behind"',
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
          const session = {
            workspaceId: entry.id,
            proc,
            output: "",
            exited: undefined as number | undefined,
          };
          terminals.set(id, session);
          proc.onData((data) => {
            session.output = (session.output + data).slice(-200000);
          });
          proc.onExit(({ exitCode }) => {
            session.exited = exitCode;
          });
          return sendJson(res, 201, { id, cols, rows });
        }
        if (action.startsWith("terminal/")) {
          const session = terminals.get(
            decodeURIComponent(actionMatch[4] ?? ""),
          );
          if (!session || session.workspaceId !== entry.id)
            return sendJson(res, 404, { error: "unknown terminal" });
          const op = actionMatch[5];
          if (op === "output" && req.method === "GET") {
            const offset = Math.max(
              0,
              Number(url.searchParams.get("offset")) || 0,
            );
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
            try {
              session.proc.resize(cols, rows);
            } catch {}
            return sendJson(res, 200, { ok: true, cols, rows });
          }
          if (op === "kill" && req.method === "POST") {
            try {
              session.proc.kill();
            } catch {}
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
      const plansMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/plans(?:\/([^/]+))?$/);
      if (plansMatch) {
        const entry = registry.get(decodeURIComponent(plansMatch[1]));
        if (!entry) return sendJson(res, 404, { error: "unknown workspace" });
        const policy = createWorkspaceFsPolicy({ actor: "human", workspaceRoot: entry.path } as any);
        const plansDir = join(entry.path, ".continue", "plans");
        const planInfo = async (id: string) => {
          const dirStat = lstatSync(join(plansDir, id));
          const fileStat = lstatSync(join(plansDir, id, "PLAN.md"));
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error("managed plan path is not a regular plan file");
          const content = (await readAuthorizedText(policy, `.continue/plans/${id}/PLAN.md`)).slice(0, 65536);
          let status = "unknown";
          const meta = content.match(/<!--\s*continue-plan:\s*(\{[^}]*\})\s*-->/);
          if (meta) { try { const parsed = JSON.parse(meta[1]); if (typeof parsed.status === "string") status = parsed.status; } catch {} }
          return { id, path: `.continue/plans/${id}/PLAN.md`, title: content.match(/^#\s+(.+)$/m)?.[1]?.slice(0, 200) ?? id, status, terminal: status === "completed", updatedAt: fileStat.mtimeMs, size: fileStat.size };
        };
        if (!plansMatch[2] && req.method === "GET") {
          let ids: string[] = [];
          try { const d = lstatSync(plansDir); if (!d.isSymbolicLink() && d.isDirectory()) ids = readdirSync(plansDir).filter((id) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)).slice(0, 200); } catch {}
          const plans = [];
          for (const id of ids) { try { plans.push(await planInfo(id)); } catch {} }
          plans.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
          return sendJson(res, 200, { plans });
        }
        if (plansMatch[2] && req.method === "DELETE") {
          const id = decodeURIComponent(plansMatch[2]);
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id === "..") return sendJson(res, 400, { error: "invalid managed plan id" });
          let info;
          try { info = await planInfo(id); } catch (error: any) { return sendJson(res, error?.code === "ENOENT" ? 404 : 400, { error: String(error?.message ?? error) }); }
          if ((info.status === "in_progress" || info.status === "unknown") && url.searchParams.get("confirm") !== "1") return sendJson(res, 409, { error: `managed plan is ${info.status}; confirm deletion explicitly`, plan: info });
          await deleteManagedPlanAuthorized(policy, info.path);
          let dirRemoved = false;
          try { rmdirSync(join(plansDir, id)); dirRemoved = true; } catch {}
          return sendJson(res, 200, { id, path: info.path, deleted: true, dirRemoved });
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
        if (
          fileMatch[2] !== "file" &&
          ["PUT", "PATCH", "DELETE"].includes(req.method ?? "")
        ) {
          return sendJson(res, 405, { error: "method not allowed" });
        }
        if (fileMatch[2] === "file" && req.method === "DELETE") {
          if (relPath.startsWith(".continue/plans/")) {
            await deleteManagedPlanAuthorized(createWorkspaceFsPolicy({ actor: "human", workspaceRoot: entry.path } as any), relPath);
            try { rmdirSync(join(entry.path, ...relPath.split("/").slice(0, 3))); } catch {}
          } else {
            await deleteAuthorized(policy, relPath);
          }
          return sendJson(res, 200, { path: relPath, deleted: true });
        }
        if (req.method === "PUT") {
          const body = JSON.parse(await readBody(req));
          if (relPath.startsWith(".continue/plans/")) {
            await writeManagedPlanAuthorized(createWorkspaceFsPolicy({ actor: "human", workspaceRoot: entry.path } as any), relPath, String(body.content ?? ""));
          } else {
            await writeAuthorizedText(policy, relPath, String(body.content ?? ""));
          }
          return sendJson(res, 200, { path: relPath, written: true });
        }
      }
      if (url.pathname.startsWith("/api/ssh/")) toolLog("ssh connect rejected state=unknown-route");
      return sendJson(res, 404, url.pathname.startsWith("/api/ssh/") ? { error: "not found", state: "unknown-route" } : { error: "not found" });
    } catch (error: any) {
      return sendJson(res, 400, { error: String(error?.message ?? error) });
    }
  };
}
