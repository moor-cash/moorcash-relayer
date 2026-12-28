#!/usr/bin/env bash
# Sets up a Relayer Agent on a Linux server, or updates one that is already set up:
#
#   curl -fsSL https://raw.githubusercontent.com/moor-cash/moorcash-relayer/main/deploy/install.sh -o install.sh
#   bash install.sh
#
# It asks for the limits, creates the hot wallet's key on this server, and starts the containers. It opens no port,
# unless you choose to have this server handle https itself, and sends nothing anywhere except to Docker, GitHub, your
# RPC and, if you use them, Cloudflare, a certificate authority and Telegram.
set -euo pipefail

REPO=https://github.com/moor-cash/moorcash-relayer.git
DIR=${MOOR_RELAYER_DIR:-/opt/moor-relayer}

CHAIN=4663
RPC=https://rpc.mainnet.chain.robinhood.com
POOL=0x00000000333a85a114daE0eC29c4A626caEcd1bd
ROUTER=0xCd8b4D4b1784Fbe79fFC458F4a7548ef48f39aa1
# Filled in once the registry is live. Until then wallets know only the relayer their app was built with.
REGISTRY=

say() { printf '%s\n' "$*"; }
title() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() {
  printf '%s\n' "$*" >&2
  exit 1
}

as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

# ask QUESTION DEFAULT: the answer in REPLY. Input comes from the terminal, or from the file in INSTALL_ANSWERS.
ask() {
  printf '%s%s: ' "$1" "${2:+ [$2]}"
  IFS= read -r REPLY <&3 || die 'No answer; nothing was started.'
  REPLY=${REPLY:-$2}
}

ask_secret() {
  printf '%s (not shown): ' "$1"
  IFS= read -rs REPLY <&3 || die 'No answer; nothing was started.'
  printf '\n'
}

yes_to() {
  ask "$1 (y/n)" "$2"
  case $REPLY in [yY]*) return 0 ;; *) return 1 ;; esac
}

