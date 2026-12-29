# akho-backend

Backend for Akho: agent core, host services, HTTP and WebSocket transport.
Split from bhomaidan1990/akho with history preserved. No shared package,
no Electron, no computer control, no LSP.

## Run with Docker

```bash
AKHO_TOKEN=change-me WORKSPACE_DIR=/path/to/workspace docker compose up --build
curl http://127.0.0.1:8080/healthz
curl -H "Authorization: Bearer change-me" http://127.0.0.1:8080/api/workspaces
```

The backend binds localhost by default in compose. Workspace access is
equivalent to shell access: never expose it publicly without auth and TLS.
Provider keys come from environment variables or a local `.env` file
(see compose `env_file`). `OLLAMA_URL` is the backend's model endpoint and
is honored by the Ollama provider. On Linux, Compose maps
`host.docker.internal` to the host gateway. Keep Ollama bound only to that
gateway address (not `0.0.0.0`) and restrict TCP/11434 to the Compose
network subnet. To inspect the values, run `docker network inspect
<compose-network>` and `docker compose exec backend getent hosts
host.docker.internal`. Configure the Ollama service's `OLLAMA_HOST` as
`<host-gateway-ip>:11434`, then add a host firewall allow rule for
`<compose-subnet>` to `<host-gateway-ip>:11434` and deny other inbound
sources. These are operator-run host changes; Akho never changes the host
Ollama or firewall configuration. Set `OLLAMA_URL=http://host.docker.internal:11434`
in `.env`.

## Run locally

```bash
npm ci
npm run build
AKHO_TOKEN=change-me AKHO_WORKSPACES=/path/to/workspace npm start
```

Without `AKHO_TOKEN`, a token is generated at `$AKHO_DATA_DIR/token`.

## API

- `GET /healthz` health, no auth
- `GET /api/workspaces` list registered workspaces, auth required
- `POST /api/workspaces` register `{"path": "..."}` under `AKHO_WORKSPACE_ROOT`
- `GET /api/workspaces/:id/files?path=.` list workspace files
- `GET|PUT /api/workspaces/:id/file?path=rel/path` read or write a text file
- `PATCH /api/workspaces/:id/file?path=old` rename to `{"newPath": "new"}`
  (no overwrite), `DELETE` the same URL deletes the file. Both go
  through the workspace filesystem policy.
- `GET /api/workspaces/:id/binary?path=rel/path` image (png, jpg, gif,
  webp) or PDF bytes as `{contentType, size, base64}`, 16 MiB cap,
  extension and magic bytes must agree.
- `POST /api/workspaces/:id/git` git panel request (`state`, `diff`,
  `commitDiff`, `stage`, `unstage`, `stageHunk`, `unstageHunk`,
  `commit`, `switchBranch`). Destructive and network actions
  (discard, delete untracked, fetch, pull, push, stash) return `501`
  with a capability error: they need native confirmation and a
  credential channel the HTTP API does not have.
- `POST /api/workspaces/:id/shell/argv` start an argv shell run
  (`{executable, args, cwd?, timeoutMs?}`), returns `202 {runId}`;
  `GET /api/workspaces/:id/shell/:runId` polls the outcome,
  `POST /api/workspaces/:id/shell/cancel` cancels by `runId`.
  Destructive argv is denied and `POST .../shell/raw` returns `501`:
  raw shell needs per-run native confirmation.
- `GET /api/ollama/health` authenticated connectivity diagnostic. It
  requests `/api/tags` from the configured `OLLAMA_URL` and reports
  reachability and model count (503 when unreachable).
- `GET /api/capabilities` capability contract for panels, including
  deferred git, shell, and SSH items with reasons.
  `GET /api/ssh/status` reports SSH as unavailable and
  `POST /api/ssh/connect` returns `501`: SSH tunnels stay host-side,
  the backend holds no user SSH keys or agent.
- `POST /api/pairing/exchange` exchange a one-time pairing code
  `{"code": "...", "client": "akho-chrome-extension"}` for
  `{"token": "...", "workspaceId": "..."}`. The code is generated at
  startup, expires in 10 minutes, allows 5 failed attempts, and is
  written mode 0600 to `$AKHO_DATA_DIR/pairing-code.json` (set
  `AKHO_PAIRING_CODE` to supply your own instead). Wrong, expired, or
  reused codes get `401`.
- `WS /ws?workspace=<id>` envelope protocol, see `contracts/protocol.json`.
  Browser traffic must pass through a trusted reverse proxy that injects
  `Authorization: Bearer` server-side; browser JavaScript must not hold or
  send the backend token. The server validates WebSocket `Origin` against
  `AKHO_ALLOWED_ORIGINS` (default: `http://127.0.0.1:8090` and
  `http://127.0.0.1:8091`). Origin-less native clients must authenticate
  with an explicit `Authorization: Bearer` header; bearer credentials in
  WebSocket subprotocols are rejected. The server echoes `akho.v1` and
  sends the `akho/hello` envelope with `schemaVersion: 1`. HTTP state-changing
  requests require an allowlisted Origin; origin-less native requests must
  use the bearer Authorization header. `GET` endpoints are read-only.
  and `contracts/fixtures.json`. Regenerate with `npm run contracts`.

Each workspace runs one engine child process supervised by the server.
Frontend, code editor, and Chrome extension live in their own repos and
connect over this API.

## Plugins

MCP integrations use Agent Plugins 1.1.0: root `plugin.json`, root `mcp.json`, and `skills/<name>/SKILL.md` where applicable. Backend settings belong under `com.akho.backend`; credentials stay in the secret store. Docker consumes akho-plugins 0.1.1 pinned by commit SHA (`455e63d`) and installs its 17 skills at startup. Hooks in the package are not executed by default.

## Test

```bash
npx tsc -p . --noEmit
npm run build
npm run test:server
npm run vitest
npm test
npm run test:host
```

## Full stack with Docker Compose

Compose builds backend, frontend, and code editor, plus a gateway on
`http://127.0.0.1:8090` (editor at `/`, chat embedded from `/chat/`,
API and WebSocket proxied with the token injected server-side).

```bash
WORKSPACE_DIR=/path/to/workspace docker compose up --build
```

Cross-repo pins live in `integration.json`: frontend, editor, plugins,
and Chrome extension commit SHAs plus the gateway image digest, never
moving branches. Compose build contexts must match the manifest;
`node scripts/integration-smoke.mjs --dry-run` checks that offline,
`--verify-remote` checks every pinned SHA exists on GitHub, and the
no-argument form smokes a running stack through the gateway. The
Integration workflow runs all three plus plugin validation and the
extension tests at their pins. Update `integration.json` and
`docker-compose.yml` together, deliberately, after those PRs merge.
For local checkouts set `FRONTEND_CONTEXT` and `EDITOR_CONTEXT` to
local paths. Stop with `docker compose down`.
