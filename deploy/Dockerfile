# syntax=docker/dockerfile:1
# The relayer and its agent in one image; the agent is the entry point and runs the relayer as its child.
# Built by compose.yml from the repository root.

FROM node:24-bookworm-slim AS deps
# pnpm fetches @moor/contracts from the pinned moorcash-interface commit.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# Runtime dependencies only. @moor/shielded is a development link to a moorcash-interface checkout that
# the tests alone need.
RUN corepack enable && pnpm install --prod --frozen-lockfile

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# Home of the pause file. It sits on a volume, so a pause outlives a restart of the container.
RUN mkdir -p /var/lib/moor-relayer && chown node:node /var/lib/moor-relayer
USER node
CMD ["node", "--import", "tsx", "src/agent/main.ts"]