# units AMOUNT DECIMALS: a decimal amount in base units, without going through floating point.
units() {
  local whole=${1%%.*} part=''
  case $1 in *.*) part=${1#*.} ;; esac
  [[ $1 =~ ^[0-9]+(\.[0-9]+)?$ && ${#part} -le $2 ]] || return 1
  while [ ${#part} -lt "$2" ]; do part=${part}0; done
  local all
  all=$(printf '%s' "$whole$part" | sed 's/^0*//')
  printf '%s' "${all:-0}"
}

# ask_amount QUESTION DEFAULT DECIMALS: asks until the answer is an amount; base units in REPLY.
ask_amount() {
  local amount
  while true; do
    ask "$1" "$2"
    if amount=$(units "$REPLY" "$3"); then
      REPLY=$amount
      return
    fi
    say '  Please type a number such as 0.001'
  done
}

# at_most A B: whether A <= B, for integers too large for the shell.
at_most() {
  [ ${#1} -lt ${#2} ] || { [ ${#1} -eq ${#2} ] && [[ ! $1 > $2 ]]; }
}

# in_use PORT: whether something on this server already listens there.
in_use() { command -v ss >/dev/null && [ -n "$(ss -Hltn "sport = :$1")" ]; }

# ask_way HOST: how requests get from HOST to the relayer. The answer in WAY, and in PORT the local port, if there is one.
ask_way() {
  WAY='' PORT=''
  title 'How wallets reach this server'
  say '  1  Cloudflare Tunnel. No port is opened and the address of this server stays private. The domain has to be'
  say '     on Cloudflare.'
  say '  2  Straight to this server, with a certificate that Caddy gets and renews. The domain points here, so the'
  say '     address of this server is public, and ports 80 and 443 have to be open.'
  say '  3  Through something of yours that already handles https: nginx, Traefik, Tailscale Funnel, a load balancer.'
  while [ -z "$WAY" ]; do
    ask 'Which one' 1
    case $REPLY in
      1) WAY=cloudflare ;;
      2)
        if in_use 80 || in_use 443; then
          say '  Port 80 or 443 is already taken on this server. If that is your web server, choose 3.'
          continue
        fi
        WAY=caddy PORT=8080
        while in_use "$PORT"; do PORT=$((PORT + 1)); done
        say "Point $1 at this server now, and let ports 80 and 443 through its firewall."
        ;;
      3)
        while true; do
          ask 'Port on this server the relayer should answer on' 8080
          if ! [[ $REPLY =~ ^[1-9][0-9]{3,4}$ ]] || [ "$REPLY" -gt 65535 ]; then
            say '  Please type a number from 1000 to 65535'
          elif in_use "$REPLY"; then
            say '  Something already listens there'
          else
            break
          fi
        done
        WAY=own PORT=$REPLY
        ;;
      *) say '  Please type 1, 2 or 3' ;;
    esac
  done
}

# keep_secret FILE OWNER: writes REPLY to a file only OWNER can read.
keep_secret() {
  as_root install -m 600 /dev/null "$1"
  printf '%s\n' "$REPLY" | as_root tee "$1" >/dev/null
  as_root chown "$2" "$1"
  REPLY=
}

compose() { as_root docker compose "$@"; }
in_relayer() { compose run --rm --no-deps -T relayer node --import tsx "$@"; }

main() {
  [ "$(uname -s)" = Linux ] || die 'This runs on a Linux server.'
  exec 3<"${INSTALL_ANSWERS:-/dev/tty}"

  for tool in git openssl; do
    command -v $tool >/dev/null || die "Install $tool first, then run this again."
  done
  if ! command -v docker >/dev/null; then
    yes_to 'Docker is missing. Install it with the script from get.docker.com' y ||
      die 'Install Docker with its compose plugin, then run this again.'
    curl -fsSL https://get.docker.com | as_root sh
  fi

  if [ -d "$DIR/.git" ]; then
    as_root git -C "$DIR" pull --ff-only
  else
    as_root git clone --depth 1 "$REPO" "$DIR"
  fi
  cd "$DIR/deploy"

  if as_root test -f .env; then
    title 'Already set up: updating'
    compose up -d --build
    say "Done. Settings are in $DIR/deploy/.env."
    return
  fi

  if [ -z "$REGISTRY" ]; then
    title 'Before you start'
    say 'The relayer registry is not live yet. Until it is, an app sends only through the relayer named in its own'
    say 'settings. Any other relayer gets nothing to send until the registry is live and it has staked.'
    yes_to 'Set it up anyway' n || die 'Nothing was changed.'
  fi

  title 'Address'
  while true; do
    ask 'Public address wallets will use, such as https://relay.example.com' ''
    [[ $REPLY =~ ^https://([A-Za-z0-9-]+\.)+[A-Za-z]{2,}$ ]] && break
    say '  It is a domain name after https://, with no path and no IP address'
  done
  local url=$REPLY
  ask_way "${url#https://}"

  title 'Chain'
  ask 'RPC endpoints, best first, separated by commas' "$RPC"
  local rpcs=$REPLY

  title 'Limits'
  say 'The agent sets the fee and tops up the stake by itself, and never goes past these.'
  local min max
  while true; do
    ask_amount 'Lowest fee per transaction, in ETH' 0.00001 18
    min=$REPLY
    ask_amount 'Highest fee per transaction, in ETH' 0.001 18
    max=$REPLY
    [ "$min" != 0 ] && at_most "$min" "$max" && break
    say '  The lowest fee must be above zero and no more than the highest'
  done
  ask_amount 'Send nothing while gas is above, in gwei' 1 9
  local gas=$REPLY
  ask_amount 'Always keep this much ETH in the wallet' 0.0005 18
  local floor=$REPLY
  ask_amount 'Most MOOR it may add to its stake in a day (0: never, you do it)' 0 18
  local daily=$REPLY
  if [ -z "$REGISTRY" ] && [ "$daily" != 0 ]; then
    say '  Set aside until the registry is live; see RELAYER_STAKE_DAILY_LIMIT in .env.'
    daily=0
  fi

  title 'Keys'
  as_root install -d -m 700 secrets
  as_root install -d -m 755 secrets/agent
  if as_root test -s secrets/relayer.key; then
    say 'Keeping the wallet key that is already here.'
  else
    REPLY=$(openssl rand -hex 32)
    keep_secret secrets/relayer.key 1000:1000
    say 'Created a new wallet key on this server.'
  fi
  if [ $WAY = cloudflare ]; then
    say "Cloudflare Tunnel: add the hostname ${url#https://} with the service http://localhost:8080, then copy its token."
    ask_secret 'Tunnel token'
    [ -n "$REPLY" ] || die 'The tunnel needs its token. Run this again once you have it.'
    keep_secret secrets/tunnel.token 65532:65532
  fi

  local telegram=no
  say 'Telegram is optional: alerts, a daily report, and commands such as /status and /pause.'
  if yes_to 'Set up Telegram' y; then
    say 'Create a bot with @BotFather and copy its token.'
    ask_secret 'Bot token'
    if [ -n "$REPLY" ]; then
      keep_secret secrets/agent/telegram.token 1000:1000
      telegram=yes
    fi
  fi

  local settings
  settings=$(
    cat <<EOF
# Written by install.sh. Amounts are in wei, and in base units of MOOR. Apply a change with: docker compose up -d
RELAYER_CHAINS=$CHAIN
RELAYER_${CHAIN}_RPC_URL=$rpcs
RELAYER_${CHAIN}_POOLS=$POOL
RELAYER_${CHAIN}_ROUTER=$ROUTER
RELAYER_${CHAIN}_FEE=$min
RELAYER_${CHAIN}_FEE_MIN=$min
RELAYER_${CHAIN}_FEE_MAX=$max
RELAYER_${CHAIN}_MAX_GAS_PRICE=$gas
RELAYER_${CHAIN}_MIN_BALANCE=$floor
RELAYER_STAKE_DAILY_LIMIT=$daily
REGISTRY_RPC_URL=${REGISTRY:+$rpcs}
REGISTRY_ADDRESS=$REGISTRY
AGENT_PUBLIC_URL=$url
EOF
  )
  # Under another name until everything is in it, so that a run cut short starts over.
  as_root install -m 600 /dev/null .env.new
  save() { printf '%s\n' "$1" | as_root tee -a .env.new >/dev/null; }
  save "$settings"
  case $WAY in
    caddy) save 'COMPOSE_FILE=compose.yml:compose.local.yml:compose.caddy.yml' ;;
    own) save 'COMPOSE_FILE=compose.yml:compose.local.yml' ;;
  esac
  [ -z "$PORT" ] || save "RELAYER_LOCAL_PORT=$PORT"

  title 'Building'
  # Compose reads .env by name.
  as_root cp -p .env.new .env
  trap 'as_root rm -f .env .env.new' EXIT
  compose build relayer
  local address
  address=$(in_relayer src/cli/address.ts)
  [[ $address =~ ^0x[0-9a-fA-F]{40}$ ]] || die 'Could not read the wallet address from the key.'
  save "AGENT_RELAYER_ADDRESS=$address"

  if [ $telegram = yes ]; then
    local code owner
    code=$(openssl rand -hex 4)
    title 'Telegram'
    say "Send this to your bot now: /start $code"
    if owner=$(in_relayer src/cli/telegram.ts "$code"); then
      save "AGENT_TELEGRAM_OWNER=$owner"
      say 'Connected. The bot answers only you.'
    else
      say "No message came. Going on without Telegram; docs/operations.md says how to add it later."
    fi
  fi

  as_root mv .env.new .env
  trap - EXIT
  compose up -d

  title 'Running'
  say "Wallet:   $address"
  say "Settings: $DIR/deploy/.env"
  say "Log:      cd $DIR/deploy && docker compose logs -f relayer"
  if [ $WAY = own ]; then
    say "Relayer:  http://127.0.0.1:$PORT. Send $url there, with the client's address in X-Forwarded-For and"
    say '          without writing access logs; docs/operations.md has an example for nginx.'
  fi
  say ''
  say 'Next:'
  say '  1. Copy secrets/relayer.key to an offline backup. If it is lost, so are the gas money and the stake.'
  say '  2. Send ETH for gas to the wallet. Send no more than you are willing to lose if this server is broken into.'
  say '  3. Send MOOR for the stake to the same wallet once the registry is live.'
}

main "$@"
