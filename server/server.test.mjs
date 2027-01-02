import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
        const finish = () =>
          res.end(
            JSON.stringify({
              model: "mock-model",
              message: { role: "assistant", content: "reply" },
              done: true,
              done_reason: "stop",
              prompt_eval_count: 3,
              eval_count: 2,
            }) + "\n",
          );
        if (body.includes("slow-ssh-restart")) {
          return setTimeout(finish, 1500);
        }
        return finish();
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
  mkdirSync(join(root, "other"), { recursive: true });
  writeFileSync(join(root, "other", "note.txt"), "outside\n");
  writeFileSync(join(root, ".hidden-file"), "hidden\n");
  writeFileSync(join(root, "ssh-config"), "Host gpu-box\n  HostName gpu.example\nHost *\n  User x\n");
  mkdirSync(join(dataDir, "global"), { recursive: true });
  writeFileSync(join(workspace, "a.txt"), "hello\n");
  writeFileSync(
    join(workspace, "img.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
  );
  writeFileSync(join(workspace, "doc.pdf"), "%PDF-1.4 test");
  execFileSync("git", ["init", "-q", "-b", "work"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: workspace,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace });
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
  writeFileSync(
    join(dataDir, "ssh-machines.json"),
    JSON.stringify([
      { host: "legacy-box", user: "legacy-user", sshPort: 22, remotePort: 11434 },
      { host: "gpu-box", user: "gpu-user", sshPort: 22, provider: "openai", remotePort: 8888 },
    ]),
  );
  const fakeBin = join(root, "bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    join(fakeBin, "ssh"),
    [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "const dest = args[args.length - 1] || '';",
      "if (dest.includes('approval-box')) { console.error('Tailscale check: https://login.tailscale.com/a/test-approval'); process.exit(255); }",
      "if (dest.includes('evil-box')) { console.error('Tailscale check: https://login.tailscale.com.evil.example/a/test-approval'); process.exit(255); }",
      "if (dest.includes('key-box')) {",
      "  const forward = args[args.indexOf('-L') + 1];",
      "  const port = Number(forward.split(':')[1]);",
      "  require('node:http').createServer((req, res) => {",
      "    res.setHeader('content-type', 'application/json');",
      "    if (req.headers.authorization !== 'Bearer test-remote-key') { res.statusCode = 401; return res.end(JSON.stringify({ error: { code: 'invalid_api_key' } })); }",
      "    res.end(JSON.stringify({ data: [{ id: 'example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r1', instance_uuid: 'uuid-r1', display_name: 'Example One', context_length: 32768 }, { id: 'example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r2', instance_uuid: 'uuid-r2', display_name: 'Example Two', context_length: 32768 }, { id: 'fleet-a' }] }));",
      "  }).listen(port, '127.0.0.1');",
      "} else {",
      "  console.error('ssh: connect to host gpu-box port 2222: Connection timed out');",
      "  process.exit(255);",
      "}",
      "",
    ].join("\n"),
  );
  chmodSync(join(fakeBin, "ssh"), 0o755);
  writeFileSync(
    join(fakeBin, "code-review-graph"),
    "#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ \"$1\" = --data-dir ]; then shift; mkdir -p \"$1\"; : > \"$1/graph.db\"; fi; shift; done\n",
  );
  chmodSync(join(fakeBin, "code-review-graph"), 0o755);
  const port = 18082;
  const child = spawn(process.execPath, [join(repoDir, "out", "server.cjs")], {
    env: {
      ...process.env,
      AKHO_TOKEN: "test-token",
      AKHO_PORT: String(port),
      AKHO_PAIRING_CODE: "test-pairing-code",
      AKHO_WORKSPACES: workspace,
      AKHO_WORKSPACE_ROOT: root,
      AKHO_HOST_ROOT: root,
      AKHO_HOST_PATH: root,
      AKHO_SSH_CONFIG: join(root, "ssh-config"),
      AKHO_DATA_DIR: dataDir,
      AKHO_LEGACY_OLLAMA: "1",
      OLLAMA_URL: `http://127.0.0.1:${ollama.port}`,
      AKHO_LLAMARACK_URL: "http://llamarack:8000/v1",
      LLAMARACK_INFERENCE_API_KEY: "test-local-secret",
      PATH: `${fakeBin}:${process.env.PATH}`,
      AKHO_GH_CONFIG_DIR: join(root, "gh"),
      GITHUB_MCP_TOKEN: "",
      GITHUB_PERSONAL_ACCESS_TOKEN: "",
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
    assert.equal(
      (
        await fetch(`${base}/api/workspaces`, {
          method: "POST",
          headers: { ...auth, origin: "https://evil.example" },
          body: JSON.stringify({ path: workspace }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/workspaces`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: workspace }),
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${base}/api/pairing/exchange`)).status, 405);
    assert.equal(
      (
        await fetch(`${base}/api/pairing/exchange`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ code: "test-pairing-code" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/pairing/exchange`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://127.0.0.1:8090",
          },
          body: JSON.stringify({ code: "test-pairing-code" }),
        })
      ).status,
      403,
    );
    const ollamaStatus = await fetch(`${base}/api/ollama/health`, { headers: auth });
    assert.equal(ollamaStatus.status, 200);
    const ollamaBody = await ollamaStatus.json();
    assert.equal(ollamaBody.ok, true);
    assert.deepEqual(ollamaBody.models, ["mock-model"]);
    assert.ok(ollamaBody.url.startsWith("http://127.0.0.1:"));
    assert.equal(ollamaBody.configured, true);
    const capabilitiesBody = await (
      await fetch(`${base}/api/capabilities`, { headers: auth })
    ).json();
    assert.deepEqual(capabilitiesBody.localInference, {
      provider: "llamarack",
      apiBase: "http://llamarack:8000/v1",
      inferenceUrl: "http://llamarack:8000/v1",
      configured: true,
      hasKey: true,
      secretName: "LLAMARACK_INFERENCE_API_KEY",
      secretRef: "${{ secrets.LLAMARACK_INFERENCE_API_KEY }}",
    });
    assert.ok(!JSON.stringify(capabilitiesBody).includes("test-local-secret"));
    let toolsStatus;
    for (let i = 0; i < 50; i++) {
      toolsStatus = await (
        await fetch(`${base}/api/tools-status`, { headers: auth })
      ).json();
      if (toolsStatus.codeReview.state === "ready") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(toolsStatus.codeReview.state, "ready");
    assert.match(toolsStatus.codeReview.cacheDir, /code-review-graph\/[0-9a-f]{16}$/);
    assert.equal(toolsStatus.github.state, "error");
    assert.match(toolsStatus.github.detail, /gh auth login|signed in on the host.*keyring/);
    mkdirSync(join(dataDir, "global", "logs"), { recursive: true });
    const dispatchLine = JSON.stringify({
      ts: new Date(Date.now() - 60000).toISOString(),
      event: "decomposition.plan.dispatch",
      sessionId: "server-test",
      detail: { contextTokens: [32768] },
    });
    writeFileSync(
      join(dataDir, "global", "logs", "session-debug.log"),
      dispatchLine + "\n" + dispatchLine + "\n",
    );
    const logsBody = await (
      await fetch(`${base}/api/logs`, { headers: auth })
    ).json();
    assert.match(logsBody.logs, /code-review-graph ready/);
    assert.match(logsBody.logs, /github MCP error/);
    assert.match(logsBody.logs, /decomposition\.plan\.dispatch/);
    assert.match(logsBody.logs, /32768/);
    assert.equal(
      logsBody.logs.match(/decomposition\.plan\.dispatch/g).length,
      1,
    );
    assert.match(logsBody.logs, /"repeatCount":2/);
    assert.ok(
      logsBody.logs.indexOf("decomposition.plan.dispatch") <
        logsBody.logs.indexOf("code-review-graph ready"),
    );
    assert.ok(logsBody.logs.length <= 262144);
    const workspaces = await (
      await fetch(`${base}/api/workspaces`, { headers: auth })
    ).json();
    assert.equal(workspaces.workspaces.length, 1);
    const id = workspaces.workspaces[0].id;
    const folders = await (
      await fetch(`${base}/api/folders`, { headers: auth })
    ).json();
    assert.equal(folders.path, root);
    assert.ok(folders.warning.includes("writable by the agent"));
    assert.ok(
      folders.entries.some(
        (entry) => entry.path === join(root, "ws") && entry.isDir,
      ),
    );
    assert.ok(
      folders.entries.some(
        (entry) => entry.name === ".hidden-file" && !entry.isDir,
      ),
    );
    assert.equal(
      (
        await fetch(`${base}/api/folders?path=${encodeURIComponent(join(root, ".."))}`, {
          headers: auth,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/folders`, {
          headers: { ...auth, origin: "https://evil.example" },
        })
      ).status,
      403,
    );
    const oldTerminal = await (
      await fetch(`${base}/api/workspaces/${id}/terminal`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ cols: 80, rows: 24 }),
      })
    ).json();
    const opened = await fetch(`${base}/api/workspaces`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ path: join(root, "other") }),
    });
    assert.equal(opened.status, 201);
    const openedBody = await opened.json();
    assert.equal(openedBody.workspace.hostPath, join(root, "other"));
    assert.deepEqual(openedBody.workspaces, [openedBody.workspace]);
    const replaced = await (
      await fetch(`${base}/api/workspaces`, { headers: auth })
    ).json();
    assert.deepEqual(replaced.workspaces, [openedBody.workspace]);
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/file?path=a.txt`, {
          headers: auth,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(
          `${base}/api/workspaces/${id}/terminal/${oldTerminal.id}/output`,
          { headers: auth },
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${base}/api/workspaces`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ path: join(root, "missing") }),
        })
      ).status,
      400,
    );
    assert.deepEqual(
      (await (await fetch(`${base}/api/workspaces`, { headers: auth })).json())
        .workspaces,
      [openedBody.workspace],
    );
    const closed = await fetch(`${base}/api/workspaces`, {
      method: "DELETE",
      headers: auth,
    });
    assert.equal(closed.status, 200);
    assert.deepEqual((await closed.json()).workspaces, []);
    const reopened = await fetch(`${base}/api/workspaces`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ path: workspace }),
    });
    assert.equal(reopened.status, 201);
    assert.equal((await reopened.json()).workspace.id, id);
    const sshStatus = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.deepEqual(sshStatus.hosts, [
      {
        host: "gpu-box",
        id: "gpu-box",
        label: "gpu-box",
        displayName: "gpu-box",
        detail: "Disconnected, 0 models",
        user: "gpu-user",
        sshPort: 22,
        remotePort: 8888,
        provider: "llamarack",
        source: "saved",
        connected: false,
        reconnectable: true,
        state: "disconnected",
        models: [],
        modelIdentities: [],
        modelInfo: {},
      },
      {
        host: "legacy-box",
        id: "legacy-box",
        label: "legacy-box",
        displayName: "legacy-box",
        detail: "Disconnected, 0 models",
        user: "legacy-user",
        sshPort: 22,
        remotePort: 8888,
        provider: "llamarack",
        source: "saved",
        connected: false,
        reconnectable: true,
        state: "disconnected",
        models: [],
        modelIdentities: [],
        modelInfo: {},
      },
    ]);
    const badMachine = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ host: "gpu-box; rm -rf /", save: true }),
    });
    assert.equal(badMachine.status, 400);
    const savedMachine = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        host: "gpu-box",
        user: "gpu-user",
        sshPort: 2222,
        provider: "ollama",
        remotePort: 11435,
        save: true,
        disconnect: true,
      }),
    });
    assert.equal(savedMachine.status, 200);
    const sshAfterSave = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.ok(
      sshAfterSave.hosts.some(
        (entry) =>
          entry.host === "gpu-box" &&
          entry.user === "gpu-user" &&
          entry.sshPort === 2222 &&
          entry.remotePort === 11435 &&
          entry.provider === "ollama" &&
          entry.source === "saved" &&
          entry.connected === false &&
          entry.models.length === 0,
      ),
    );
    const offline = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        host: "gpu-box",
        user: "gpu-user",
        sshPort: 2222,
        provider: "ollama",
        remotePort: 11435,
      }),
    });
    assert.equal(offline.status, 200);
    const offlineBody = await offline.json();
    assert.equal(offlineBody.ok, false);
    assert.equal(offlineBody.connected, false);
    assert.equal(offlineBody.state, "offline");
    assert.equal(
      offlineBody.error,
      "gpu-box appears offline: SSH could not reach it. Check the machine is powered on and Tailscale is connected, then click Connect again.",
    );
    const sshAfterOffline = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.ok(
      sshAfterOffline.hosts.some(
        (entry) =>
          entry.host === "gpu-box" &&
          entry.state === "offline" &&
          entry.error === offlineBody.error,
      ),
    );
    const approval = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ host: "approval-box", save: true }),
    });
    assert.equal(approval.status, 200);
    const approvalBody = await approval.json();
    assert.equal(approvalBody.state, "approval-needed");
    assert.equal(
      approvalBody.approvalUrl,
      "https://login.tailscale.com/a/test-approval",
    );
    assert.ok(approvalBody.error.includes(approvalBody.approvalUrl));
    assert.equal(approvalBody.blocker.kind, "tailscale-approval");
    assert.equal(approvalBody.blocker.machine, "approval-box");
    assert.equal(approvalBody.blocker.approvalUrl, approvalBody.approvalUrl);
    const sshAfterApproval = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.equal(sshAfterApproval.blockers.length, 1);
    assert.equal(sshAfterApproval.blockers[0].machine, "approval-box");
    assert.ok(
      sshAfterApproval.hosts.some(
        (entry) =>
          entry.host === "approval-box" &&
          entry.blocker?.approvalUrl === approvalBody.approvalUrl,
      ),
    );
    const evil = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ host: "evil-box", save: true }),
    });
    const evilBody = await evil.json();
    assert.notEqual(evilBody.state, "approval-needed");
    assert.equal(evilBody.approvalUrl, undefined);
    assert.equal(evilBody.blocker, undefined);
    const sshAfterEvil = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.equal(sshAfterEvil.blockers.length, 1);
    assert.equal(sshAfterEvil.blockers[0].machine, "approval-box");
    const keyBox = { host: "key-box", user: "key-user", provider: "llamarack", remotePort: 8888 };
    const keyAuth = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(keyBox),
    });
    const keyAuthBody = await keyAuth.json();
    assert.equal(keyAuthBody.ok, false);
    assert.equal(keyAuthBody.state, "auth-failed");
    assert.ok(keyAuthBody.error.includes("LLAMARACK_INFERENCE_API_KEY_KEY_BOX"));
    const keySecret = await fetch(`${base}/api/secrets`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "LLAMARACK_INFERENCE_API_KEY_KEY_BOX", value: "test-remote-key" }),
    });
    assert.equal(keySecret.status, 201);
    const keyConnected = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(keyBox),
    });
    const keyConnectedBody = await keyConnected.json();
    assert.equal(keyConnectedBody.ok, true);
    assert.equal(keyConnectedBody.connected, true);
    assert.deepEqual(keyConnectedBody.models, ["example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r1", "example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r2"]);
    assert.equal(keyConnectedBody.state, "connected");
    assert.deepEqual(keyConnectedBody.modelIdentities.map((m) => m.displayName), ["Example One", "Example Two"]);
    assert.deepEqual(keyConnectedBody.modelIdentities.map((m) => m.id), ["model:v2:key-box:uuid-r1", "model:v2:key-box:uuid-r2"]);
    assert.deepEqual(keyConnectedBody.modelIdentities.map((m) => m.metadata.instanceId), ["uuid-r1", "uuid-r2"]);
    assert.ok(!keyConnectedBody.models.includes("fleet-a"));
    const keyAgain = await (await fetch(`${base}/api/ssh/connect`, { method: "POST", headers: auth, body: JSON.stringify(keyBox) })).json();
    assert.equal(keyAgain.connected, true);
    assert.deepEqual(keyAgain.models, keyConnectedBody.models);
    const keyDisconnected = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ...keyBox, disconnect: true }),
    });
    assert.equal((await keyDisconnected.json()).connected, false);
    const openaiAlias = await (await fetch(`${base}/api/ssh/connect`, { method: "POST", headers: auth, body: JSON.stringify({ ...keyBox, provider: "openai", save: true }) })).json();
    assert.equal(openaiAlias.ok, true);
    assert.equal(openaiAlias.provider, "llamarack");
    assert.deepEqual(openaiAlias.models, keyConnectedBody.models);
    const sshAfterAlias = await (await fetch(`${base}/api/ssh/status`, { headers: auth })).json();
    const keyHosts = sshAfterAlias.hosts.filter((entry) => entry.host === "key-box");
    assert.equal(keyHosts.length, 1);
    assert.equal(keyHosts[0].connected, true);
    assert.equal(keyHosts[0].state, "connected");
    assert.deepEqual(keyHosts[0].models, keyConnectedBody.models);
    assert.equal(keyHosts[0].modelIdentities.length, 2);
    await fetch(`${base}/api/ssh/connect`, { method: "POST", headers: auth, body: JSON.stringify({ ...keyBox, provider: "openai", disconnect: true }) });
    assert.equal((await fetch(`${base}/api/ssh/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(keyBox) })).status, 401);
    const sshLogs = await (
      await fetch(`${base}/api/logs`, { headers: auth })
    ).json();
    assert.ok(
      sshLogs.logs.includes(
        "ssh connect requested host=key-box user=key-user provider=llamarack remotePort=8888",
      ),
    );
    assert.ok(
      sshLogs.logs.includes(
        "ssh connect succeeded host=key-box provider=llamarack models=example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r1,example-1-2b-instruct-q4-k-m-ctx32768-p1-cuda0-r2",
      ),
    );
    assert.ok(
      sshLogs.logs.includes("ssh disconnect requested host=key-box"),
    );
    assert.ok(sshLogs.logs.includes("ssh connect already-connected host=key-box"));
    assert.ok(sshLogs.logs.includes("ssh connect rejected state=invalid"));
    assert.ok(sshLogs.logs.includes("ssh connect rejected state=unauthorized"));
    assert.ok(!sshLogs.logs.includes("rm -rf"));
    const gatewayOrigin = { ...auth, origin: "http://localhost:8090" };
    const slashConnect = await fetch(`${base}/api/ssh/connect/`, {
      method: "POST",
      headers: gatewayOrigin,
      body: JSON.stringify({ ...keyBox, save: true }),
    });
    assert.equal(slashConnect.status, 200);
    const slashBody = await slashConnect.json();
    assert.equal(slashBody.connected, true);
    assert.equal(slashBody.id, "key-box");
    assert.equal(slashBody.label, "key-box");
    assert.ok(slashBody.detail.includes("Example One"));
    assert.ok(slashBody.detail.includes("Example Two"));
    assert.deepEqual(
      Object.keys(slashBody.modelInfo).sort(),
      [...keyConnectedBody.models].sort(),
    );
    assert.equal(
      slashBody.modelInfo[keyConnectedBody.models[0]].displayName,
      keyConnectedBody.modelIdentities[0].displayName,
    );
    assert.ok(
      slashBody.hosts.some(
        (entry) =>
          entry.host === "key-box" &&
          entry.connected === true &&
          entry.detail.includes("Example Two"),
      ),
    );
    const slashStatus = await (
      await fetch(`${base}/api/ssh/status/`, { headers: gatewayOrigin })
    ).json();
    const slashHost = slashStatus.hosts.find(
      (entry) => entry.host === "key-box",
    );
    assert.equal(slashHost.id, "key-box");
    assert.equal(slashHost.displayName, "key-box");
    assert.ok(slashHost.detail.includes("Example One"));
    assert.equal(
      slashHost.modelInfo[keyConnectedBody.models[1]].displayName,
      keyConnectedBody.modelIdentities[1].displayName,
    );
    const preflight = await fetch(`${base}/api/ssh/connect`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:8090",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "http://localhost:8090",
    );
    assert.ok(
      (preflight.headers.get("access-control-allow-methods") ?? "").includes(
        "POST",
      ),
    );
    const unknownSsh = await fetch(`${base}/api/ssh/nope`, {
      method: "POST",
      headers: gatewayOrigin,
      body: "{}",
    });
    assert.equal(unknownSsh.status, 404);
    assert.equal((await unknownSsh.json()).state, "unknown-route");
    assert.equal(
      (
        await fetch(`${base}/api/ssh/connect`, {
          headers: { "content-type": "application/json" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${base}/api/ssh/connect`, {
          method: "POST",
          headers: { ...auth, origin: "https://evil.example" },
          body: JSON.stringify(keyBox),
        })
      ).status,
      403,
    );
    await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: gatewayOrigin,
      body: JSON.stringify({ ...keyBox, disconnect: true }),
    });
    await fetch(`${base}/api/ssh/status`, { headers: gatewayOrigin });
    const servedBefore =
      readFileSync(join(dataDir, "ssh-journal.log"), "utf8").match(
        /ssh status served/g,
      )?.length ?? 0;
    await fetch(`${base}/api/ssh/status`, { headers: gatewayOrigin });
    await fetch(`${base}/api/ssh/status`, { headers: gatewayOrigin });
    const servedAfter =
      readFileSync(join(dataDir, "ssh-journal.log"), "utf8").match(
        /ssh status served/g,
      )?.length ?? 0;
    assert.equal(servedAfter, servedBefore);
    const journal = readFileSync(join(dataDir, "ssh-journal.log"), "utf8");
    assert.ok(!journal.includes("preflight state=allowed"));
    assert.ok(journal.includes("ssh connect requested host=key-box"));
    assert.ok(journal.includes("ssh connect succeeded host=key-box"));
    assert.ok(journal.includes("ssh connect rejected state=unknown-route"));
    assert.ok(journal.includes("ssh connect rejected state=unauthorized"));
    assert.ok(journal.includes("ssh connect rejected state=untrusted-origin"));
    assert.ok(journal.includes("ssh status served"));
    const logsAfter = await (
      await fetch(`${base}/api/logs`, { headers: auth })
    ).json();
    assert.ok(logsAfter.logs.includes("ssh connect rejected state=unknown-route"));
    assert.equal(
      logsAfter.logs.match(/ssh connect rejected state=unknown-route/g)
        .length,
      1,
    );
    const missingFolder = await fetch(
      `${base}/api/folders?path=${encodeURIComponent(join(root, "no-such-folder"))}`,
      { headers: auth },
    );
    assert.equal(missingFolder.status, 400);
    assert.ok(
      (await missingFolder.json()).error.includes("Folder does not exist:"),
    );
    const secret = await fetch(`${base}/api/secrets`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "CUSTOM_TEST_API_KEY", value: "s3cr3t-value" }),
    });
    assert.equal(secret.status, 201);
    assert.ok(
      !readFileSync(join(dataDir, "secrets.json"), "utf8").includes("s3cr3t-value"),
    );
    assert.deepEqual(
      await (await fetch(`${base}/api/secrets`, { headers: auth })).json(),
      { names: ["CUSTOM_TEST_API_KEY", "LLAMARACK_INFERENCE_API_KEY_KEY_BOX"] },
    );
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
      ["akho.v1"],
      {
        headers: {
          authorization: `Bearer ${pairedBody.token}`,
          origin: "http://127.0.0.1:8090",
        },
      },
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
    const badWs = new WebSocket(
      `ws://127.0.0.1:${port}/ws?workspace=${id}`,
      ["akho.v1"],
      {
        headers: {
          authorization: "Bearer wrong",
          origin: "http://127.0.0.1:8090",
        },
      },
    );
    const badStatus = await new Promise((resolve) => {
      badWs.on("unexpected-response", (req, res) => resolve(res.statusCode));
      badWs.on("open", () => resolve(101));
      badWs.on("error", () => resolve(0));
    });
    assert.equal(badStatus, 401);
    const rejectWs = (headers, protocols = ["akho.v1"]) =>
      new Promise((resolve) => {
        const client = new WebSocket(
          `ws://127.0.0.1:${port}/ws?workspace=${id}`,
          protocols,
          { headers },
        );
        client.on("unexpected-response", (_req, res) =>
          resolve(res.statusCode),
        );
        client.on("open", () => {
          client.close();
          resolve(101);
        });
        client.on("error", () => resolve(0));
      });
    assert.equal(
      await rejectWs({
        authorization: "Bearer test-token",
        origin: "https://evil.example",
      }),
      403,
    );
    assert.equal(await rejectWs({}, ["akho.v1", bearerProtocol]), 101);
    const wrongBearer =
      "akho.bearer." + Buffer.from("wrong-token").toString("base64url");
    assert.equal(await rejectWs({}, ["akho.v1", wrongBearer]), 401);
    assert.equal(await rejectWs({ authorization: "Bearer test-token" }), 101);
    const file = await (
      await fetch(`${base}/api/workspaces/${id}/file?path=a.txt`, {
        headers: auth,
      })
    ).json();
    assert.equal(file.content, "hello\n");
    const put = await fetch(`${base}/api/workspaces/${id}/file?path=b.txt`, {
      method: "PUT",
      headers: { ...auth, origin: "http://127.0.0.1:8091" },
      body: JSON.stringify({ content: "written\n" }),
    });
    assert.equal(put.status, 200);
    assert.equal(readFileSync(join(workspace, "b.txt"), "utf8"), "written\n");
    const blocked = await fetch(
      `${base}/api/workspaces/${id}/file?path=blocked.txt`,
      {
        method: "PUT",
        headers: { ...auth, origin: "https://evil.example" },
        body: JSON.stringify({ content: "blocked" }),
      },
    );
    assert.equal(blocked.status, 403);
    assert.equal(existsSync(join(workspace, "blocked.txt")), false);
    const caps = await (
      await fetch(`${base}/api/capabilities`, { headers: auth })
    ).json();
    assert.equal(caps.fileRename, true);
    assert.equal(typeof caps.shell.rawShell, "boolean");
    assert.equal(caps.ssh.connect, true);
    assert.ok(caps.git.deferred.includes("push"));
    const ssh = await (
      await fetch(`${base}/api/ssh/status`, { headers: auth })
    ).json();
    assert.equal(ssh.capability, true);
    assert.equal(
      (
        await fetch(`${base}/api/ssh/connect`, {
          method: "POST",
          headers: auth,
          body: "{}",
        })
      ).status,
      400,
    );
    const binary = await (
      await fetch(`${base}/api/workspaces/${id}/binary?path=img.png`, {
        headers: auth,
      })
    ).json();
    assert.equal(binary.contentType, "image/png");
    assert.equal(Buffer.from(binary.base64, "base64")[0], 0x89);
    const pdf = await (
      await fetch(`${base}/api/workspaces/${id}/binary?path=doc.pdf`, {
        headers: auth,
      })
    ).json();
    assert.equal(pdf.contentType, "application/pdf");
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/binary?path=a.txt`, {
          headers: auth,
        })
      ).status,
      415,
    );
    const renamed = await fetch(
      `${base}/api/workspaces/${id}/file?path=b.txt`,
      {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ newPath: "c.txt" }),
      },
    );
    assert.equal(renamed.status, 200);
    assert.equal(readFileSync(join(workspace, "c.txt"), "utf8"), "written\n");
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/file?path=c.txt`, {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify({ newPath: "a.txt" }),
        })
      ).status,
      400,
    );
    const git = (body) =>
      fetch(`${base}/api/workspaces/${id}/git`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
    let gitResult = await (await git({ action: "state" })).json();
    assert.equal(gitResult.ok, true);
    assert.equal(gitResult.state.isRepo, true);
    assert.equal(gitResult.state.branch, "work");
    gitResult = await (await git({ action: "stage", path: "a.txt" })).json();
    assert.equal(gitResult.ok, true, JSON.stringify(gitResult));
    gitResult = await (
      await git({ action: "diff", path: "a.txt", staged: true })
    ).json();
    assert.equal(gitResult.ok, true);
    assert.match(gitResult.diff.modified, /hello/);
    gitResult = await (
      await git({ action: "commit", message: "test commit" })
    ).json();
    assert.equal(gitResult.ok, true, JSON.stringify(gitResult));
    assert.equal((await git({ action: "push" })).status, 501);
    assert.equal(
      (await git({ action: "discard", path: "a.txt", confirm: true })).status,
      501,
    );
    const shellStart = await fetch(`${base}/api/workspaces/${id}/shell/argv`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        executable: "node",
        args: ["-e", "console.log('shell-ok')"],
      }),
    });
    assert.equal(shellStart.status, 202);
    const { runId } = await shellStart.json();
    let shellPoll;
    for (let i = 0; i < 50; i++) {
      shellPoll = await (
        await fetch(`${base}/api/workspaces/${id}/shell/${runId}`, {
          headers: auth,
        })
      ).json();
      if (shellPoll.done) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(shellPoll.done, true);
    assert.match(shellPoll.outcome.stdout, /shell-ok/);
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/shell/raw`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ command: "echo hi" }),
        })
      ).status,
      501,
    );
    const dangerous = await fetch(`${base}/api/workspaces/${id}/shell/argv`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ executable: "rm", args: ["a.txt"] }),
    });
    assert.equal(dangerous.status, 202);
    const dangerousId = (await dangerous.json()).runId;
    let dangerousPoll;
    for (let i = 0; i < 50; i++) {
      dangerousPoll = await (
        await fetch(`${base}/api/workspaces/${id}/shell/${dangerousId}`, {
          headers: auth,
        })
      ).json();
      if (dangerousPoll.done) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(dangerousPoll.ok, false);
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello\n");
    const planPath = ".continue/plans/plan-done/PLAN.md";
    const planPut = await fetch(
      `${base}/api/workspaces/${id}/file?path=${encodeURIComponent(planPath)}`,
      {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          content:
            '# Done plan\n\n<!-- continue-plan: {"id":"plan-done","status":"completed"} -->\n',
        }),
      },
    );
    assert.equal(planPut.status, 200);
    assert.equal(
      readFileSync(join(workspace, ".continue/plans/.gitignore"), "utf8"),
      "*\n",
    );
    mkdirSync(join(workspace, ".continue/plans/plan-active"), {
      recursive: true,
    });
    writeFileSync(
      join(workspace, ".continue/plans/plan-active/PLAN.md"),
      '# Active plan\n\n<!-- continue-plan: {"id":"plan-active","status":"in_progress"} -->\n',
    );
    symlinkSync(
      join(workspace, "a.txt"),
      join(workspace, ".continue/plans/plan-link"),
    );
    mkdirSync(join(workspace, ".continue/plans/plan-symlink"), {
      recursive: true,
    });
    symlinkSync(
      join(workspace, "a.txt"),
      join(workspace, ".continue/plans/plan-symlink/PLAN.md"),
    );
    const plans = await (
      await fetch(`${base}/api/workspaces/${id}/plans`, { headers: auth })
    ).json();
    assert.deepEqual(
      plans.plans.map((plan) => [plan.id, plan.status, plan.terminal]),
      [
        ["plan-active", "in_progress", false],
        ["plan-done", "completed", true],
      ],
    );
    const gitAfterPlan = await (await git({ action: "state" })).json();
    assert.equal(
      gitAfterPlan.state.files.some((file) =>
        file.path.startsWith(".continue/plans/"),
      ),
      false,
    );
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/plans/plan-active`, {
          method: "DELETE",
          headers: auth,
        })
      ).status,
      409,
    );
    assert.equal(
      existsSync(join(workspace, ".continue/plans/plan-active/PLAN.md")),
      true,
    );
    assert.equal(
      (
        await fetch(
          `${base}/api/workspaces/${id}/plans/${encodeURIComponent("../a.txt")}`,
          { method: "DELETE", headers: auth },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/plans/plan-symlink`, {
          method: "DELETE",
          headers: auth,
        })
      ).status,
      400,
    );
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello\n");
    assert.equal(
      (
        await fetch(
          `${base}/api/workspaces/${id}/file?path=${encodeURIComponent(".continue/plans/plan-symlink/PLAN.md")}`,
          { method: "DELETE", headers: auth },
        )
      ).status,
      400,
    );
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello\n");
    assert.equal(
      (
        await fetch(
          `${base}/api/workspaces/${id}/file?path=${encodeURIComponent(".continue/plans/.gitignore")}`,
          { method: "DELETE", headers: auth },
        )
      ).status,
      400,
    );
    const planDelete = await fetch(
      `${base}/api/workspaces/${id}/file?path=${encodeURIComponent(planPath)}`,
      { method: "DELETE", headers: auth },
    );
    assert.equal(planDelete.status, 200);
    assert.equal(existsSync(join(workspace, planPath)), false);
    assert.equal(
      existsSync(join(workspace, ".continue/plans/plan-done")),
      false,
    );
    assert.equal(
      (
        await fetch(
          `${base}/api/workspaces/${id}/plans/plan-active?confirm=1`,
          { method: "DELETE", headers: auth },
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${base}/api/workspaces/${id}/file?path=c.txt`, {
          method: "DELETE",
          headers: auth,
        })
      ).status,
      200,
    );

    const messages = [];
    const otherMessages = [];
    const otherWs = new WebSocket(`ws://127.0.0.1:${port}/ws?workspace=${id}`, {
      headers: auth,
    });
    otherWs.on("message", (raw) => otherMessages.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => {
      otherWs.on("open", resolve);
      otherWs.on("error", reject);
    });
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
    assert.equal(
      otherMessages.filter((m) => m.messageId === "req-1").length,
      0,
      "stream chunks must go only to the requesting client",
    );
    const generationBefore = Math.max(
      0,
      ...messages
        .filter((m) => m.messageType === "akho/engineState")
        .map((m) => m.data?.generation ?? 0),
    );
    const waitForMessage = async (predicate, label) => {
      for (let i = 0; i < 150; i++) {
        const found = messages.find(predicate);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(
        `${label} timeout; messages: ${JSON.stringify(messages).slice(-2000)} log: ${log.slice(-2000)}`,
      );
    };
    ws.send(
      JSON.stringify({
        messageType: "llm/streamChat",
        messageId: "req-slow",
        data: {
          messages: [{ role: "user", content: "slow-ssh-restart" }],
          completionOptions: {},
          title: "Mock Model",
        },
        schemaVersion: 1,
        workspaceId: id,
      }),
    );
    await waitForMessage(
      (m) => m.messageId === "req-slow" && m.data?.done === false,
      "slow stream chunk",
    );
    const disconnectDuring = await fetch(`${base}/api/ssh/connect`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        host: "key-box",
        user: "key-user",
        provider: "llamarack",
        remotePort: 8888,
        disconnect: true,
      }),
    });
    assert.equal(disconnectDuring.status, 200);
    const secretDuring = await fetch(`${base}/api/secrets`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "CUSTOM_TEST_API_KEY", value: "rotated" }),
    });
    assert.equal(secretDuring.status, 201);
    const slowFinal = await waitForMessage(
      (m) => m.messageId === "req-slow" && m.data?.done,
      "slow stream final",
    );
    assert.equal(
      slowFinal.data.status,
      "success",
      JSON.stringify(messages).slice(-2000) + " log: " + log.slice(-2000),
    );
    assert.ok(
      !messages.some(
        (m) =>
          m.messageId === "req-slow" &&
          /Engine (stopped|restarting)/.test(m.data?.error ?? ""),
      ),
      "SSH disconnect and secrets save must not reject a pending request",
    );
    await waitForMessage(
      (m) =>
        m.messageType === "akho/engineState" &&
        m.data?.state === "ready" &&
        (m.data?.generation ?? 0) > generationBefore,
      "engine restart after settle",
    );
    ws.send(
      JSON.stringify({
        messageType: "llm/streamChat",
        messageId: "req-after-restart",
        data: {
          messages: [{ role: "user", content: "hello again" }],
          completionOptions: {},
          title: "Mock Model",
        },
        schemaVersion: 1,
        workspaceId: id,
      }),
    );
    const afterFinal = await waitForMessage(
      (m) => m.messageId === "req-after-restart" && m.data?.done,
      "post-restart stream final",
    );
    assert.equal(afterFinal.data.status, "success");
    ws.close();
    otherWs.close();
  } finally {
    child.kill("SIGTERM");
    ollama.server.close();
  }
});

