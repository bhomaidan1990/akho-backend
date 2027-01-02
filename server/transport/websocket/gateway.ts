import type { IncomingMessage, Server } from "node:http";

import { WebSocketServer, type WebSocket } from "ws";

import type { EngineMessage } from "../../../shared/contracts/envelope.ts";
import {
  isAllowedHost,
  isAllowedOrigin,
  secretEqual,
} from "../http/middleware.ts";

export function wsProtocols(req: IncomingMessage): string[] {
  return String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);
}

export function authorizedWs(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  if (header.startsWith("Bearer ") && secretEqual(header.slice(7), token)) {
    return true;
  }
  const bearers = wsProtocols(req).filter((protocol) =>
    protocol.startsWith("akho.bearer."),
  );
  if (bearers.length !== 1) return false;
  const encoded = bearers[0].slice("akho.bearer.".length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return false;
  return secretEqual(Buffer.from(encoded, "base64url").toString("utf8"), token);
}

export interface GatewayWorkspace {
  id: string;
}

export interface GatewayManager {
  start(): Promise<unknown>;
  trackRequest(msg: EngineMessage): Promise<unknown> | undefined;
  send(msg: EngineMessage): void;
}

export interface WebSocketGatewayDeps {
  server: Server;
  options: {
    token: string;
    allowedOrigins: string[];
    host: string;
    port: number;
    allowedHosts?: string[];
  };
  registry: {
    list(): GatewayWorkspace[];
    get(id: string): GatewayWorkspace | undefined;
  };
  clients: Map<string, Set<WebSocket>>;
  requestClients: Map<string, WebSocket>;
  managerFor(entry: GatewayWorkspace): GatewayManager;
  browserExtension?: {
    installationId: string;
    handleMessage(message: Record<string, unknown>, client: { send(message: Record<string, unknown>): void; close(): void }): Promise<void>;
    disconnected(client: { send(message: Record<string, unknown>): void; close(): void }): void;
  };
  validateEnvelope(
    raw: string,
    opts: { workspaceId: string },
  ): { ok: true; message: unknown } | { ok: false; reason: string };
  schemaVersion: number;
}

export function createWebSocketGateway(deps: WebSocketGatewayDeps) {
  const {
    server,
    options,
    registry,
    clients,
    requestClients,
    managerFor,
    validateEnvelope,
    browserExtension,
  } = deps;
  const IPC_SCHEMA_VERSION = deps.schemaVersion;
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has("akho.v1") ? "akho.v1" : false,
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;
    if (
      !isAllowedHost(
        req.headers.host,
        options.allowedOrigins,
        options.host,
        options.port,
        options.allowedHosts ?? [],
      )
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const extensionOrigin = "chrome-extension://pjnnfabgdliijhdadaiaagbagjgehfnf";
    if (
      origin &&
      !isAllowedOrigin(origin, options.allowedOrigins) &&
      !(url.pathname === "/api/browser-extension" && origin === extensionOrigin)
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname === "/api/browser-extension") {
      if (!browserExtension || origin !== extensionOrigin) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (client) => {
        const bridgeClient = {
          send: (message: Record<string, unknown>) => {
            if (client.readyState === client.OPEN) client.send(JSON.stringify(message));
          },
          close: () => client.close(),
        };
        client.on("message", (raw) => {
          let message: unknown;
          try { message = JSON.parse(String(raw)); } catch { client.close(1003, "invalid-json"); return; }
          if (!message || typeof message !== "object" || Array.isArray(message)) {
            client.close(1003, "invalid-message");
            return;
          }
          void browserExtension.handleMessage(message as Record<string, unknown>, bridgeClient).catch(() => client.close(1011, "broker-error"));
        });
        client.on("close", () => browserExtension.disconnected(bridgeClient));
      });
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
  return wss;
}
