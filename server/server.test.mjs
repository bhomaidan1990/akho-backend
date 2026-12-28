import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

const repoDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function mockOllama() {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") {
        return res.end(
          JSON.stringify({
            models: [
              {
                name: "mock-model",
                model: "mock-model",
                details: { context_length: 8192 },
              },
            ],
          }),
        );
      }
      if (req.url === "/api/show") {
        return res.end(
          JSON.stringify({
            capabilities: ["completion", "tools"],
            model_info: { "mock.context_length": 8192 },
            details: { context_length: 8192 },
          }),
        );
      }
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [] }));
      if (req.url === "/api/chat") {
        res.setHeader("content-type", "application/x-ndjson");
        res.write(
          JSON.stringify({
            model: "mock-model",
            message: { role: "assistant", content: "mock " },
            done: false,
          }) + "\n",
        );
        return res.end(
          JSON.stringify({
            model: "mock-model",
            message: { role: "assistant", content: "reply" },
            done: true,
            done_reason: "stop",
            prompt_eval_count: 3,
            eval_count: 2,
          }) + "\n",
        );
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: server.address().port }),
    ),
  );
}

test("backend server health, auth, workspace files, websocket streamChat", async () => {
  const ollama = await mockOllama();
  const root = mkdtempSync(join(tmpdir(), "akho-backend-test-"));
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(dataDir, "global"), { recursive: true });
  writeFileSync(join(workspace, "a.txt"), "hello\n");
  writeFileSync(
    join(dataDir, "global", "app-config.yaml"),
    [
      "name: App Settings",
      "version: 1.0.0",
      "schema: v1",
      "models:",
      "  - name: Mock Model",
      "    provider: ollama",
      "    model: mock-model",
      `    apiBase: http://127.0.0.1:${ollama.port}`,
      "    contextLength: 8192",
      "",
    ].join("\n"),
  );
  const port = 18082;
  const child = spawn(process.execPath, [join(repoDir, "out", "server.cjs")], {
    env: {
      ...process.env,
      AKHO_TOKEN: "test-token",
      AKHO_PORT: String(port),
      AKHO_PAIRING_CODE: "test-pairing-code",
      AKHO_WORKSPACES: workspace,
      AKHO_WORKSPACE_ROOT: root,
      AKHO_DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (chunk) => (log += chunk));
  child.stdout.on("data", (chunk) => (log += chunk));
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try {
        const health = await fetch(`${base}/healthz`);
        if (health.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/workspaces`)).status, 401);
    const auth = {
      authorization: "Bearer test-token",
      "content-type": "application/json",
    };
    const workspaces = await (
      await fetch(`${base}/api/workspaces`, { headers: auth })
    ).json();
    assert.equal(workspaces.workspaces.length, 1);
    const id = workspaces.workspaces[0].id;
    const exchange = (code) =>
      fetch(`${base}/api/pairing/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, client: "akho-chrome-extension" }),
      });
    assert.equal((await exchange("wrong-code")).status, 401);
    const paired = await exchange("test pairing code");
    assert.equal(paired.status, 200);
    const pairedBody = await paired.json();
    assert.equal(pairedBody.workspaceId, id);
    assert.ok(pairedBody.token);
    assert.equal((await exchange("test-pairing-code")).status, 401);
    const bearerProtocol =
      "akho.bearer." + Buffer.from(pairedBody.token).toString("base64url");
    const pairedWs = new WebSocket(
      `ws://127.0.0.1:${port}/ws?workspace=${id}`,
      ["akho.v1", bearerProtocol],
    );
    const hello = await new Promise((resolve, reject) => {
      pairedWs.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.messageType === "akho/hello") resolve(msg);
      });
      pairedWs.on("error", reject);
    });
    assert.equal(pairedWs.protocol, "akho.v1");
    assert.equal(hello.schemaVersion, 1);
    assert.equal(hello.data.schemaVersion, 1);
    assert.equal(hello.data.workspace.id, id);
    pairedWs.close();
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws?workspace=${id}`, [
      "akho.v1",
      "akho.bearer." + Buffer.from("wrong").toString("base64url"),
    ]);
    const badStatus = await new Promise((resolve) => {
      badWs.on("unexpected-response", (req, res) => resolve(res.statusCode));
      badWs.on("open", () => resolve(101));
      badWs.on("error", () => resolve(0));
    });
    assert.equal(badStatus, 401);
    const file = await (
      await fetch(`${base}/api/workspaces/${id}/file?path=a.txt`, {
        headers: auth,
      })
    ).json();
    assert.equal(file.content, "hello\n");
    const put = await fetch(`${base}/api/workspaces/${id}/file?path=b.txt`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ content: "written\n" }),
    });
    assert.equal(put.status, 200);
    assert.equal(readFileSync(join(workspace, "b.txt"), "utf8"), "written\n");

    const messages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?workspace=${id}`, {
      headers: { authorization: "Bearer test-token" },
    });
    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `streamChat timeout; log: ${log}; messages: ${JSON.stringify(messages).slice(0, 2000)}`,
            ),
          ),
        60000,
      );
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        messages.push(msg);
        if (msg.messageType === "llm/streamChat" && msg.data?.done) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
    ws.send(
      JSON.stringify({
        messageType: "llm/streamChat",
        messageId: "req-1",
        data: {
          messages: [{ role: "user", content: "hello" }],
          completionOptions: {},
          title: "Mock Model",
        },
        schemaVersion: 1,
        workspaceId: id,
      }),
    );
    const final = await done;
    assert.equal(
      final.data.status,
      "success",
      JSON.stringify(messages).slice(0, 2000) + " log: " + log.slice(-2000),
    );
    const text = messages
      .filter((m) => m.messageType === "llm/streamChat")
      .map((m) => m.data?.content?.content ?? "")
      .join("");
    assert.match(text, /mock reply/);
    ws.close();
  } finally {
    child.kill("SIGTERM");
    ollama.server.close();
  }
});
