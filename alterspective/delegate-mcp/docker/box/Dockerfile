# syntax=docker/dockerfile:1.7
# FEAT-OCD-001 T1.2: the delegate box. Builds OUR fork of OpenCode (with the
# OPENCODE_MCP_ALLOW patch, packages/opencode/src/mcp/allowlist.ts) from this checkout.
# Build context = repo root (see docker/compose.yaml); ignore rules: Dockerfile.dockerignore.

# ---- stage 1: compile a linux-x64 single binary from the fork source ----
# Bun version must match root package.json "packageManager" (packages/script checks ^version).
# Base images are pinned by version and digest (review C-9); resolved 2026-10-01 with
# `docker buildx imagetools inspect <image>:<tag>` (multi-arch index digests).
# Bun 1.4.4 resolved 2026-12-13 the same way: the root moved to bun@1.4.4 and 1.3.14 refused its
# lockfile ("lockfile had changes, but lockfile is frozen").
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS build
WORKDIR /src
COPY . .
# --ignore-scripts: skips husky (needs .git) and electron downloads; the compiled
# binary does not need them. fix-node-pty only chmods a macOS helper.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts
# Script (packages/script) reads the channel from git unless OPENCODE_CHANNEL is set,
# so no .git is needed in the context. The version is stamped by the bridge.
ARG OPENCODE_VERSION=0.0.0-alterspective-local
ENV OPENCODE_CHANNEL=alterspective \
    OPENCODE_VERSION=${OPENCODE_VERSION}
# build.ts runs a --version smoke test of the produced binary before it returns.
RUN bun run --cwd packages/cli script/build.ts --single --skip-web-ui --skip-install \
    && if [ -x packages/cli/dist/cli-linux-x64/bin/opencode ] && [ ! -x packages/cli/dist/opencode-linux-x64/bin/opencode ]; then \
         mkdir -p packages/cli/dist/opencode-linux-x64/bin && cp packages/cli/dist/cli-linux-x64/bin/opencode packages/cli/dist/opencode-linux-x64/bin/opencode; \
       fi \
    && test -x packages/cli/dist/opencode-linux-x64/bin/opencode

# ---- stage 2: the runtime box ----
FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
RUN apt-get update \
    && apt-get install -y --no-install-recommends git curl ca-certificates python3 python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/*
# pnpm for pnpm repositories (#167). Pinned; installed at build time, when the build has a network.
# In the box it reads through npm-cache (pnpm_config_registry; pnpm 11 ignores npm_config_*). A repo that pins another pnpm in
# `packageManager` gets that version through the same cache. Bump the version on purpose only.
RUN npm install -g --no-audit --no-fund pnpm@11.28.2 \
    && pnpm --version
# Root-owned, not writable by the agent user (review N1).
COPY --from=build --chown=root:root --chmod=0755 /src/packages/cli/dist/opencode-linux-x64/bin/opencode /usr/local/bin/opencode
COPY --from=build --chown=root:root --chmod=0755 /usr/local/bin/bun /usr/local/bin/bun
RUN useradd -m -u 10001 -s /bin/bash agent \
    && mkdir -p /data /sessions /handoff/in /handoff/out /profile \
    && chown agent:agent /data /sessions /handoff/out \
    && git config --system safe.directory '*' \
    && git config --system init.defaultBranch main \
    && git config --system user.name "OpenCode Delegate (Synapse)" \
    && git config --system user.email "opencode-delegate@users.noreply.github.com" \
    && git config --system filter.box-npm-registry.clean 'sed -e s#http://npm-cache:4873/#https://registry.npmjs.org/#g' \
    && git config --system filter.box-yarn-registry.clean 'sed -e s#http://npm-cache:4873/#https://registry.yarnpkg.com/#g' \
    && printf '%s\n' \
        'package-lock.json filter=box-npm-registry' \
        'npm-shrinkwrap.json filter=box-npm-registry' \
        'pnpm-lock.yaml filter=box-npm-registry' \
        'bun.lock filter=box-npm-registry' \
        'yarn.lock filter=box-yarn-registry' \
        > /etc/gitattributes \
    && opencode --version
# #162: npm and Yarn 1 write the cache address (http://npm-cache:4873) into lockfiles, and a build
# outside the box cannot reach it. The clean filters above run at `git add`: the commit gets the
# public registry, the working copy keeps the cache address, so installs in the box still work.
# /etc/gitattributes is git's system attributes file (root-owned; a repo's own .gitattributes can override it).
ARG OPENCODE_VERSION=0.0.0-alterspective-local
LABEL org.opencontainers.image.title="opencode-delegate-box" \
      org.opencontainers.image.version="${OPENCODE_VERSION}" \
      com.alterspective.feature="FEAT-OCD-001"
USER agent
WORKDIR /sessions
EXPOSE 4096
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
    CMD curl -fsS -u "opencode:${OPENCODE_SERVER_PASSWORD:-}" http://127.0.0.1:4096/api/info >/dev/null || curl -fsS http://127.0.0.1:4096/global/health >/dev/null || exit 1
CMD ["opencode", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
