# Running a Relayer Agent

From an empty server to a listed relayer that runs unattended: one container on any Linux machine that stays on, looked
after by the agent. Wallets reach it through a Cloudflare Tunnel, straight at the server, or through a proxy you already
have. Anyone can follow it, and nobody approves operators: a relayer is listed
once it has registered and staked.

MOOR runs its own relayer from these files, on one small server (ADR-0048). Until RelayerRegistry is deployed it
is the only one the app uses (ADR-0065), and another one gets nothing to send. From then on it has no special path: it
registers, stakes, burns stake per transaction and is picked by wallets exactly like yours.

## The short way

```sh
curl -fsSL https://raw.githubusercontent.com/moor-cash/moorcash-relayer/main/deploy/install.sh -o install.sh
bash install.sh
```

The script does steps 2 to 5 below on a server prepared as in step 1. It asks for your domain, how wallets reach the
server (step 3), RPC endpoints, the range for the fee, the gas limit, the floor of the wallet, how much MOOR may go into
the stake in a day and, optionally, a Telegram bot. Run it again to update. Everything after step 5 applies either way.

## What runs

| Service   | What it is                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `relayer` | The agent (`src/agent/main.ts`), which runs the relayer as its child. Always runs.                      |
| `tunnel`  | `cloudflared`, sharing the relayer's network. It dials out to Cloudflare and forwards requests inbound. |
| `caddy`   | Handles https on ports 80 and 443 of the server and passes requests on. Only when you choose it.        |

With the tunnel the relayer listens on loopback inside its container and publishes no port, so the server's own address
is never in DNS, the registry, the app or these docs. Otherwise it answers on one port of the server's loopback, which
only a proxy on the same server can reach.

The agent never reads the key. The relayer signs, and besides relays it signs one kind of transaction: putting MOOR that
is already in the wallet into its own stake, up to the limit you set per day. You send ETH and MOOR to the wallet; nothing
here can send them on to anyone.

## 1. Server

1. Create a small server (2 GB of memory) at any provider, with a current Debian or Ubuntu image and SSH keys only. Any
   country works; we recommend the EU, where the law protects personal data strictly. A computer at home or a 64-bit
   Raspberry Pi works too, as long as it stays on and online.
2. Attach the provider's firewall in front of it, one that allows no inbound traffic except SSH, and SSH only from where you work. The
   tunnel needs outbound traffic only. Caddy also needs ports 80 and 443 open to everyone.
3. Install Docker Engine with the compose plugin from Docker's own packages.
4. With the tunnel, do not create a DNS record for the server, and do not put its address in any config, chat or ticket.
5. Copy this repository to the server (for example `git clone` into `/opt/moor-relayer`) and work in its `deploy/`
   folder from here on.

## 2. Hot wallet key

The key is created on the server and stays there. It never passes through a repository, a chat or an AI tool.

```sh
cd /opt/moor-relayer/deploy
install -d -m 700 secrets
install -d -m 755 secrets/agent             # for the Telegram bot's token, if you use one
(umask 077 && openssl rand -hex 32 > secrets/relayer.key)
sudo chown 1000:1000 secrets/relayer.key   # the image's node user
sudo chmod 600 secrets/relayer.key
```

Do not `cat` the file. Read the address it belongs to once the image is built (step 5):

```sh
docker compose run --rm --no-deps relayer node --import tsx src/cli/address.ts
```

Keep one offline copy of the key (encrypted, not on a computer that goes online). The stake is tied to this address: if
the key is lost, so is the stake.

## 3. How wallets reach it

A relayer needs an `https://` address that answers from anywhere, on port 443. Pick one of these:

