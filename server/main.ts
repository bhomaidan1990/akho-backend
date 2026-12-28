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
import { createWorkspaceFsPolicy } from "../host/security/workspaceFsPolicy";
import {
  listAuthorized,
  readAuthorizedText,
  writeAuthorizedText,
} from "../host/security/safeFs";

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
  const managers = new Map<string, EngineManager>();
  const clients = new Map<string, Set<WebSocket>>();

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
      if (url.pathname === "/api/workspaces" && req.method === "GET") {
        return sendJson(res, 200, { workspaces: registry.list() });
      }
      if (url.pathname === "/api/workspaces" && req.method === "POST") {
        const body = JSON.parse(await readBody(req));
        const entry = registry.add(String(body.path ?? ""));
        return sendJson(res, 201, { workspace: entry });
      }
      const fileMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/(file|files)$/,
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
        if (req.method === "GET") {
          const content = await readAuthorizedText(policy, relPath);
          return sendJson(res, 200, { path: relPath, content });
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
      client.on("close", () => set.delete(client));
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

async function main() {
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
