# The image automation-dispatch/.gitslice/checks.yaml runs in: Node 22 + pnpm
# with dependencies preinstalled in /deps/node_modules. Reused until
# package.json, pnpm-lock.yaml, or pnpm-workspace.yaml changes.
FROM node:22-bookworm

RUN npm install -g pnpm@11.5.0 && rm -rf /root/.npm

ENV HOME=/home/ci
ENV WRANGLER_SEND_METRICS=false
ENV pnpm_config_verify_deps_before_run=false
RUN mkdir -p /home/ci && chmod 1777 /home/ci

WORKDIR /deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store && rm -rf /tmp/pnpm-store
RUN chmod 1777 /deps/node_modules

WORKDIR /workspace
