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
Provider keys entered in Settings go to the backend secret store
(encrypted at rest, injected into engine processes, never returned by the
API). The default local inference route is LlamaRack/llama.cpp
discovery. Set `AKHO_LLAMARACK_URL` to point the default LlamaRack
route at a specific endpoint; its key comes from the
`LLAMARACK_INFERENCE_API_KEY` secret reference, never config text.
Ollama is legacy explicit only: set `AKHO_LEGACY_OLLAMA=1` with
`OLLAMA_URL` in the compose `.env` file, or configure an Ollama provider
in Settings to use it; an env Ollama URL without the flag is ignored, no Ollama
route is injected by default and no default Ollama endpoint is assumed. Compose mounts the host filesystem at `/host`
(`AKHO_HOST_MOUNT`, default `/`) and the SSH config read-only. Warning:
opening a folder makes it writable by the agent wherever your OS user
permissions allow, including system folders and SSH keys under your home.
Only open folders you trust the agent to modify. Set
`AKHO_HOST_MOUNT=/some/folder` to narrow the mount.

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
- `GET /api/folders?path=/absolute/host/path` browse all host files and folders under the mounted host root, auth and allowed origin required
- `POST /api/workspaces` register `{"path": "/absolute/host/path"}`; the registry maps the host path to its container mount path and stores `hostPath`
- `GET /api/capabilities` includes `localInference` `{provider, apiBase, inferenceUrl, configured, hasKey, secretName, secretRef}` for the backend-reachable LlamaRack default from `AKHO_LLAMARACK_URL`; the secret value is never returned. Local LlamaRack/llama.cpp settings forms may send a host loopback endpoint or empty models: the backend resolves them to that endpoint, `AUTODETECT` discovery, and the `LLAMARACK_INFERENCE_API_KEY` secret reference when provisioned. An old generic `openai` entry on the local LlamaRack/llama.cpp loopback ports (8888/8080) migrates to the same single local identity, with its old name kept only as a legacy selection alias. SSH tunnel loopback endpoints are not rewritten.
- `GET /api/ollama/health` legacy explicit Ollama only: without `AKHO_LEGACY_OLLAMA=1` plus `OLLAMA_URL` it returns 404 `configured: false` and probes nothing; with both set it reports live model names, no hardcoded models
- `GET /api/ssh/status` one entry per device from the mounted SSH config and saved devices, each with `connected`, `state`, `models`, and `modelIdentities`; disconnected hosts publish no models. `POST /api/ssh/connect` with `{"host": "name"}` tunnels the remote inference loopback only on explicit request and returns the same state, models, and meaningful replica identities. Every connect attempt that reaches the backend is journaled once, persisted to `ssh-journal.log` in the data directory, and returned by `GET /api/logs`, including rejected auth, origin, method, unknown `/api/ssh/*` routes, rejected preflight, and invalid requests. Routine allowed preflight and unchanged status polling are not journaled. `GET /api/logs` returns `{logs}` as one chronological, redacted string bounded to 500 lines and 262144 characters, with adjacent identical records collapsed to one record carrying a repeat count and first and last timestamps. Session debug records summarize tool lists as count and hash and budgets as distinct context tokens, never the full lists. Trailing-slash variants of the status and connect paths are accepted, and allowed-origin preflight is answered so the gateway path `POST /api/ssh/connect` on `localhost:8090` is reachable from the frontend and editor bridge. Status hosts and connect responses carry `id`, `label`, `displayName`, `detail`, `models`, `modelIdentities`, and a `modelInfo` map keyed by model id with meaningful replica display names; connect responses also carry the current `hosts` snapshot. Provider defaults to `llamarack` (remote port 8888, discovery `/v1/models`); generic `openai` forms migrate to `llamarack`, pass `provider` (`llamarack`, `llama.cpp`, or legacy `ollama`) and `remotePort` explicitly for other endpoints, or set `AKHO_SSH_INFERENCE_PROVIDER` / `AKHO_SSH_INFERENCE_PORT`. Saved legacy Ollama devices keep their explicit provider and port.
- `GET|POST|DELETE /api/secrets` provider secret names only on read; values are AES-256-GCM encrypted at rest in the data volume and injected into engine processes, never returned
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
- `GET /api/ollama/health` authenticated legacy diagnostic. It
  requests `/api/tags` only from an explicitly configured `OLLAMA_URL`
  gated by `AKHO_LEGACY_OLLAMA=1`
  and reports reachability and model count (503 when that explicit
  endpoint is unreachable, 200 with `configured: false` when unset).
  `GET|POST /api/ollama/parallel` likewise probes only explicit Ollama
  scopes; local unset and non-Ollama SSH scopes report
  `configured: false` without probing.
