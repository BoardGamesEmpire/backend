# syntax=docker/dockerfile:1

# One image for every BGE role, and one image for each DataGateway (#593).
# Build from the repository root:
#
#   docker build -t bge .
#   docker build --target boardgamegeek-gateway -t bge-boardgamegeek-gateway .
#   docker build --target igdb-gateway -t bge-igdb-gateway .
#
# Each takes VERSION, the server version it reports and is labelled with (#2076).
# CI passes it. Without it, the build reports a dev version, such as `0.5.1-dev`
# after `0.5.0`, and the label is empty. To build a release from its source:
#
#   docker build --build-arg VERSION=0.5.0 -t bge .
#
# compose.yaml passes it from BGE_BUILD_VERSION.
#
# The BGE image runs one role per container, chosen by BGE_ROLES. How to run
# it, and what each role needs, is in docs/DEPLOYMENT.md. It also carries the
# web client's build, which the api serves (#598).
#
# Building needs network access: to the npm registry, to binaries.prisma.sh for
# Prisma's schema engine (or a PRISMA_ENGINES_MIRROR), to buf.build for the
# gateway protos' dependencies, and to ghcr.io for the web client's image.
#
# Every stage works in /app, the directory the images run from. The images keep
# the workspace's layout, so a bundle runs exactly as it does from a checkout,
# and a path that a build writes into a bundle names the same place at runtime.

# The web client's build (#598): an image that holds only its static files, at
# /web, published from the client repository. Renovate moves the digest when
# the client's `edge` moves (#599). The BGE image records this reference as a
# label, so it names the client it carries.
ARG CLIENT_WEB_IMAGE=ghcr.io/boardgamesempire/bge-client-web:edge@sha256:6073ae4d68d063cbdd3a20b0133cacd8071532b1ff8742adaebc9da244d81972
# The client's image is a single linux/amd64 manifest, and its files are the
# same on every platform, so every build takes that one. Naming the platform
# keeps BuildKit from warning that an arm64 build pulled an amd64 image; it is
# an argument because BuildKit also warns about a constant platform.
ARG CLIENT_WEB_PLATFORM=linux/amd64

# The Node major CI runs (.github/actions/setup-workspace). Renovate moves
# the digest (#599); a new major changes CI and this line together.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node

# Every workspace's package.json at its own path, with the lockfile. Both
# installs need all of them, and copying nothing else into their stages keeps
# the installs cached until a manifest changes.
FROM scratch AS manifests
COPY --parents package.json package-lock.json .npmrc apps/**/package.json libs/**/package.json /

# The production dependencies of every workspace, from the root lockfile, in
# the workspace's layout (#593): one install that all the images share. Its
# install scripts run, so Prisma's schema engine is fetched here, into a cache
# the build stage's install shares.
FROM node AS deps
WORKDIR /app
COPY --from=manifests / ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.cache/prisma \
    npm ci --omit=dev --no-audit --no-fund

# The full install, and the builds. `.env` comes from `.env.example`, as in CI.
# VERSION is declared after the install, so that a new version doesn't run the
# install again: an argument is part of every later RUN's cache key.
FROM node AS build
WORKDIR /app
ENV NX_DAEMON=false \
    NX_NO_CLOUD=true
COPY --from=manifests / ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.cache/prisma \
    npm ci --no-audit --no-fund
COPY . .
ARG VERSION
RUN cp .env.example .env \
 && BGE_BUILD_VERSION="${VERSION}" npx nx run-many -t build --skipSync -p \
      @boardgamesempire/launcher \
      @boardgamesempire/api \
      @boardgamesempire/worker \
      @boardgamesempire/gateway-worker \
      @boardgamesempire/gateway-coordinator \
      @boardgamesempire/boardgamegeek-gateway \
      @boardgamesempire/igdb-gateway

# What every image runs on: the production install and the seven workspace
# packages the bundles load at runtime instead of bundling. Prisma's telemetry
# stays off, as `.env.example` has it: the api runs the Prisma CLI to migrate.
FROM node AS runtime
ENV NODE_ENV=production \
    CHECKPOINT_DISABLE=1
