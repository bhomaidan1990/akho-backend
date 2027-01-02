FROM node:24.24.0-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv python3-yaml curl make g++ ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
ENV CI=true PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src
ARG AKHO_PLUGINS_VERSION=0.1.1
ARG AKHO_PLUGINS_SHA=d622f671cb8dc0f1d7907bbce912d742c2e11c90
RUN git init --quiet /plugins/akho && git -C /plugins/akho remote add origin https://github.com/bhomaidan1990/akho-plugins.git && git -C /plugins/akho fetch --quiet --depth 1 origin $AKHO_PLUGINS_SHA && git -C /plugins/akho checkout --quiet FETCH_HEAD && test "$(git -C /plugins/akho rev-parse HEAD)" = "$AKHO_PLUGINS_SHA" && AKHO_PLUGINS_VERSION=$AKHO_PLUGINS_VERSION python3 -c "import json,os,sys; v=json.load(open('/plugins/akho/plugin.json'))['version']; r=json.load(open('/plugins/akho/registry.json'))['version']; sys.exit(0 if v==r==os.environ['AKHO_PLUGINS_VERSION'] else 1)" && python3 /plugins/akho/scripts/validate.py
ARG CODE_REVIEW_GRAPH_VERSION=2.4.0.1
ARG GITHUB_MCP_VERSION=2.4.2
RUN python3 -m venv /opt/code-review-graph \
 && /opt/code-review-graph/bin/pip install --no-cache-dir "code-review-graph==$CODE_REVIEW_GRAPH_VERSION" \
 && /opt/code-review-graph/bin/code-review-graph --version
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in amd64) asset=Linux_x86_64; sha=47a084424b711175ab45c596722d8c1c0bbbde0d23002c02702d7fdf1c67da9c;; arm64) asset=Linux_arm64; sha=612118fc5c876ff6fdfee377584f482bdb95f352a502fa5821a72a3ade4b7908;; *) echo "unsupported arch $arch" >&2; exit 1;; esac \
 && curl -fsSL -o /tmp/github-mcp.tar.gz "https://github.com/github/github-mcp-server/releases/download/v$GITHUB_MCP_VERSION/github-mcp-server_$asset.tar.gz" \
 && echo "$sha  /tmp/github-mcp.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/github-mcp.tar.gz -C /usr/local/bin github-mcp-server \
 && /usr/local/bin/github-mcp-server --version
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --ignore-scripts
COPY . .
RUN npm rebuild @vscode/sqlite3 node-pty esbuild \
 && npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:24.24.0-bookworm-slim
ARG AKHO_PLUGINS_VERSION=0.1.1
ARG AKHO_PLUGINS_SHA=d622f671cb8dc0f1d7907bbce912d742c2e11c90
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ffmpeg ripgrep openssh-client python3 \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOME=/tmp \
    AKHO_HOST=0.0.0.0 \
    AKHO_PORT=8080 \
    AKHO_DATA_DIR=/data \
    AKHO_WORKSPACES=/workspace \
    AKHO_HOST_ROOT=/host \
    AKHO_HOST_PATH=/ \
    CONTINUE_GLOBAL_DIR=/data/global \
    CONTINUE_USER_DATA_DIR=/data/global \
    AKHO_PLUGINS_DIR=/app/plugins/akho \
    AKHO_PLUGINS_VERSION=$AKHO_PLUGINS_VERSION \
    AKHO_PLUGINS_SHA=$AKHO_PLUGINS_SHA \
    AKHO_BUNDLED_MCP=1 \
    AKHO_GH_CONFIG_DIR=/akho-home/.config/gh
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/out ./out
COPY --from=build /src/contracts ./contracts
COPY --from=build /plugins/akho ./plugins/akho
COPY --from=build /opt/code-review-graph /opt/code-review-graph
COPY --from=build /usr/local/bin/github-mcp-server /usr/local/bin/github-mcp-server
RUN ln -s /opt/code-review-graph/bin/code-review-graph /usr/local/bin/code-review-graph && code-review-graph --version && github-mcp-server --version
RUN mkdir -p /data /workspace && chown -R node:node /data /workspace
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "/app/out/server.cjs"]