- `GET /api/capabilities` capability contract for panels, including
  deferred git, shell, and SSH items with reasons.
  SSH status and connect paths are reported under `ssh` with
  `statusPath`, `connectPath`, `connectMethod`, and `journalPath`.
- `POST /api/pairing/exchange` exchange a one-time pairing code
  `{"code": "...", "client": "akho-chrome-extension"}` for
  `{"token": "...", "workspaceId": "..."}`. The code is generated at
  startup, expires in 10 minutes, allows 5 failed attempts, and is
  written mode 0600 to `$AKHO_DATA_DIR/pairing-code.json` (set
  `AKHO_PAIRING_CODE` to supply your own instead). The exchange is
  origin-less native-client-only because it returns a bearer credential;
  browser origins are rejected. Wrong, expired, or reused codes get `401`.
- `WS /ws?workspace=<id>` envelope protocol, see `contracts/protocol.json`.
  Browser traffic must pass through a trusted reverse proxy that injects
  `Authorization: Bearer` server-side, or a paired browser client that
  cannot set headers may authenticate with subprotocols `akho.v1` and
  `akho.bearer.<base64url-token>`. The server never echoes the bearer
  subprotocol. The server validates WebSocket `Origin` against
  `AKHO_ALLOWED_ORIGINS` (default: `http://127.0.0.1:8090` and
  `http://127.0.0.1:8091`). Origin-less native clients must authenticate
  with an explicit `Authorization: Bearer` header or the same bearer
  subprotocol. The server echoes `akho.v1` and
  sends the `akho/hello` envelope with `schemaVersion: 1`. HTTP state-changing
  requests require an allowlisted Origin; origin-less native requests must
  use the bearer Authorization header. `GET` endpoints are read-only.
  and `contracts/fixtures.json`. Regenerate with `npm run contracts`.

Each workspace runs one engine child process supervised by the server.
Frontend, code editor, and Chrome extension live in their own repos and
connect over this API.

## Plan and fleet contract

Plan and Agent modes both run automatic read-only fleet delegation for complex independent subtasks, with no Resume click. Chat and background modes do not start automatic delegation. Active tools derive from central tool settings: configured tools plus advertised tools, filtered by `toolAuthorization.effectiveTools` when present. An explicit empty `effectiveTools` list deactivates every tool and fails closed, so clients must send the real active list, not an empty placeholder. When Plan advertises no native `create_plan` tool but central settings keep it active, the backend injects the native tool at any context size and forces a tool call until a valid plan exists. Automatic delegation runs once per session turn, including concurrent or sequential retries without persisted evidence. Blocked or failed worker evidence stays blocked or failed, never completed.

## Plugins

MCP integrations use Agent Plugins 1.1.0: root `plugin.json`, root `mcp.json`, and `skills/<name>/SKILL.md` where applicable. Backend settings belong under `com.akho.backend`; credentials stay in the secret store. Docker consumes akho-plugins 0.1.1 pinned by commit SHA (`455e63d`) and installs its 17 skills at startup. Hooks in the package are not executed by default. Skills live only in akho-plugins: this repo carries no fixture or demo skills, tests generate temporary skills at runtime or read akho-plugins through `AKHO_PLUGINS_DIR`.

## Test

```bash
npx tsc -p . --noEmit
npm run build
npm run test:server
npm run vitest
npm test
npm run test:host
```

## Full Akho stack

The multi-component deployment, component pins, browser gateway, and full-stack smoke tests are owned by [`akho`](https://github.com/bhomaidan1990/akho), branch `test`. This repository's `docker-compose.yml` intentionally runs only the backend; it does not duplicate frontend, editor, or gateway version pins.

## Architecture

Modular monolith, phased migration tracked in umbrella issue #65.
Bootstrap and transport live in `server/`, agent, capability, context,
orchestration, and workspace modules in `modules/`, engine runtime in
`runtime/`, infrastructure in `infrastructure/`. Dependency boundaries
and ownership are in AGENTS.md. `npm run check:architecture` enforces
the mechanical rules in CI. Legacy Continue areas stay until an audit
proves removal safe, see issue #80.