WORKDIR /app
COPY --from=deps /app ./
COPY --from=build /app/libs/gateway/driver/contract/dist libs/gateway/driver/contract/dist
COPY --from=build /app/libs/gateway/pacing/dist libs/gateway/pacing/dist
COPY --from=build /app/libs/plugin/analysis/dist libs/plugin/analysis/dist
COPY --from=build /app/libs/plugin/contract/dist libs/plugin/contract/dist
COPY --from=build /app/libs/plugin/manifest/dist libs/plugin/manifest/dist
COPY --from=build /app/libs/proto/gateway/dist libs/proto/gateway/dist
COPY --from=build /app/libs/storage/contract/dist libs/storage/contract/dist

FROM runtime AS boardgamegeek-gateway
COPY --from=build /app/apps/boardgamegeek-gateway/dist apps/boardgamegeek-gateway/dist
RUN --mount=type=bind,source=libs/scripts/src,target=/tmp/bge-scripts \
    node /tmp/bge-scripts/bin/check-bundle-externals.js apps/boardgamegeek-gateway/dist/main.js
ARG REVISION
ARG VERSION
ARG CREATED
LABEL org.opencontainers.image.source="https://github.com/BoardGamesEmpire/backend" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${CREATED}"
USER node
CMD ["node", "apps/boardgamegeek-gateway/dist/main.js"]

FROM runtime AS igdb-gateway
COPY --from=build /app/apps/igdb-gateway/dist apps/igdb-gateway/dist
RUN --mount=type=bind,source=libs/scripts/src,target=/tmp/bge-scripts \
    node /tmp/bge-scripts/bin/check-bundle-externals.js apps/igdb-gateway/dist/main.js
ARG REVISION
ARG VERSION
ARG CREATED
LABEL org.opencontainers.image.source="https://github.com/BoardGamesEmpire/backend" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${CREATED}"
USER node
CMD ["node", "apps/igdb-gateway/dist/main.js"]

# The web client's files, for the BGE image only: the gateways don't serve it.
FROM --platform=${CLIENT_WEB_PLATFORM} ${CLIENT_WEB_IMAGE} AS client-web

# The BGE image, and the default target. The launcher reads BGE_ROLES and runs
# that role's bundle in its own process, so the role's signal handlers are the
# process's. The media and plugin roots are created for the image's user, so a
# volume mounted on either starts out writable by it; storage refuses to boot
# without its root, rather than writing to a directory nobody provisioned.
# The web client goes beside the api's bundle, where the api looks for it.
#
# The launcher runs with `--disable-sigusr1`: SIGUSR1 would otherwise open
# Node's inspector in the server's process, and any process running as the
# same user, a plugin's separate process among them, can send it (#197). The
# coordinator's plugin child bundle ships in its dist, beside its own.
FROM runtime AS bge
COPY --from=build /app/apps/launcher/dist apps/launcher/dist
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=client-web /web apps/api/dist/web
COPY --from=build /app/apps/worker/dist apps/worker/dist
COPY --from=build /app/apps/gateway-worker/dist apps/gateway-worker/dist
COPY --from=build /app/apps/gateway-coordinator/dist apps/gateway-coordinator/dist
RUN --mount=type=bind,source=libs/scripts/src,target=/tmp/bge-scripts \
    node /tmp/bge-scripts/bin/check-bundle-externals.js \
      apps/api/dist/main.js \
      apps/worker/dist/main.js \
      apps/gateway-worker/dist/main.js \
      apps/gateway-coordinator/dist/main.js \
 && mkdir -p /var/lib/bge/media /var/lib/bge/plugins \
 && chown node:node /var/lib/bge/media /var/lib/bge/plugins
ARG REVISION
ARG VERSION
ARG CREATED
ARG CLIENT_WEB_IMAGE
LABEL org.opencontainers.image.source="https://github.com/BoardGamesEmpire/backend" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.created="${CREATED}" \
      io.github.boardgamesempire.web.image="${CLIENT_WEB_IMAGE}"
USER node
CMD ["node", "--disable-sigusr1", "apps/launcher/dist/main.js"]