test("unconfigured Ollama is legacy explicit only with no default probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "akho-backend-legacy-"));
  const workspace = join(root, "ws");
  const dataDir = join(root, "data");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(root, "ssh-config"), "Host gpu-box\n");
  const port = 18083;
  const child = spawn(process.execPath, [join(repoDir, "out", "server.cjs")], {
    env: {
      ...process.env,
      AKHO_TOKEN: "test-token",
      AKHO_PORT: String(port),
      AKHO_PAIRING_CODE: "test-pairing-code",
      AKHO_WORKSPACES: workspace,
      AKHO_WORKSPACE_ROOT: root,
      AKHO_HOST_ROOT: root,
      AKHO_HOST_PATH: root,
      AKHO_SSH_CONFIG: join(root, "ssh-config"),
      AKHO_DATA_DIR: dataDir,
      OLLAMA_URL: "",
      OLLAMA_HOST: "",
      AKHO_LLAMARACK_URL: "http://llamarack:8000/v1",
      LLAMARACK_INFERENCE_API_KEY: "test-local-secret",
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
    const auth = { authorization: "Bearer test-token" };
    const health = await fetch(`${base}/api/ollama/health`, { headers: auth });
    assert.equal(health.status, 404);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, false);
    assert.equal(healthBody.configured, false);
    assert.equal(healthBody.legacy, true);
    assert.deepEqual(healthBody.models, []);
    const parallel = await (
      await fetch(`${base}/api/ollama/parallel?scope=local`, { headers: auth })
    ).json();
    assert.equal(parallel.ok, false);
    assert.equal(parallel.configured, false);
    assert.match(parallel.error, /legacy (explicit only|disabled)/);
    const sshParallel = await (
      await fetch(`${base}/api/ollama/parallel?scope=gpu-box`, { headers: auth })
    ).json();
    assert.equal(sshParallel.configured, false);
    assert.match(sshParallel.error, /legacy (explicit only|disabled)/);
    const urlParallel = await (
      await fetch(
        `${base}/api/ollama/parallel?scope=${encodeURIComponent("http://127.0.0.1:9")}`,
        { headers: auth },
      )
    ).json();
    assert.equal(urlParallel.configured, false);
    assert.match(urlParallel.error, /legacy (explicit only|disabled)/);
    const urlPost = await fetch(`${base}/api/ollama/parallel`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", origin: "http://127.0.0.1:8090" },
      body: JSON.stringify({ scope: "http://127.0.0.1:9", parallelSlots: 2 }),
    });
    assert.equal(urlPost.status, 404);
    assert.ok(!log.includes("test-local-secret"));
  } finally {
    child.kill();
  }
});