| Way                                         | Ports to open | The server's address | Domain                              |
| ------------------------------------------- | ------------- | -------------------- | ----------------------------------- |
| [Cloudflare Tunnel](#cloudflare-tunnel)     | none          | stays private        | on Cloudflare                       |
| [Caddy on the server](#caddy-on-the-server) | 80 and 443    | public               | any, pointed at the server          |
| [A proxy of your own](#a-proxy-of-your-own) | up to you     | up to you            | any, or one the proxy's maker gives |

Whichever it is, nothing in front of the relayer may keep a record of requests: whoever holds one can tie an address to a
transaction. A proxy still sees client addresses as they pass through it. Users who do not want any relayer to see theirs
reach it through a VPN or similar (see "Privacy" in [api.md](api.md)).

### Cloudflare Tunnel

1. In the Cloudflare dashboard, create a tunnel under Zero Trust, Networks, Tunnels, of the `cloudflared` type.
2. Add a public hostname `relay.<your domain>` with service `http://localhost:8080`. Nothing else is routed: the stats
   port stays private.
3. Copy the tunnel token into `secrets/tunnel.token` without echoing it to the terminal history (paste it into an
   editor), then:

   ```sh
   sudo chown 65532:65532 secrets/tunnel.token   # the cloudflared image's nonroot user
   sudo chmod 600 secrets/tunnel.token
   ```

4. Keep logging off for this hostname: no Logpush job, no Instant Logs, no Workers or rules that log requests.

### Caddy on the server

1. Point `relay.<your domain>` at the server with an A record, and an AAAA record if it has IPv6.
2. Let ports 80 and 443 through the firewall. Caddy gets the certificate over them, and renews it.
3. Add this to `.env` in step 4:

   ```sh
   COMPOSE_FILE=compose.yml:compose.local.yml:compose.caddy.yml
   RELAYER_LOCAL_PORT=8080
   ```

`deploy/Caddyfile` keeps access logs off and leaves out the error logs that would name a client.

### A proxy of your own

For a server that already runs nginx, Traefik or another web server, for Tailscale Funnel, or behind a load balancer. Add
this to `.env` in step 4, with any free port, and send the hostname to `http://127.0.0.1:8080`:

```sh
COMPOSE_FILE=compose.yml:compose.local.yml
RELAYER_LOCAL_PORT=8080
```

The proxy has to do three things: serve a valid certificate, put the client's address in `X-Forwarded-For`, and write no
access log. In nginx:

```nginx
server {
    listen 443 ssl;
    server_name relay.example.com;
    ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

    access_log off;
    error_log /dev/null crit;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

- With Tailscale Funnel, run `sudo tailscale funnel --bg 8080` and use the `https://<machine>.<tailnet>.ts.net` address
  it prints. It opens no port and needs no domain.
- A proxy that itself runs in Docker cannot reach the server's loopback. Attach it to the network `moor-relayer_default`
  and send requests to `http://relayer:8080`.
- With two proxies in a row, such as a CDN in front of nginx, both have to add to `X-Forwarded-For` (in nginx,
  `$proxy_add_x_forwarded_for` instead of `$remote_addr`), and `.env` needs `RELAYER_PROXY_HOPS=2`. Set too low, every
  client shares one rate limit; set too high, a client can dodge it.

## 4. Configuration

```sh
cp .env.example .env
chmod 600 .env
```

Fill in `.env`:

- `RELAYER_4663_RPC_URL`, `RELAYER_4663_POOLS`, `RELAYER_4663_ROUTER` for Robinhood Chain.
- `RELAYER_4663_SOLANA_ORDERS`, the chain's `MoorSolanaOrders`, to send swaps to Solana as well. `deploy/add-solana.sh`
  has the addresses and fills them in.
- `RELAYER_4663_ACCOUNTS`, the chain's `MoorAccounts`, to send the orders of swaps between two chains. It has the same
  address on every chain, and `deploy/add-solana.sh` fills it in where that address is known.
- `RELAYER_4663_RPC_URL` takes several endpoints, best first. With only one, an outage of that endpoint is an outage of
  your relayer.
- `RELAYER_4663_FEE_MIN` and `RELAYER_4663_FEE_MAX`: the range the agent sets the fee in. The relayer starts at what gas
  calls for, and at `RELAYER_4663_FEE`, which lies within the range, only while no node answers. It is the least you
  take, and it covers gas and the router's stake burn. Wallets pay every relayer the same price, about a fifth above
  that, so asking for less brings no more work, and asking for more than that price puts you behind every relayer that
  takes it.
- `RELAYER_STAKE_DAILY_LIMIT`: the most MOOR, in base units, that may go from the wallet into the stake in 24 hours. Leave
  it at 0 to do that yourself.
- `RELAYER_4663_MAX_GAS_PRICE` and `RELAYER_4663_MIN_BALANCE`: what you are willing to lose in a bad hour, and the
  floor the hot wallet never spends below.
- `RELAYER_4663_LIST`, optionally: `off` when your relayer should not make the pool's short list
  ([docs/api.md](api.md#get-v1listchainid)). It asks the endpoint about 140 times when it first reads the pool and three
  times a minute after that. What it has is in `/var/lib/moor-relayer/list-4663.json`; remove that file and restart to
  have it read the pool from the start. The same goes for `RELAYER_1_LIST`, `RELAYER_8453_LIST` and `RELAYER_56_LIST`;
  the RPC endpoints of those chains often do not search old logs, so the list is read from two public nodes that do
  (`src/list/pools.ts`), or from your own endpoints when you name the pool's payout contract and blocks yourself.
- `AGENT_PUBLIC_URL=https://relay.<your domain>` and `AGENT_RELAYER_ADDRESS` from step 2.
- `AGENT_ALERT_WEBHOOK`, optionally: a URL that accepts a JSON POST of `{level, event, detail, at}` (a chat webhook,
  a phone notification service).
- `REGISTRY_RPC_URL` and `REGISTRY_ADDRESS` once RelayerRegistry is deployed (ADR-0048 D6). Until then leave them empty;
  the agent says the stake is not watched.

`compose.yml` sets the rest and keeps it fixed: the key file, the pause file, the ports inside the container, one trusted
proxy hop unless you set another number, and `RELAYER_LOG_LEVEL=warn`.

## 5. Start

```sh
docker compose up -d --build
docker compose logs relayer | tail
curl -fsS https://relay.<your domain>/fees
```

The first log line is the agent's `agent_started`. The relayer itself logs only warnings and errors, and never client
addresses, headers or bodies. Container logs are capped at three files of 10 MB each.

Before going live, run the same setup against the local chain and a test deployment (ADR-0048, implementation order).

## 6. Register and stake

Once RelayerRegistry is live, fund the hot wallet from the cold wallet with gas money and the stake, then register from
inside the container, so the key never leaves it:

```sh
docker compose exec relayer node --import tsx src/cli/registry.ts register \
  --url https://relay.<your domain> --amount <stake in base units>
docker compose exec relayer node --import tsx src/cli/registry.ts status
```

Stake `minStake` and a little more. Wallets draw among all listed relayers with the same chance for each, whatever they
have staked, so more brings no more work; it only gives the burn more to take before the next top-up.

## 7. Topping up

The hot wallet holds gas money for about one week of expected relays, and the MOOR for the next top-ups of the stake.
Refill it by hand from the separate cold wallet when the agent sends `balance_low` or `stake_wanted`. Never send it more
than that, and never use it for anything else.

## Telegram

1. Create a bot with @BotFather and put its token in `secrets/agent/telegram.token`, owned by uid 1000, mode 600.
2. Run the command below, send `/start 12345` to the bot, and put the number it prints in `.env` as
   `AGENT_TELEGRAM_OWNER`. Pick your own code instead of 12345.

   ```sh
   docker compose run --rm --no-deps relayer node --import tsx src/cli/telegram.ts 12345
   ```

3. `docker compose up -d`.

The agent asks Telegram for messages, so this opens no port. It answers one account, in a private chat, and ignores
everyone else. `/status`, `/fee` and `/report` only show; `/pause` stops taking transactions and `/resume` starts again.
No command moves money or changes a limit, and `/resume` does not lift a pause set because the key may be known to someone
else. Telegram can read what the bot sends: amounts, public addresses and transaction hashes, never a user's data.

## 8. Alerts

Every alert is one JSON line in `docker compose logs relayer` (with `"source":"agent"`) and, when set, a POST to the
webhook. A condition alerts when it starts and once more, as `<event>_resolved`, when it clears. Details carry chain
ids, amounts, public addresses and transaction hashes only.

| Event                                       | Level         | Pauses | What to do                                                                                                                                                                                                    |
| ------------------------------------------- | ------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paused`                                    | error         | -      | Relaying is stopped. Read the reason, deal with it, then clear the pause (below).                                                                                                                             |
| `config_mismatch`                           | error         | yes    | The relayer signs with another address than `AGENT_RELAYER_ADDRESS`. Check `secrets/relayer.key` and `.env`; a key that changed without you changing it means the server is compromised.                      |
| `failed_submissions`                        | error         | yes    | Transactions in a row reverted or were never mined, each costing gas. The agent tries again by itself, five times. Check the RPC, gas settings and whether someone is front-running; restart once understood. |
| `unstake_started`                           | error         | yes    | An unstake you did not announce: the key may be in other hands. You have the registry's delay (4 days) to act: see "Unexpected unstake".                                                                      |
| `public_url_down`                           | error         | no     | `/fees` does not answer at the public URL. Check `docker compose ps`, the tunnel or proxy in front, and DNS.                                                                                                  |
| `public_fees_mismatch`                      | error         | no     | The public URL quotes a different fee: the hostname points elsewhere, or the relayer runs an old `.env`. Fix and restart.                                                                                     |
| `relayer_unreachable`                       | error         | no     | The relayer process is not answering, usually while it restarts. If it lasts, read the logs.                                                                                                                  |
| `relayer_restarting`                        | warn          | no     | The relayer exited and is being restarted with a growing delay. Several in a row: read the logs.                                                                                                              |
| `relayer_config_error`                      | error         | no     | The relayer refused its configuration and is left stopped. Fix `.env`, then `docker compose up -d`.                                                                                                           |
| `confirmed_tx_missing`                      | error         | no     | The relayer reported a transaction confirmed that the agent's RPC has no receipt for. Compare with a block explorer; a lying or broken RPC must be replaced.                                                  |
| `balance_low`                               | warn          | no     | Under twice `MIN_BALANCE`. Top up from the cold wallet.                                                                                                                                                       |
| `balance_below_minimum`                     | error         | no     | At or below `MIN_BALANCE`: every job is refused. Top up now.                                                                                                                                                  |
| `gas_above_limit`                           | warn          | no     | Gas is above `MAX_GAS_PRICE`, so jobs are refused until it falls. Raise the limit only if the fee still covers cost.                                                                                          |
| `stake_burned_down`                         | warn          | no     | Burns took the stake under `minStake`. The relayer stays listed until `keepStake`. The agent tops it up if it may; otherwise add stake.                                                                       |
| `stake_below_minimum`                       | error         | no     | Wallets no longer list the relayer. It takes the whole `minStake` to come back.                                                                                                                               |
| `not_registered`                            | warn          | no     | The address is not in the registry. Register (step 6).                                                                                                                                                        |
| `registry_url_mismatch`                     | warn          | no     | The registered URL differs from `AGENT_PUBLIC_URL`. Fix one of them (`registry set-url`).                                                                                                                     |
| `rpc_unreachable`                           | warn          | no     | None of the chain's RPCs answered the agent. Add another one.                                                                                                                                                 |
| `rpc_endpoint_failing`                      | warn          | no     | One RPC is down or behind; the others are used. Replace it if it lasts.                                                                                                                                       |
| `fee_at_ceiling`                            | warn          | no     | Gas asks for more than `FEE_MAX`; some transactions are refused until it falls. Raise the ceiling if you want them.                                                                                           |
| `stake_wanted`                              | warn or error | no     | The wallet needs MOOR for its stake, or today's limit is used up. The alert says how much.                                                                                                                    |
| `stake_failed`                              | error         | no     | A stake transaction did not go through. It counts against the day's limit only if it may have been sent.                                                                                                      |
| `relayer_restarted`                         | warn          | no     | The relayer ran but did not answer for three checks, so the agent restarted it.                                                                                                                               |
| `registered`, `stake_added`, `trying_again` | info          | no     | What the agent did by itself.                                                                                                                                                                                 |
| `registry_unreachable`                      | warn          | no     | The registry could not be read. Check `REGISTRY_RPC_URL`.                                                                                                                                                     |
| `pause_failed`                              | error         | -      | The agent could not write the pause file. Stop relaying by hand: `docker compose stop relayer`.                                                                                                               |
| `alert_webhook_failed`                      | warn          | no     | The webhook refused or timed out. Fix the webhook; alerts are still in the logs.                                                                                                                              |

## Pausing and clearing a pause

While `/var/lib/moor-relayer/paused` exists, `POST /v1/relay` answers `paused` (503) and wallets move on to the next
relayer; `/fees`, `/health` and job status keep answering. The file sits on a volume, so it survives restarts. The
agent lifts only the pauses it set after `failed_submissions`, to see whether the trouble is over: after 15 minutes, then
30, and so on up to five times. A pause from Telegram ends with `/resume`. Every other pause ends when you delete the file.

```sh
# Why it is paused:
docker compose exec relayer cat /var/lib/moor-relayer/paused
# Pause by hand:
docker compose exec relayer sh -c 'echo "{\"reason\":\"manual\"}" > /var/lib/moor-relayer/paused'
# Resume, once the cause is dealt with. Takes effect on the next request:
docker compose exec relayer rm /var/lib/moor-relayer/paused
```

If the cause still holds, the agent pauses again on its next round. After `failed_submissions`, use `/resume`, or restart
the relayer before deleting the file (`docker compose restart relayer`), so its failure count starts again from zero.

## Swaps between chains that wait for their money

A wallet may leave the signed last step of a swap with the relayer before the money is there (`docs/api.md`). Those steps
are in `/var/lib/moor-relayer/waiting.json`, beside the pause file, and a restart picks them up again. Do not delete the
file: the money stays safe without it, but each user would have to open the app again to bring it in.

## Unexpected unstake

Only the hot wallet's key can start an unstake, and the agent never does. If one starts without you, assume the key is
known to someone else:

1. The relayer is already paused. Leave it so.
2. Move what gas money is left on the hot wallet to the cold wallet.
3. Create a new key (step 2), set the new `AGENT_RELAYER_ADDRESS`, fund it, and register it with a fresh stake.
4. Once the old stake's delay ends, withdraw it with the old key as soon as it unlocks.

Before a deliberate unstake (leaving the registry, or moving to a new key), set `AGENT_ALLOW_UNSTAKE=true` and restart;
the unstake then warns instead of pausing. Set it back afterwards.

## Updating

```sh
git pull
docker compose up -d --build
```

A pause stays in place across the update.

## More chains

One relayer can serve every chain Moor runs on (Robinhood Chain, Base, Ethereum and BNB Chain), from the same wallet and
at the same address:

```sh
git -C /opt/moor-relayer pull --ff-only
bash /opt/moor-relayer/deploy/add-chains.sh            # every chain whose relay router is deployed
bash /opt/moor-relayer/deploy/add-chains.sh base bnb   # only these
```

It updates the relayer, adds the settings that are missing to `.env` and restarts it. A chain already there keeps its
settings, and the settings from before stay in `.env.before`. To take a chain out, delete its number from
`RELAYER_CHAINS` and run `docker compose up -d`.

The wallet needs gas money on each chain, in that chain's own coin. Until it has some, `/health` says that chain is not
ready and wallets send the user's transaction another way; the other chains carry on. `RELAYER_<id>_MIN_BALANCE` is the
floor on each, and the relayer also keeps back the most one transaction could cost. A node that hangs on one chain does
not hold up the others.

## Solana

The relayer for a pool on Solana is another process with another key, in a container of its own. The agent does not look
after it. `add-solana.sh` adds it to a server that uses the Cloudflare Tunnel; [solana.md](solana.md#running-it) has that
command, the settings and what to watch.
