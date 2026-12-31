# syntax=docker/dockerfile:1
# Two images from the repository root. The last one is the relayer and its agent: the agent is the entry point and runs
# the relayer as its child (compose.yml). The one named `solana` is the relayer for Solana (compose.solana.yml).

FROM node:24-bookworm-slim AS deps
# pnpm fetches @moor/contracts from the pinned moorcash-interface commit.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# Runtime dependencies only. @moor/shielded is a link to a moorcash-interface checkout, which only the relayer for Solana
# needs at run time.
RUN corepack enable && pnpm install --prod --frozen-lockfile

# That checkout, at the commit @moor/contracts is pinned to, so that both packages are of one revision.
FROM deps AS interface
WORKDIR /moor-interface
RUN sha=$(node -p "require('/app/package.json').dependencies['@moor/contracts'].match(/#([0-9a-f]{40})/)[1]") \
  && git init -q . \
  && git fetch -q --depth 1 https://github.com/moor-cash/moorcash-interface.git "$sha" \
  && git checkout -q FETCH_HEAD \
  && pnpm install --prod --frozen-lockfile --filter @moor/shielded... \
  && rm -rf .git apps

FROM node:24-bookworm-slim AS service
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# Home of the pause file. It sits on a volume, so a pause outlives a restart of the container.
RUN mkdir -p /var/lib/moor-relayer && chown node:node /var/lib/moor-relayer
USER node

FROM service AS solana
COPY --from=interface /moor-interface /moor-interface
CMD ["node", "--import", "tsx", "src/solana/main.ts"]

FROM service AS relayer
CMD ["node", "--import", "tsx", "src/agent/main.ts"]
