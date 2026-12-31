#!/usr/bin/env bash
# Runs deploy/install.sh for real, for one of the ways requests can reach the relayer, and checks what it set up:
#
#   bash test/install.sh cloudflare|caddy|own
#
# It needs Linux, Docker and root, takes ports 80, 443 and 9090, and removes everything it made. CI runs all three.
set -euo pipefail

WAY=${1:?cloudflare, caddy or own}
HOST=relay.localhost
PORT=9090
# An address of this machine that nothing else uses, so that finding it in a log means a visitor was logged.
VISITOR=127.0.0.77

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
DIR=$WORK/moor-relayer

compose() { (cd "$DIR/deploy" && sudo docker compose "$@"); }
fail() {
  printf 'FAILED: %s\n' "$*" >&2
  exit 1
}
pass() { printf 'ok: %s\n' "$*"; }

clean_up() {
  local code=$?
  if [ $code != 0 ]; then compose ps -a && compose logs --tail 60 || true; fi
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  sudo rm -rf "$WORK"
}
trap clean_up EXIT

# get PATH [CURL OPTION...]: the status of one request, made the way a wallet reaches this relayer.
get() {
  local path=$1
  shift
  case $WAY in
    cloudflare)
      # No connector can come up with a made-up token, so this asks from where cloudflared would.
      compose exec -T relayer node -e \
        "fetch('http://localhost:8080$path').then((r) => console.log(r.status), () => console.log('000'))"
      ;;
    caddy) curl -sk -o /dev/null -w '%{http_code}' --resolve "$HOST:443:127.0.0.1" "$@" "https://$HOST$path" || true ;;
    own) curl -s -o /dev/null -w '%{http_code}' "$@" "http://127.0.0.1:$PORT$path" || true ;;
  esac
}

wait_for() {
  for _ in $(seq 60); do
    [ "$(get /health)" = 200 ] && return
    sleep 2
  done
  fail 'the relayer never answered /health'
}

answers() {
  echo y                       # the registry is not live yet
  echo "http://$HOST"          # refused: not https
  echo "https://$HOST"
  echo 9                       # refused: no such choice
  case $WAY in
    cloudflare) echo 1 ;;
    caddy) echo 2 ;;
    own) printf '3\n80000\n%s\n' $PORT ;;
  esac
  printf '\n\n\n\n\n\n'        # RPC endpoints and the five limits, as suggested
  [ "$WAY" != cloudflare ] || echo not-a-real-token
  echo n                       # Telegram
}

sudo git clone --quiet "$ROOT" "$DIR"
answers >"$WORK/answers"
run() { MOOR_RELAYER_DIR=$DIR INSTALL_ANSWERS=$WORK/answers bash "$DIR/deploy/install.sh"; }

run
wait_for
pass 'answers /health'

key=$(sudo sha256sum "$DIR/deploy/secrets/relayer.key")
[ "$(sudo stat -c %a "$DIR/deploy/.env" "$DIR/deploy/secrets/relayer.key" | sort -u)" = 600 ] ||
  fail 'the settings or the key can be read by others'

services=$(compose ps -a --services | sort | paste -sd ' ')
case $WAY in
  cloudflare) wanted='relayer tunnel' ;;
  caddy) wanted='caddy relayer' ;;
  own) wanted=relayer ;;
esac
[ "$services" = "$wanted" ] || fail "runs '$services', not '$wanted'"
pass "runs $services"

container=$(compose ps -q relayer)
published=$(sudo docker port "$container")
case $WAY in
  cloudflare) [ -z "$published" ] || fail "publishes $published" ;;
  *) [[ $published =~ ^8080/tcp\ -\>\ 127\.0\.0\.1:[0-9]+$ ]] || fail "publishes $published" ;;
esac
pass "publishes ${published:-nothing}"

inside=$(sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container")
! curl -s -m 3 -o /dev/null "http://$inside:8081/stats" || fail 'the stats port answers outside the container'
pass 'keeps the stats port to itself'

# The limit is 120 reads a minute for each client.
spend() { for i in $(seq 130); do get /fees "$@" >/dev/null; done; }
case $WAY in
  own)
    spend -H 'X-Forwarded-For: 198.51.100.1'
    [ "$(get /fees -H 'X-Forwarded-For: 198.51.100.1')" = 429 ] || fail 'one client is not limited'
    [ "$(get /fees -H 'X-Forwarded-For: 198.51.100.2')" = 200 ] || fail 'clients share one limit'
    pass 'counts each client by the address the proxy adds'
    ;;
  caddy)
    for i in $(seq 130); do get /fees --interface $VISITOR -H "X-Forwarded-For: 198.51.100.$i" >/dev/null; done
    [ "$(get /fees --interface $VISITOR -H 'X-Forwarded-For: 198.51.100.200')" = 429 ] ||
      fail 'a client escapes the limit by making up an address'
    [ "$(get /fees)" = 200 ] || fail 'clients share one limit'
    pass 'counts each client by its real address'

    compose stop relayer
    [ "$(get /fees --interface $VISITOR)" = 502 ] || fail 'expected 502 without the relayer'
    compose start relayer
    wait_for
    ;;
esac
! compose logs 2>&1 | grep -F "$VISITOR" || fail 'a visitor is in the logs'
pass 'logs no visitor'

run | tee "$WORK/second"
grep -q 'Already set up' "$WORK/second" || fail 'a second run did not update'
wait_for
[ "$(sudo sha256sum "$DIR/deploy/secrets/relayer.key")" = "$key" ] || fail 'a second run replaced the key'
[ "$(compose ps -a --services | sort | paste -sd ' ')" = "$wanted" ] || fail 'a second run changed the services'
pass 'updates in place'

# The relayer for Solana beside it. No pool is named by these addresses, so it cannot answer; what is checked is what
# add-solana.sh sets up.
if [ "$WAY" = cloudflare ]; then
  add_solana() {
    MOOR_RELAYER_DIR=$DIR MOOR_SOLANA_PROGRAM=BhCgPNH6Q2EX4i2wBveA6AEUYWgvX8j82Lshvcx9nTgE \
      MOOR_SOLANA_POOL=8w14gZeobo7piCkYpSi3JB2WLt2AYNjCartbaQje9H7U bash "$DIR/deploy/add-solana.sh"
  }
  add_solana | tee "$WORK/solana"
  grep -Eq '^Solana wallet: [1-9A-HJ-NP-Za-km-z]{32,44}$' "$WORK/solana" || fail 'no Solana wallet was named'
  [ "$(compose ps -a --services | sort | paste -sd ' ')" = 'relayer solana tunnel' ] || fail 'the Solana relayer is missing'
  [ "$(sudo stat -c '%a %u' "$DIR/deploy/secrets/solana.key")" = '600 1000' ] || fail 'the Solana key can be read by others'
  [ -z "$(sudo docker inspect -f '{{range $port, $to := .HostConfig.PortBindings}}{{$port}}{{end}}' "$(compose ps -aq solana)")" ] ||
    fail 'the Solana relayer publishes a port'
  solana=$(sudo sha256sum "$DIR/deploy/secrets/solana.key")
  add_solana >/dev/null
  [ "$(sudo sha256sum "$DIR/deploy/secrets/solana.key")" = "$solana" ] || fail 'a second run replaced the Solana key'
  wait_for
  [ "$(sudo sha256sum "$DIR/deploy/secrets/relayer.key")" = "$key" ] || fail 'the other relayer has a new key'
  pass 'adds the relayer for Solana'
fi
