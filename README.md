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
(see compose `env_file`); Ollama on the host is reached through
`host.docker.internal` (`OLLAMA_URL`).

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
- `POST /api/pairing/exchange` exchange a one-time pairing code
  `{"code": "...", "client": "akho-chrome-extension"}` for
  `{"token": "...", "workspaceId": "..."}`. The code is generated at
  startup, expires in 10 minutes, allows 5 failed attempts, and is
  written mode 0600 to `$AKHO_DATA_DIR/pairing-code.json` (set
  `AKHO_PAIRING_CODE` to supply your own instead). Wrong, expired, or
  reused codes get `401`.
- `WS /ws?workspace=<id>` envelope protocol, see `contracts/protocol.json`.
  Browsers authenticate with subprotocols `akho.v1` plus
  `akho.bearer.<base64url(token)>`; the server echoes `akho.v1` and
  sends the `akho/hello` envelope with `schemaVersion: 1`. Header auth
  (`Authorization: Bearer` or `x-akho-token`) still works.
  and `contracts/fixtures.json`. Regenerate with `npm run contracts`.

Each workspace runs one engine child process supervised by the server.
Frontend, code editor, and Chrome extension live in their own repos and
connect over this API.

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

Frontend and editor build contexts default to pinned commit SHAs
(frontend `7ea9869`, editor `c9c9276`), never moving branches; update
the pins in `docker-compose.yml` deliberately after those PRs merge.
For local checkouts set `FRONTEND_CONTEXT` and `EDITOR_CONTEXT` to
local paths. Stop with `docker compose down`.
