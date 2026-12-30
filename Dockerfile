FROM node:24.24.0-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
ENV CI=true PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src
ARG AKHO_PLUGINS_VERSION=0.1.1
ARG AKHO_PLUGINS_SHA=455e63da2443849fd49534bededbeaf64a18641a
RUN git init --quiet /plugins/akho && git -C /plugins/akho remote add origin https://github.com/bhomaidan1990/akho-plugins.git && git -C /plugins/akho fetch --quiet --depth 1 origin $AKHO_PLUGINS_SHA && git -C /plugins/akho checkout --quiet FETCH_HEAD && test "$(git -C /plugins/akho rev-parse HEAD)" = "$AKHO_PLUGINS_SHA" && AKHO_PLUGINS_VERSION=$AKHO_PLUGINS_VERSION python3 -c "import json,os,sys; v=json.load(open('/plugins/akho/plugin.json'))['version']; r=json.load(open('/plugins/akho/registry.json'))['version']; sys.exit(0 if v==r==os.environ['AKHO_PLUGINS_VERSION'] else 1)" && python3 /plugins/akho/scripts/validate.py
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --ignore-scripts
COPY . .
RUN npm rebuild @vscode/sqlite3 node-pty esbuild \
 && npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:24.24.0-bookworm-slim
ARG AKHO_PLUGINS_VERSION=0.1.1
ARG AKHO_PLUGINS_SHA=455e63da2443849fd49534bededbeaf64a18641a
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ffmpeg ripgrep openssh-client \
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
    AKHO_PLUGINS_SHA=$AKHO_PLUGINS_SHA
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
