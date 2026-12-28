# Hardened Ignis image.
# - Base pinned by digest: node:22.23.5-alpine3.25
#   sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
# - Obsidian is downloaded and verified at build time, never at startup.
# - The runtime stage installs only the server's production lockfile (apps/ignis-server/runtime).
# - The final image runs as the unprivileged `node` user (1000:1000) and needs no root at startup,
#   so it works with a read-only root filesystem and all capabilities dropped.
# Build from the repo root: docker build -f apps/ignis-server/Dockerfile .

ARG NODE_IMAGE=node:22.23.5-alpine3.25@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

# ---- build: shim, UI, bundled Obsidian plugins, and the verified Obsidian app ----
FROM ${NODE_IMAGE} AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/services/package.json ./packages/services/
COPY packages/shim/package.json ./packages/shim/
COPY packages/ui/package.json ./packages/ui/
COPY packages/bridge/package.json ./packages/bridge/
COPY packages/server-core/package.json ./packages/server-core/
COPY apps/ignis-server/package.json ./apps/ignis-server/

RUN npm ci --ignore-scripts --no-audit --no-fund

COPY build.js ./
COPY packages/ ./packages/
COPY apps/ignis-server/ ./apps/ignis-server/

ARG IGNIS_BUILD
RUN IGNIS_BUILD=${IGNIS_BUILD} npm run build

# Obsidian 1.15.1 app bundle (obsidian-1.15.1.asar.gz).
# SHA-256 source, official obsidianmd channels only:
#   1. GitHub release asset digest for obsidianmd/obsidian-releases tag v1.15.1
#      (https://api.github.com/repos/obsidianmd/obsidian-releases/releases/tags/v1.15.1).
#   2. obsidianmd/obsidian-releases desktop-releases.json at commit
#      6ccc67474a7817829002c327848af92e8102d782 ("Update public to v1.15.1"),
#      "hash": "P2gIwUIEBjNJ1aelm58vY3lYBj+oXu6+dn4T4G0xTA8=" (base64 of the same digest).
# Both agree. fetch-obsidian.mjs exits non-zero on any mismatch, which fails the build.
ARG OBSIDIAN_VERSION=1.15.1
ARG OBSIDIAN_SHA256=3f6808c14204063349d5a7a59b9f2f637958063fa85eeebe767e13e06d314c0f
RUN node apps/ignis-server/scripts/fetch-obsidian.mjs \
  "${OBSIDIAN_VERSION}" "${OBSIDIAN_SHA256}" /out/obsidian-app

# ---- deps: server-only production install ----
FROM ${NODE_IMAGE} AS deps

WORKDIR /runtime
COPY apps/ignis-server/runtime/package.json apps/ignis-server/runtime/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ----
FROM ${NODE_IMAGE}

ARG OBSIDIAN_VERSION=1.15.1
ARG OBSIDIAN_SHA256=3f6808c14204063349d5a7a59b9f2f637958063fa85eeebe767e13e06d314c0f
LABEL com.thiefling.ignis.obsidian-version="${OBSIDIAN_VERSION}" \
  com.thiefling.ignis.obsidian-sha256="${OBSIDIAN_SHA256}"

# Patch base OS packages with published fixes (busybox CVE-2026-124747 in 1.38.0-r9, fixed in -r12),
# then drop what the server does not need: wget (the HEALTHCHECK uses node) and the package managers.
# The server needs node only.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client \
  && rm -f /usr/bin/wget \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
  && mkdir -p /vaults /app/data \
  && chown node:node /vaults /app/data

WORKDIR /app

COPY --from=deps /runtime/node_modules ./node_modules
COPY packages/server-core/package.json ./node_modules/@ignis/server-core/package.json
COPY packages/server-core/src/ ./node_modules/@ignis/server-core/src/

COPY apps/ignis-server/server/ ./apps/ignis-server/server/
COPY apps/ignis-server/scripts/healthcheck.js ./apps/ignis-server/scripts/healthcheck.js
COPY images/ ./images/

COPY --from=build /app/packages/shim/dist/shim-loader.js ./packages/shim/dist/shim-loader.js
COPY --from=build /app/packages/ui/dist/ignis-ui.js ./packages/ui/dist/ignis-ui.js
COPY --from=build /app/apps/ignis-server/server/build-info.json ./apps/ignis-server/server/build-info.json
COPY --from=build /app/apps/ignis-server/server/plugins/headless-sync/obsidian/dist/ ./apps/ignis-server/server/plugins/headless-sync/obsidian/dist/
COPY --from=build /out/obsidian-app/ ./obsidian-app/

RUN find /app/apps /app/node_modules/@ignis -name '*.test.*' -delete

ENV NODE_ENV=production \
  PORT=8080 \
  VAULT_ROOT=/vaults \
  DATA_ROOT=/app/data \
  OBSIDIAN_ASSETS_PATH=/app/obsidian-app

USER node

EXPOSE 8080

VOLUME ["/vaults", "/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "/app/apps/ignis-server/scripts/healthcheck.js"]

ENTRYPOINT ["node", "/app/apps/ignis-server/server/index.js"]
