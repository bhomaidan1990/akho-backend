import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { SshMachineManager } from "../main/sshMachine.ts";

test("ssh down by default, explicit connect discovers live models, disconnect publishes none", async () => {
  const ollama = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [{ name: "live-model:latest" }] }));
  });
  await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
  const port = (ollama.address() as any).port;
  const events: string[] = [];
  const manager = new SshMachineManager({
    onConnected: (endpoint, name) => events.push(`connected ${name} ${endpoint}`),
    onDisconnected: (name) => events.push(`disconnected ${name}`),
  });
  try {
    assert.equal(manager.status().state, "disconnected");
    assert.deepEqual(manager.status().models, []);
    const connected = await manager.connect({
      mode: "existing",
      localPort: port,
      name: "test-machine",
    });
    assert.equal(connected.state, "connected");
    assert.deepEqual(connected.models, ["live-model:latest"]);
    assert.equal(connected.endpoint, `http://127.0.0.1:${port}`);
    const disconnected = await manager.disconnect();
    assert.equal(disconnected.state, "disconnected");
    assert.deepEqual(disconnected.models, []);
    assert.deepEqual(events, [
      `connected test-machine http://127.0.0.1:${port}`,
      "disconnected test-machine",
    ]);
  } finally {
    await manager.disconnect(false);
    ollama.close();
  }
});

test("managed connect rejects a shell-like host", async () => {
  const manager = new SshMachineManager({
    onConnected: () => undefined,
    onDisconnected: () => undefined,
  });
  await assert.rejects(
    manager.connect({ host: "host; rm -rf /", remotePort: 11434 }),
    /SSH host/,
  );
});
