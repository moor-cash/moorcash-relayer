#!/usr/bin/env bash
# Adds the relayer for Moor's pool on Solana to a relayer install.sh set up behind a Cloudflare Tunnel:
#
#   bash /opt/moor-relayer/deploy/add-solana.sh
#
# It is a process of its own with a key of its own, made on this server and never shown. The relayer of the other chains
# keeps its settings and its key. Run again, it only updates both. docs/solana.md has the settings.
set -euo pipefail

DIR=${MOOR_RELAYER_DIR:-/opt/moor-relayer}

# Filled in once the pool on Solana is deployed.
PROGRAM=${MOOR_SOLANA_PROGRAM:-9zNEdxZpHtnZeiQs8RqcN4DGjZmKVthP8kvXYW2pprJq}
POOL=${MOOR_SOLANA_POOL:-DybdQEuY6G7R1P4tE5tmGYinRkjzcUWDzoJvTeRNRjQj}
# The second reads but sends nothing, and Solana's own turns some servers away, so there are two more behind the first.
NODES=https://solana-rpc.publicnode.com,https://solana-rpc.blockreq.com/v1/rpc/public,https://solana.api.pocket.network,https://api.mainnet-beta.solana.com
# The ones above keep about a day of transactions. This one keeps them all.
ARCHIVE=https://xrpc.sh/rpc/solana

say() { printf '%s\n' "$*"; }
die() {
  printf '%s\n' "$*" >&2
  exit 1
}

as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

# new_key: a key as Solana's own tools write it, 64 numbers in JSON: the secret half, then the public one.
new_key() {
  local pem numbers
  pem=$(openssl genpkey -algorithm ed25519)
  numbers=$({
    printf '%s\n' "$pem" | openssl pkey -outform DER | tail -c 32
    printf '%s\n' "$pem" | openssl pkey -pubout -outform DER | tail -c 32
  } | od -An -v -tu1 | tr -s '[:space:]' ',' | sed 's/^,//; s/,$//')
  printf '[%s]\n' "$numbers"
}

main() {
  cd "$DIR/deploy"
  as_root test -f .env || die 'Run install.sh first.'
  as_root git -C "$DIR" pull --ff-only

  local settings
  settings=$(as_root cat .env)
  if grep -q '^COMPOSE_FILE=' <<<"$settings" && ! grep -q '^COMPOSE_FILE=.*solana' <<<"$settings"; then
    die 'This server does not use the Cloudflare Tunnel. docs/solana.md says how to run it there. Nothing was changed.'
  fi

  if ! as_root test -f .env.solana; then
    if [ -z "$PROGRAM" ] || [ -z "$POOL" ]; then
      die 'The pool on Solana is not deployed yet. Nothing was changed.'
    fi
    if as_root test -s secrets/solana.key; then
      say 'Keeping the Solana key that is already here.'
    else
      as_root install -d -m 700 secrets
      as_root install -m 600 /dev/null secrets/solana.key
      new_key | as_root tee secrets/solana.key >/dev/null
      say 'Created a new Solana key on this server.'
    fi
    # The container runs as this user.
    as_root chown 1000:1000 secrets/solana.key
    as_root chmod 600 secrets/solana.key
    as_root install -m 600 /dev/null .env.solana.new
    as_root tee .env.solana.new >/dev/null <<EOF_SETTINGS
# Written by add-solana.sh. Apply a change with: docker compose up -d
SOLANA_RPC_URL=$NODES
SOLANA_ARCHIVE_URL=$ARCHIVE
MOOR_SOLANA_PROGRAM=$PROGRAM
MOOR_SOLANA_POOL=$POOL
EOF_SETTINGS
    as_root mv .env.solana.new .env.solana
  fi
  if ! grep -q '^COMPOSE_FILE=' <<<"$settings"; then
    # From here on both are built and started together, so one that cannot be built must not get this far.
    as_root docker compose -f compose.yml -f compose.solana.yml build solana
    as_root cp -p .env .env.before
    printf '\n%s\n' 'COMPOSE_FILE=compose.yml:compose.solana.yml' | as_root tee -a .env >/dev/null
  fi
  as_root docker compose up -d --build

  local address host
  address=$(as_root docker compose run --rm --no-deps -T solana node --import tsx src/cli/solana-address.ts)
  [[ $address =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || die 'Could not read the wallet address from the key.'
  host=$(sed -n 's#^AGENT_PUBLIC_URL=https://##p' <<<"$settings")
  say ''
  say "Solana wallet: $address"
  say ''
  say 'Next:'
  say '  1. Copy secrets/solana.key to an offline backup.'
  say '  2. Send about 0.5 SOL to the wallet. Until some is there the relayer takes nothing on.'
  say "  3. In the Cloudflare Tunnel, add the hostname solana-$host with the service http://solana:8790."
}

main "$@"
