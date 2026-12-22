# Running a Relayer Agent

From an empty server to a listed relayer that runs unattended: one container on a small VPS, reached only through a
Cloudflare Tunnel, looked after by the agent. Anyone can follow it, and nobody approves operators: a relayer is listed
once it has registered and staked.

MOOR runs its own relayer from these files, on a Hetzner server in the EU (ADR-0048). It has no special path: it
registers, stakes, burns stake per transaction and is picked by wallets exactly like yours.

## What runs

| Service   | What it is                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `relayer` | The agent (`src/agent/main.ts`), which runs the relayer as its child. No published port.                |
| `tunnel`  | `cloudflared`, sharing the relayer's network. It dials out to Cloudflare and forwards requests inbound. |

The relayer listens on loopback inside the container. The tunnel is the only way in, so the server's own address is
never in DNS, the registry, the app or these docs, and the server needs no open inbound port for the relayer.

The agent never reads the key, never signs and never moves funds. Top-ups and stake changes are done by a person from
a separate wallet.

## 1. Server

1. Create a small Hetzner Cloud server in an EU location, with a current Debian or Ubuntu image and SSH keys only.
2. Attach a Hetzner Cloud Firewall that allows no inbound traffic except SSH, and SSH only from where you work. The
   tunnel needs outbound traffic only.
3. Install Docker Engine with the compose plugin from Docker's own packages.
4. Do not create a DNS record for the server, and do not put its address in any config, chat or ticket.
5. Copy this repository to the server (for example `git clone` into `/opt/moor-relayer`) and work in its `deploy/`
   folder from here on.

## 2. Hot wallet key

The key is created on the server and stays there. It never passes through a repository, a chat or an AI tool.

```sh
cd /opt/moor-relayer/deploy
install -d -m 700 secrets
(umask 077 && openssl rand -hex 32 > secrets/relayer.key)
sudo chown 1000:1000 secrets/relayer.key   # the image's node user
sudo chmod 600 secrets/relayer.key
```

Do not `cat` the file. Read the address it belongs to once the image is built (step 5):

```sh
docker compose run --rm --no-deps relayer node -e "import('viem/accounts').then(({ privateKeyToAccount }) => console.log(privateKeyToAccount('0x' + require('fs').readFileSync('/run/secrets/relayer.key', 'utf8').trim()).address))"
```

Keep one offline copy of the key (encrypted, not on a computer that goes online). The stake is tied to this address: if
the key is lost, so is the stake.

## 3. Tunnel

1. In the Cloudflare dashboard, create a tunnel under Zero Trust, Networks, Tunnels, of the `cloudflared` type.
2. Add a public hostname `relay.<moor domain>` with service `http://localhost:8080`. Nothing else is routed: the stats
   port stays private.
3. Copy the tunnel token into `secrets/tunnel.token` without echoing it to the terminal history (paste it into an
   editor), then:

   ```sh
   sudo chown 65532:65532 secrets/tunnel.token   # the cloudflared image's nonroot user
   sudo chmod 600 secrets/tunnel.token
   ```

4. Keep logging off for this hostname: no Logpush job, no Instant Logs, no Workers or rules that log requests.
   Cloudflare still sees client addresses as they pass through its network, as any proxy in front of a relayer does;
   users who do not want any relayer to see theirs reach it through a VPN or similar (see "Privacy" in
   [api.md](api.md)).

## 4. Configuration

```sh
cp .env.example .env
chmod 600 .env
```

Fill in `.env`:

- `RELAYER_4663_RPC_URL`, `RELAYER_4663_POOLS`, `RELAYER_4663_ROUTER` for Robinhood Chain.
- `RELAYER_4663_FEE`: about 1.03 million gas times a typical gas price, plus the router's stake burn per transaction,
  plus about 10%. It covers cost; it is not set to undercut anyone.
- `RELAYER_4663_MAX_GAS_PRICE` and `RELAYER_4663_MIN_BALANCE`: what you are willing to lose in a bad hour, and the
  floor the hot wallet never spends below.
- `AGENT_PUBLIC_URL=https://relay.<moor domain>` and `AGENT_RELAYER_ADDRESS` from step 2.
- `AGENT_ALERT_WEBHOOK`, optionally: a URL that accepts a JSON POST of `{level, event, detail, at}` (a chat webhook,
  a phone notification service).
- `REGISTRY_RPC_URL` and `REGISTRY_ADDRESS` once RelayerRegistry is deployed (ADR-0048 D6). Until then leave them empty;
  the agent says the stake is not watched.

`compose.yml` sets the rest and keeps it fixed: the key file, the pause file, the ports, one trusted proxy hop and
`RELAYER_LOG_LEVEL=warn`.

## 5. Start

```sh
docker compose up -d --build
docker compose logs relayer | tail
curl -fsS https://relay.<moor domain>/fees
```

The first log line is the agent's `agent_started`. The relayer itself logs only warnings and errors, and never client
addresses, headers or bodies. Container logs are capped at three files of 10 MB each.

Before going live, run the same setup against the local chain and a test deployment (ADR-0048, implementation order).

## 6. Register and stake

