import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import WebSocket from "ws";

import { createWebSocketGateway } from "./gateway.ts";

async function startGateway() {
  const server = createServer((_req, res) => res.end("ok"));
  const clients = new Map();
  const requestClients = new Map();
  const sent = [];
  const options = {
    token: "test-token",
    allowedOrigins: ["http://127.0.0.1:8090"],
    host: "127.0.0.1",
    port: 0,
  };
  const wss = createWebSocketGateway({
    server,
    options,
    registry: {
      list: () => [{ id: "ws1" }],
      get: (id) => (id === "ws1" ? { id } : undefined),
    },
    clients,
    requestClients,
    managerFor: () => ({
      start: async () => undefined,
      trackRequest: () => undefined,
      send: (msg) => sent.push(msg),
    }),
    validateEnvelope: (raw) => {
      try {
        return { ok: true, message: JSON.parse(raw) };
      } catch {
        return { ok: false, reason: "bad json" };
      }
    },
    schemaVersion: 1,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  options.port = server.address().port;
  return { server, wss, clients, sent, port: options.port };
}

function connect(port, headers, protocols = "akho.v1") {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?workspace=ws1`,
      protocols,
      {
        headers,
      },
    );
    const messages = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data))));
    ws.on("open", () => resolve({ ws, messages, opened: true }));
    ws.on("error", (error) => resolve({ ws, messages, opened: false, error }));
  });
}

test("gateway rejects bad host, bad origin, and missing auth", async () => {
  const { server, wss, port } = await startGateway();
  try {
    const badOrigin = await connect(port, {
      authorization: "Bearer test-token",
      origin: "http://evil.example",
    });
    assert.equal(badOrigin.opened, false);
    const noAuth = await connect(port, { origin: "http://127.0.0.1:8090" });
    assert.equal(noAuth.opened, false);
    const wrongPort = await connect(port, {
      authorization: "Bearer test-token",
      host: "127.0.0.1:" + (port + 1),
    });
    assert.equal(wrongPort.opened, false);
  } finally {
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("gateway accepts authorized client, forwards message, cleans up on close", async () => {
  const { server, wss, clients, sent, port } = await startGateway();
  try {
    const { ws, messages, opened } = await connect(port, {
      authorization: "Bearer test-token",
      origin: "http://127.0.0.1:8090",
    });
    assert.equal(opened, true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(messages[0].messageType, "akho/hello");
    assert.equal(clients.get("ws1").size, 1);
    ws.send(JSON.stringify({ messageType: "akho/ping", messageId: "m1" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].messageId, "m1");
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(clients.get("ws1").size, 0);
  } finally {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("gateway accepts browser subprotocol auth and rejects wrong token", async () => {
  const { server, wss, clients, port } = await startGateway();
  try {
    const bearer =
      "akho.bearer." + Buffer.from("test-token").toString("base64url");
    const good = await connect(port, { origin: "http://127.0.0.1:8090" }, [
      "akho.v1",
      bearer,
    ]);
    assert.equal(good.opened, true);
    assert.equal(good.ws.protocol, "akho.v1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(good.messages[0].messageType, "akho/hello");
    assert.equal(clients.get("ws1").size, 1);
    good.ws.close();
    const wrong =
      "akho.bearer." + Buffer.from("wrong-token").toString("base64url");
    const bad = await connect(port, { origin: "http://127.0.0.1:8090" }, [
      "akho.v1",
      wrong,
    ]);
    assert.equal(bad.opened, false);
    const duplicate = await connect(port, { origin: "http://127.0.0.1:8090" }, [
      "akho.v1",
      bearer,
      wrong,
    ]);
    assert.equal(duplicate.opened, false);
  } finally {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
