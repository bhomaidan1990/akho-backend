FROM node:24.24.0-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
ENV CI=true PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src
ARG AKHO_PLUGINS_VERSION=v0.1.0
RUN git clone --quiet --depth 1 --branch $AKHO_PLUGINS_VERSION https://github.com/bhomaidan1990/akho-plugins.git /plugins/akho && python3 /plugins/akho/scripts/validate.py
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --ignore-scripts
COPY . .
RUN npm rebuild @vscode/sqlite3 node-pty esbuild \
 && npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:24.24.0-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ffmpeg ripgrep \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOME=/tmp \
    AKHO_HOST=0.0.0.0 \
    AKHO_PORT=8080 \
    AKHO_DATA_DIR=/data \
    AKHO_WORKSPACES=/workspace \
    AKHO_WORKSPACE_ROOT=/workspace \
    CONTINUE_GLOBAL_DIR=/data/global \
    CONTINUE_USER_DATA_DIR=/data/global \
    AKHO_PLUGINS_DIR=/app/plugins/akho
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/out ./out
COPY --from=build /src/contracts ./contracts
COPY --from=build /plugins/akho ./plugins/akho
RUN mkdir -p /data /workspace && chown -R node:node /data /workspace
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "/app/out/server.cjs"]
