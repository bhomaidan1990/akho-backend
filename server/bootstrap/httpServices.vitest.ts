import { createServer, request } from "node:http";
import { connect } from "node:net";
import { describe, expect, it } from "vitest";

import { createHttpHandler } from "./httpServices";

const TOKEN = "test-token";
const ORIGIN = "http://127.0.0.1:8090";

async function withServer(
  run: (port: number) => Promise<void>,
  overrides: Record<string, unknown> = {},
  depsOverrides: Record<string, unknown> = {},
) {
  const options = {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    allowedOrigins: [ORIGIN],
    allowedHosts: [],
    ...overrides,
    ollamaUrl: (overrides.ollamaUrl as string) ?? "",
    sshConfigPath: "/nonexistent",
  };
  const handler = createHttpHandler({
    options,
    registry: { list: () => [{ id: "ws-1" }] },
    pairing: {
      code: "ABCD2345",
      expiresAt: Date.now() + 60_000,
      attempts: 0,
      used: false,
    },
    clients: new Map(),
    managers: new Map(),
    shellRuns: new Map(),
    terminals: new Map(),
    sshLastResult: new Map(),
    sshTunnels: new Map(),
    toolLogs: [],
    toolLog: () => {},
    toolStatus: () => ({}),
    githubAuth: () => ({ state: "unknown", detail: "" }),
    startIndex: () => {},
    knownSshMachines: () => [],
    saveSshMachine: () => {},
    ollamaParallelFile: "/nonexistent",
    ollamaParallelSettings: () => ({}),
    validateOllamaParallel: (input: never) => input,
    ollamaParallelFor: () => ({}),
    ollamaParallelHealth: async () => ({}),
    ollamaParallelWarning: () => "",
    retireWorkspaces: async () => {},
    ...depsOverrides,
  } as never);
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  options.port = (server.address() as { port: number }).port;
  try {
    await run(options.port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function call(
  port: number,
  {
    method = "GET",
    path,
    headers = {},
    body,
  }: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const bearer = { authorization: `Bearer ${TOKEN}` };

describe("http pipeline", () => {
  it("enforces host authority including port", async () => {
    await withServer(async (port) => {
      expect((await call(port, { path: "/healthz" })).status).toBe(200);
      const wrongPort = await call(port, {
        path: "/healthz",
        headers: { host: `127.0.0.1:${port + 1}` },
      });
      expect(wrongPort.status).toBe(403);
      const wrongHost = await call(port, {
        path: "/healthz",
        headers: { host: `evil.example:${port}` },
      });
      expect(wrongHost.status).toBe(403);
      const noPort = await call(port, {
        path: "/healthz",
        headers: { host: "localhost" },
      });
      expect(noPort.status).toBe(403);
    });
  });

  it("raw HTTP malformed Host authorities are rejected", async () => {
    await withServer(async (port) => {
      const raw = (host: string) =>
        new Promise<string>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => {
            socket.end(
              `GET /healthz HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
            );
          });
          let text = "";
          socket.on("data", (chunk) => (text += chunk));
          socket.on("end", () => resolve(text));
          socket.on("error", reject);
        });
      expect(await raw(`127.0.0.1:${port}`)).toContain("200");
      for (const host of [
        `evil@127.0.0.1:${port}`,
        `127.0.0.1:${port}/path`,
        `127.0.0.1:${port}?x=1`,
        `[::1]:${port + 1}`,
        `127.0.0.1:${port + 1}`,
      ]) {
        const response = await raw(host);
        expect(response, host).toMatch(/HTTP\/1\.1 (400|403)/);
      }
      expect(await raw(`[::1]:${port}`)).toContain("200");
    });
  });

  it("pairing and health exceptions stay narrow", async () => {
    await withServer(async (port) => {
      const browserPairing = await call(port, {
        method: "POST",
        path: "/api/pairing/exchange",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ code: "ABCD2345" }),
      });
      expect(browserPairing.status).toBe(403);
      const wrongCode = await call(port, {
        method: "POST",
        path: "/api/pairing/exchange",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "ZZZZ9999" }),
      });
      expect(wrongCode.status).toBe(401);
      const paired = await call(port, {
        method: "POST",
        path: "/api/pairing/exchange",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "abcd-2345" }),
      });
      expect(paired.status).toBe(200);
      expect(JSON.parse(paired.text).token).toBe(TOKEN);
    });
  });

  it("origin, mutation, and preflight rules", async () => {
    await withServer(async (port) => {
      expect((await call(port, { path: "/api/nope" })).status).toBe(401);
      expect(
        (await call(port, { path: "/api/nope", headers: bearer })).status,
      ).toBe(404);
      expect(
        (
          await call(port, {
            path: "/api/nope",
            headers: { ...bearer, origin: "http://evil.example" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(port, {
            method: "POST",
            path: "/api/nope",
            headers: { "x-akho-token": TOKEN },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(port, {
            method: "POST",
            path: "/api/nope",
            headers: bearer,
            body: "{}",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(port, {
            method: "POST",
            path: "/api/nope",
            headers: { ...bearer, origin: ORIGIN },
            body: "{}",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(port, {
            method: "OPTIONS",
            path: "/api/nope",
            headers: {
              origin: "http://evil.example",
              "access-control-request-method": "POST",
              ...bearer,
            },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(port, {
            method: "OPTIONS",
            path: "/api/nope",
            headers: {
              origin: ORIGIN,
              "access-control-request-method": "POST",
            },
          })
        ).status,
      ).toBe(401);
    });
  });

  it("reverse-proxy authority must be explicit, forwarded host never trusted", async () => {
    await withServer(
      async (port) => {
        const proxied = await call(port, {
          path: "/healthz",
          headers: {
            host: "127.0.0.1:18080",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
          },
        });
        expect(proxied.status).toBe(200);
        const spoofed = await call(port, {
          path: "/healthz",
          headers: {
            host: `evil.example:${port}`,
            "x-forwarded-host": "127.0.0.1:18080",
          },
        });
        expect(spoofed.status).toBe(403);
        const mutation = await call(port, {
          method: "POST",
          path: "/api/nope",
          headers: {
            host: "127.0.0.1:18080",
            "x-forwarded-host": "127.0.0.1:18080",
            origin: "http://evil.example",
            ...bearer,
          },
          body: "{}",
        });
        expect(mutation.status).toBe(403);
      },
      { allowedHosts: ["127.0.0.1:18080"] },
    );
  });
  it("Ollama health and parallel fail closed when legacy is unset, explicit URL works", async () => {
    await withServer(async (port) => {
      for (const path of ["/api/ollama/health", "/api/ollama/parallel?scope=local"]) {
        const res = await call(port, { path, headers: bearer });
        expect(res.status).toBe(404);
        expect(JSON.parse(res.text)).toMatchObject({ ok: false, configured: false, legacy: true, models: [] });
        expect(res.text).toContain("legacy disabled");
      }
      const post = await call(port, {
        method: "POST",
        path: "/api/ollama/parallel",
        headers: { ...bearer, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ scope: "local", parallelSlots: 1 }),
      });
      expect(post.status).toBe(404);
      expect(JSON.parse(post.text).models).toEqual([]);
    });
    const mock = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "legacy-model" }] }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    try {
      const mockPort = (mock.address() as { port: number }).port;
      await withServer(async (port) => {
        const res = await call(port, { path: "/api/ollama/health", headers: bearer });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text)).toMatchObject({ ok: true, configured: true, legacy: true, models: ["legacy-model"] });
      }, { ollamaUrl: `http://127.0.0.1:${mockPort}` });
    } finally {
      mock.closeAllConnections();
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
  });
});

describe("SSH Connect journal and discovery proof #120", () => {
  it("zero SSH models before connect, failed connect journals, connected discovery journals", async () => {
    const logs: string[] = [];
    const machine = {
      host: "127.0.0.1",
      user: "proof",
      sshPort: 1,
      remotePort: 8888,
      provider: "llamarack",
    };
    const tunnels = new Map<string, unknown>();
    await withServer(
      async (port) => {
        const headers = {
          ...bearer,
          origin: ORIGIN,
          "content-type": "application/json",
        };
        const before = JSON.parse(
          (await call(port, { path: "/api/ssh/status", headers })).text,
        );
        expect(before.hosts).toHaveLength(1);
        expect(before.hosts[0].connected).toBe(false);
        expect(before.hosts[0].models).toEqual([]);
        expect(before.hosts[0].modelIdentities).toEqual([]);

        const failed = JSON.parse(
          (
            await call(port, {
              method: "POST",
              path: "/api/ssh/connect",
              headers,
              body: JSON.stringify({ host: machine.host, user: machine.user }),
            })
          ).text,
        );
        expect(failed.connected).toBe(false);
        expect(failed.models).toEqual([]);
        expect(failed.provider).toBe("llamarack");
        expect(
          logs.some((line) =>
            line.startsWith("ssh connect requested host=127.0.0.1"),
          ),
        ).toBe(true);
        expect(
          logs.some((line) =>
            line.startsWith("ssh connect failed host=127.0.0.1"),
          ),
        ).toBe(true);

        tunnels.set("proof@127.0.0.1:1/llamarack:8888", {
          child: { kill: () => {} },
          localPort: 18252,
          models: ["proof-model-ctx32768"],
          modelIdentities: [
            {
              upstreamId: "proof-model-ctx32768",
              displayName: "Proof Model 32K",
            },
          ],
          machine,
        });
        const connected = JSON.parse(
          (
            await call(port, {
              method: "POST",
              path: "/api/ssh/connect",
              headers,
              body: JSON.stringify({ host: machine.host, user: machine.user }),
            })
          ).text,
        );
        expect(connected.connected).toBe(true);
        expect(connected.models).toEqual(["proof-model-ctx32768"]);
        expect(logs).toContain("ssh connect already-connected host=127.0.0.1");
        const after = JSON.parse(
          (await call(port, { path: "/api/ssh/status", headers })).text,
        );
        expect(after.hosts[0].connected).toBe(true);
        expect(after.hosts[0].models).toEqual(["proof-model-ctx32768"]);
      },
      { dataDir: "/tmp" },
      {
        secrets: { env: () => ({}), names: () => [] },
        knownSshMachines: () => [machine],
        sshTunnels: tunnels,
        toolLog: (line: string) => logs.push(line),
      },
    );
  });
});
