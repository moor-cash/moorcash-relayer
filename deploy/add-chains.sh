#!/usr/bin/env bash
# Adds the other chains Moor runs on to a relayer install.sh set up:
#
#   bash /opt/moor-relayer/deploy/add-chains.sh            every chain whose relay router is deployed
#   bash /opt/moor-relayer/deploy/add-chains.sh base bnb   only these
#
# A chain that is already in .env is left as it is, and so is the wallet's key. The same wallet sends on every chain and
# needs the chain's own coin for gas on each; until it has some, the relayer answers for that chain that it is not ready.
set -euo pipefail

DIR=${MOOR_RELAYER_DIR:-/opt/moor-relayer}

# name, chain id, Pool, relay router, RPC endpoints, then in wei: lowest fee, highest fee, highest gas price, least balance
CHAINS='
ethereum 1 0x00000000B80ef2C89c470a743E8A7E9e1216DAbe 0xd9B039C10d09a325367621B3796e498e31Ff3baa https://ethereum-rpc.publicnode.com,https://eth.api.pocket.network 10000000000000 60000000000000000 20000000000 2000000000000000
base 8453 0x00000000F1B3e335043A20F6647F4f3D51F4979D 0xc09aee350BD982677A842C0c2D6B22BFc290A17E https://base-rpc.publicnode.com,https://mainnet.base.org 5000000000000 1000000000000000 300000000 200000000000000
bnb 56 0x00000000F4CdA3678E4D463cC4173965233A6073 0xD2eC375C6737FFEe2bDDC7f2654FF67ABaCC5D9b https://bsc-rpc.publicnode.com,https://bsc-dataseed.bnbchain.org 50000000000000 5000000000000000 1500000000 1000000000000000
'

say() { printf '%s\n' "$*"; }
die() {
  printf '%s\n' "$*" >&2
  exit 1
}

as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

# is_deployed RPC ADDRESS: whether the address holds a contract. The router's address comes from its code and settings,
# so a contract there is the router.
is_deployed() {
  curl -fsS -m 15 -H 'content-type: application/json' "$1" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getCode\",\"params\":[\"$2\",\"latest\"]}" |
    grep -q '"result": *"0x[0-9a-fA-F]'
}

main() {
  cd "$DIR/deploy"
  as_root test -f .env || die 'Run install.sh first.'
  as_root git -C "$DIR" pull --ff-only

  local wanted=" $* " settings listed added=''
  settings=$(as_root cat .env)
  listed=$(sed -n 's/^RELAYER_CHAINS=//p' <<<"$settings")
  [ -n "$listed" ] || die '.env has no RELAYER_CHAINS line; nothing was changed.'

  local name id pool router rpcs min max gas floor
  while read -r name id pool router rpcs min max gas floor; do
    [ -n "$name" ] || continue
    if [ $# -gt 0 ] && [[ $wanted != *" $name "* ]]; then continue; fi
    if [[ ",${listed// /}," == *",$id,"* ]]; then
      say "$name: already there"
    elif ! is_deployed "${rpcs%%,*}" "$router"; then
      say "$name: its relay router is not deployed yet, left out"
    else
      listed=$listed,$id
      added="$added $name"
      settings="$settings

# $name
RELAYER_${id}_RPC_URL=$rpcs
RELAYER_${id}_POOLS=$pool
RELAYER_${id}_ROUTER=$router
RELAYER_${id}_FEE=$min
RELAYER_${id}_FEE_MIN=$min
RELAYER_${id}_FEE_MAX=$max
RELAYER_${id}_MAX_GAS_PRICE=$gas
RELAYER_${id}_MIN_BALANCE=$floor"
      say "$name: added"
    fi
  done <<<"$CHAINS"
  [ -n "$added" ] || die 'Nothing to add.'
  settings=$(sed "s/^RELAYER_CHAINS=.*/RELAYER_CHAINS=$listed/" <<<"$settings")

  # Written beside the old file and swapped in whole, so a run cut short leaves a relayer that still starts.
  as_root cp -p .env .env.before
  as_root install -m 600 /dev/null .env.new
  printf '%s\n' "$settings" | as_root tee .env.new >/dev/null
  as_root mv .env.new .env
  as_root docker compose up -d --build

  say ''
  say "Added:$added. The settings from before are in $DIR/deploy/.env.before."
  say "Send gas money to $(sed -n 's/^AGENT_RELAYER_ADDRESS=//p' <<<"$settings") on each of them: ETH, or BNB on bnb."
}

main "$@"