Once RelayerRegistry is live, fund the hot wallet from the cold wallet with gas money and the stake, then register from
inside the container, so the key never leaves it:

```sh
docker compose exec relayer node --import tsx src/cli/registry.ts register \
  --url https://relay.<moor domain> --amount <stake in base units>
docker compose exec relayer node --import tsx src/cli/registry.ts status
```

Stake close to `minStake`: wallets pick relayers weighted by stake, and a large stake would crowd out independent
relayers.

## 7. Topping up

The hot wallet holds gas money only, about one week of expected relays. Refill it by hand from the separate cold
wallet when the agent sends `balance_low`. Never send it more than that, and never use it for anything else.

## 8. Alerts

Every alert is one JSON line in `docker compose logs relayer` (with `"source":"agent"`) and, when set, a POST to the
webhook. A condition alerts when it starts and once more, as `<event>_resolved`, when it clears. Details carry chain
ids, amounts, public addresses and transaction hashes only.

| Event                   | Level | Pauses | What to do                                                                                                                                                                               |
| ----------------------- | ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paused`                | error | -      | Relaying is stopped. Read the reason, deal with it, then clear the pause (below).                                                                                                        |
| `config_mismatch`       | error | yes    | The relayer signs with another address than `AGENT_RELAYER_ADDRESS`. Check `secrets/relayer.key` and `.env`; a key that changed without you changing it means the server is compromised. |
| `failed_submissions`    | error | yes    | Transactions in a row reverted or were never mined, each costing gas. Check the RPC, gas settings and whether someone is front-running; restart once understood.                         |
| `unstake_started`       | error | yes    | An unstake you did not announce: the key may be in other hands. You have the registry's delay (7 days) to act: see "Unexpected unstake".                                                 |
| `public_url_down`       | error | no     | `/fees` does not answer through the tunnel. Check `docker compose ps`, the tunnel's status in the dashboard, and DNS.                                                                    |
| `public_fees_mismatch`  | error | no     | The public URL quotes a different fee: the hostname points elsewhere, or the relayer runs an old `.env`. Fix and restart.                                                                |
| `relayer_unreachable`   | error | no     | The relayer process is not answering, usually while it restarts. If it lasts, read the logs.                                                                                             |
| `relayer_restarting`    | warn  | no     | The relayer exited and is being restarted with a growing delay. Several in a row: read the logs.                                                                                         |
| `relayer_config_error`  | error | no     | The relayer refused its configuration and is left stopped. Fix `.env`, then `docker compose up -d`.                                                                                      |
| `confirmed_tx_missing`  | error | no     | The relayer reported a transaction confirmed that the agent's RPC has no receipt for. Compare with a block explorer; a lying or broken RPC must be replaced.                             |
| `balance_low`           | warn  | no     | Under twice `MIN_BALANCE`. Top up from the cold wallet.                                                                                                                                  |
| `balance_below_minimum` | error | no     | At or below `MIN_BALANCE`: every job is refused. Top up now.                                                                                                                             |
| `gas_above_limit`       | warn  | no     | Gas is above `MAX_GAS_PRICE`, so jobs are refused until it falls. Raise the limit only if the fee still covers cost.                                                                     |
| `stake_near_minimum`    | warn  | no     | Within 10% of `minStake`; the router's burn will take it under. Add stake from the cold wallet via the hot wallet.                                                                       |
| `stake_below_minimum`   | error | no     | Wallets no longer list the relayer. Add stake.                                                                                                                                           |
| `not_registered`        | warn  | no     | The address is not in the registry. Register (step 6).                                                                                                                                   |
| `registry_url_mismatch` | warn  | no     | The registered URL differs from `AGENT_PUBLIC_URL`. Fix one of them (`registry set-url`).                                                                                                |
| `rpc_unreachable`       | warn  | no     | The chain's RPC did not answer the agent. If it lasts, switch RPC.                                                                                                                       |
| `registry_unreachable`  | warn  | no     | The registry could not be read. Check `REGISTRY_RPC_URL`.                                                                                                                                |
| `pause_failed`          | error | -      | The agent could not write the pause file. Stop relaying by hand: `docker compose stop tunnel`.                                                                                           |
| `alert_webhook_failed`  | warn  | no     | The webhook refused or timed out. Fix the webhook; alerts are still in the logs.                                                                                                         |

## Pausing and clearing a pause

While `/var/lib/moor-relayer/paused` exists, `POST /v1/relay` answers `paused` (503) and wallets move on to the next
relayer; `/fees`, `/health` and job status keep answering. The file sits on a volume, so it survives restarts. The
agent creates it and never removes it.

```sh
# Why it is paused:
docker compose exec relayer cat /var/lib/moor-relayer/paused
# Pause by hand:
docker compose exec relayer sh -c 'echo "{\"reason\":\"manual\"}" > /var/lib/moor-relayer/paused'
# Resume, once the cause is dealt with. Takes effect on the next request:
docker compose exec relayer rm /var/lib/moor-relayer/paused
```

If the cause still holds, the agent pauses again on its next round. After `failed_submissions`, restart the relayer
before clearing (`docker compose restart relayer`), so its failure
count starts again from zero.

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
