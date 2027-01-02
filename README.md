# MOOR Relayer Agent

The relayer for the MOOR shielded pool, and the agent that runs it unattended. A wallet proves a private send or a withdrawal and posts it here; the
relayer checks it, simulates it, and submits `Pool.transact` from its own hot wallet, so the user's 0x address never
shows up as the sender. The pool pays the relayer its fee in the chain's native coin from the user's fee lane.

MOOR runs one relayer from this repository. Until RelayerRegistry is deployed it is the only one the app uses (ADR-0065);
after that it is listed and chosen on the same terms as every other (ADR-0048), and anyone can run one with their own hot
wallet and list it. Nobody approves operators.

Experimental. Nothing here has had an independent review.

## How it fits

```
wallet (@moor/shielded RelayClient)                  relayer (this repo)                   chain
  reads RelayerRegistry: active relayers + URLs
  GET {url}/fees  ─────────────────────────────────▶  the least it takes, per chain, native coin
  works out one price from gas, draws evenly among those that take it, proves with that price (ADR-0067)
  POST {url}/v1/relay  ────────────────────────────▶  validate, eth_call, send  ──────────▶  Pool.transact
  GET {url}/v1/status/:id  ◀───────────────────────  pending / submitted / confirmed / failed
  checks Pool.isSpent on its own RPC before believing "confirmed"
  on timeout or error: next relayer (re-proves if its fee differs; a higher fee needs the user's OK)
```

The HTTP contract is [docs/api.md](docs/api.md). A pool on Solana has a relayer of its own, `pnpm start:solana`, with its
interface and settings in [docs/solana.md](docs/solana.md).

## Run it

On a Linux server, one script sets up everything and updates it later:

```sh
curl -fsSL https://raw.githubusercontent.com/moor-cash/moorcash-relayer/main/deploy/install.sh -o install.sh
bash install.sh
```

It asks for your domain, how wallets reach the server, your limits and, if you want them, Telegram alerts; it creates the
wallet key on that server and starts the agent, which starts the relayer and looks after it (see "Agent"). Requests can
come in through a Cloudflare Tunnel, through Caddy on the server, or through a proxy you already have.
[docs/operations.md](docs/operations.md) explains each step and how to do it by hand.

Without the container it needs Node 24 and pnpm 11:

```sh
pnpm install
cp .env.example .env          # then edit, or set the variables in your process manager
set -a; . ./.env; set +a
pnpm agent
```

`pnpm start` runs the relayer alone, for development. It listens on `127.0.0.1:8080` by default. Put it behind a TLS reverse proxy (Caddy, nginx) that serves the public
`https://` URL you register, and set `RELAYER_TRUST_PROXY_HOPS=1` so the rate limit sees client addresses rather than
the proxy's. Configure the proxy not to write access logs, or to drop the client address from them.

## Configuration

All configuration is environment variables. Amounts are in wei of the chain's native coin.

| Variable                                 | Default              | Meaning                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAYER_CHAINS`                         | required             | Chain ids served, comma separated                                                                                                                                                                                                      |
| `RELAYER_<chainId>_RPC_URL`              | required             | RPC endpoints (http(s) or ws(s)), comma separated, asked in this order until one answers                                                                                                                                               |
| `RELAYER_<chainId>_POOLS`                | required             | Pool addresses on that chain, comma separated                                                                                                                                                                                          |
| `RELAYER_<chainId>_ROUTER`               | optional             | The chain's relay router, which every transaction then goes through and which pays the fee. The registry's own router also burns part of this relayer's stake per transaction (ADR-0043). The app offers relayers that send through it |
| `RELAYER_<chainId>_SOLANA_ORDERS`        | optional             | The chain's `MoorSolanaOrders`. With it the relayer also sends withdrawals that end as a token in a Solana wallet (ADR-0058); without it they are refused                                                                              |
| `RELAYER_<chainId>_ACCOUNTS`             | optional             | The chain's `MoorAccounts`. With it the relayer also sends the orders of one-time accounts that a swap between two chains needs (ADR-0072); without it they are refused                                                                |
| `RELAYER_<chainId>_FEE`                  | required             | Fee per transaction, published at `/fees`; under the agent with a range, only until gas has been read                                                                                                                                  |
| `RELAYER_<chainId>_FEE_MIN` / `_FEE_MAX` | the fee              | The range the agent may move the fee in; the relayer refuses anything outside it                                                                                                                                                       |
| `RELAYER_<chainId>_MAX_GAS_PRICE`        | required             | Refuse to submit while gas is above this, and never offer more per gas                                                                                                                                                                 |
| `RELAYER_<chainId>_MIN_BALANCE`          | `0`                  | Keep at least this on the hot wallet after paying a transaction's maximum gas                                                                                                                                                          |
| `RELAYER_<chainId>_SWAP_MARGIN_BPS`      | `10`                 | Relay a swap only if its simulated output beats `minOut` by this many basis points (provisional)                                                                                                                                       |
| `RELAYER_<chainId>_LIST`                 | Moor's own pools     | The pool's short list, which this relayer makes and signs for (`docs/api.md`): `off`, or for a pool it does not know its payout contract, first block and the blocks to stay behind, as `0x...,100,50`                                 |
| `RELAYER_PRIVATE_KEY_FILE`               |                      | File holding the hot wallet key (preferred)                                                                                                                                                                                            |
| `RELAYER_PRIVATE_KEY`                    |                      | The key itself; removed from the environment once read                                                                                                                                                                                 |
| `RELAYER_HOST` / `RELAYER_PORT`          | `127.0.0.1` / `8080` | Listen address                                                                                                                                                                                                                         |
| `RELAYER_RATE_LIMIT`                     | `120`                | Relay requests per client per minute                                                                                                                                                                                                   |
| `RELAYER_READ_RATE_LIMIT`                | `120`                | Other requests per client per minute                                                                                                                                                                                                   |
| `RELAYER_TRUST_PROXY_HOPS`               | `0`                  | Reverse proxies in front whose `X-Forwarded-For` entries are trusted                                                                                                                                                                   |
| `RELAYER_MIN_DEADLINE_SECONDS`           | `60`                 | How far ahead a transaction's deadline must be                                                                                                                                                                                         |
| `RELAYER_CONFIRMATIONS`                  | `1`                  | Blocks before a job shows `confirmed`                                                                                                                                                                                                  |
| `RELAYER_LOG_LEVEL`                      | `info`               | `debug`, `info`, `warn` or `error`                                                                                                                                                                                                     |
| `RELAYER_PAUSE_FILE`                     |                      | While this file exists, `POST /v1/relay` answers `paused` (503); fees, health and job status still answer                                                                                                                              |
| `RELAYER_SOLANA_URL`                     |                      | The operator's own relayer on Solana, such as `http://solana:8790`, asked whether a swap that arrives here left there                                                                                                                  |
| `RELAYER_STATS_PORT`                     |                      | Serve a read-only `GET /stats` (outcome counters, signing address, pause state) on loopback at this port, for the agent                                                                                                                |
| `RELAYER_STAKE_DAILY_LIMIT`              | `0`                  | Most of the stake token, in base units, that may go from the wallet into this relayer's own stake in 24 hours. `0`: never                                                                                                              |

Pick the fee per chain from the gas a relayed transaction uses: about 1.03 million gas on the local test chain (the
BLS12-381 pairing check is most of it). The relayer refuses a transaction whose fee would not cover its gas at the
current price (`fee_too_low` with `requiredFee`), so a fee set too low costs you requests, not money.

## Agent

`pnpm agent` runs the relayer as a child process and does what its owner would otherwise sit and do. It follows fixed
rules, with no AI model behind it and no cost per decision. Every minute it checks the public URL, the wallet, gas, every
RPC, the stake and the last confirmed transaction, and then:

- **Fee.** It sets the fee from the gas price, inside `FEE_MIN` and `FEE_MAX`. A higher price is followed at once, a lower
  one when the fee is more than 10% too high. It is the least the relayer takes. Wallets pay one price to every
  relayer that takes it, a fifth above this fee (ADR-0067), so a lower fee brings no more work and a much higher one puts
  this relayer last. A fee already quoted is honoured for another 15 minutes.
- **RPC.** Endpoints that are down, stuck or on another chain move behind the others.
- **Stake.** With `RELAYER_STAKE_DAILY_LIMIT` set, it registers the relayer once the wallet holds the minimum stake, and
  tops the stake up to `AGENT_STAKE_TARGET_PERCENT` of the minimum once burns have taken it under the minimum. The
  registry keeps listing it until `keepStake`, which leaves time for that.
- **Trouble.** It restarts a relayer that exits or stops answering. After `AGENT_MAX_FAILED_SUBMISSIONS` failures in a row
  it pauses, waits 15 minutes, and tries again with twice the wait each time, five times at most.
- **Danger.** If the relayer signs with another address than `AGENT_RELAYER_ADDRESS`, or an unstake starts that you did not
  announce with `AGENT_ALLOW_UNSTAKE=true`, it pauses at once and stays paused until you delete the pause file on the
  server.
- **You.** It sends alerts and a daily report of what came in and what went out to Telegram, and answers `/status`,
  `/fee`, `/report`, `/pause` and `/resume` from you alone. Alerts are also JSON lines on stdout, and go to
  `AGENT_ALERT_WEBHOOK` when it is set.

The agent never reads the key. The relayer process holds it, takes orders from the agent over the channel between the two
processes, and applies the limits above itself. The only transactions it signs besides relays put the wallet's own stake
token into its own stake; there is no order that pays anyone else, takes stake out or changes a limit.

| Variable                                            | Default   | Meaning                                                      |
| --------------------------------------------------- | --------- | ------------------------------------------------------------ |
| `AGENT_PUBLIC_URL`                                  | required  | The `https://` URL wallets use                               |
| `AGENT_RELAYER_ADDRESS`                             | required  | The hot wallet's address                                     |
| `RELAYER_PAUSE_FILE`, `RELAYER_STATS_PORT`          | required  | How the agent pauses and reads the relayer                   |
| `REGISTRY_RPC_URL`, `REGISTRY_ADDRESS`              |           | Turn on everything about the stake                           |
| `AGENT_FEE_MARGIN_PERCENT`                          | `10`      | Least profit over the gas used; above 44, wallets ask last   |
| `AGENT_GAS_PER_RELAY`                               | `2000000` | Gas the fee has to cover, a swap included                    |
| `AGENT_STAKE_TARGET_PERCENT`                        | `110`     | What a top-up brings the stake to, in percent of the minimum |
| `AGENT_MAX_FAILED_SUBMISSIONS`                      | `3`       | Failures in a row before it pauses                           |
| `AGENT_CHECK_INTERVAL_SECONDS`                      | `60`      | Time between checks                                          |
| `AGENT_TELEGRAM_TOKEN_FILE`, `AGENT_TELEGRAM_OWNER` |           | The bot's token and your user id                             |
| `AGENT_REPORT_HOUR_UTC`                             | `8`       | When the daily report is sent                                |
| `AGENT_ALERT_WEBHOOK`                               |           | A URL that takes each alert as JSON                          |

## Operator staking

Wallets offer only relayers that are active in RelayerRegistry: registered with a URL and staked with the registry's
`minStake` of its stake token. Burns may then take the stake down to `keepStake` before the listing ends; an unstake
that leaves less than `minStake` ends it at once. Everyone listed has the same chance of being picked, whatever they
stake. The registry is deployed once and lists relayers for every chain; register with the same key the relayer uses, so
the listed address is the one that receives the fees on every chain.

```sh
export REGISTRY_RPC_URL=https://...           # the registry's chain
export REGISTRY_ADDRESS=0x...                 # RelayerRegistry
export RELAYER_PRIVATE_KEY_FILE=/run/secrets/moor-relayer-key

pnpm registry status
pnpm registry register --url https://relay.example --amount <stake in base units>   # approves, then registers
pnpm registry stake --amount <more>
pnpm registry set-url --url https://new.example
pnpm registry request-unstake --amount <units>   # stops counting at once; unlocks after the registry's delay
pnpm registry cancel-unstake
pnpm registry withdraw                           # after the delay
```

The hot wallet then needs a little native coin on the registry's chain for these calls. Stake is never slashed; it is
the cost of being listed (see `RelayerRegistry.sol`).

## Security notes

- **Hot wallet.** It holds gas money only. It never holds user funds: the pool pays the fee to whoever submits, and the
  relayer never sends value with a transaction. Refill it from a separate wallet; keep `MIN_BALANCE` and
  `MAX_GAS_PRICE` at levels you are willing to lose in a bad hour.
- **Key handling.** Prefer `RELAYER_PRIVATE_KEY_FILE` (a file readable only by the service user, or a mounted
  secret). The key is never logged and never part of an error message.
- **What it accepts.** Only `Pool.transact` on the configured pools, only sends and withdrawals (deposits pull money
  from the sender, so they are refused), only with `extData.relayer == 0` and a fee at or above the quote and above the
  gas limit at the current gas price, only after an `eth_call` from the hot wallet at the fee per gas it will pay
  succeeds. A native-coin withdrawal or any `refund` to an address with code (a contract wallet, or an EIP-7702
  delegated account) is relayed like any other. The coin goes out with a plain call, so such a recipient can pass the
  simulation and revert once mined, at the relayer's cost. A Private Swap goes through `Pool.swap`, simulated with
  `eth_simulateV1`; it is refused when its simulated output runs less than `SWAP_MARGIN_BPS` above `minOut`, a
  provisional default while ADR-0030 leaves the relayer's swap handling open. Nothing is refused because of an earlier
  revert: a revert pays no fee and can be repeated, so what the hot wallet holds is what it can cost. A withdrawal, send
  or swap that pays its fee out of the amount (ADR-0049) goes through the `RelayRouter`, which reverts below the fee
  this relayer asks. Requests are checked side by side, five per chain at first and up to forty while the node keeps
  up; the transactions go out in the order they passed, at most 64 of them not yet mined, and what those on their way may cost is held back from the wallet's balance until they are mined.
  A transaction that its node has lost is handed in again as it was signed, so the ones after it do not wait for a gap.
  A request that waited more than 5 s behind others is dropped, since the wallet has moved on. When every RPC endpoint
  of a chain turns a question away for being one too many, the relayer pauses for up to about 1.5 s and asks again.
- **Front-running.** `extData.relayer` is zero, so the pool pays the fee to whoever submits first (ADR-0017). On a
  chain with a public mempool, anyone can copy a pending relay with a higher tip, take the fee, and leave this
  relayer's transaction to revert with `NullifierAlreadySpent`. The user loses nothing (the payment happens once); the
  operator pays the reverted gas, capped per transaction by `MAX_GAS_PRICE`. On such chains, point `RELAYER_<chainId>_RPC_URL` at a
  private transaction RPC or builder endpoint. Rollups whose sequencer keeps a private mempool are less exposed.
- **Abuse.** A per-client rate limit, a 32 KiB body limit, header and request timeouts, and at most 10,000 jobs in
  memory. A request that passes validation but fails simulation costs one `eth_call`.
- **Privacy.** Logs are JSON lines with job ids, chain ids, transaction hashes and error codes; never client
  addresses, headers or bodies. The rate limiter keeps a salted hash of the client address for one minute and then
  drops the table and the salt. Jobs live in memory for an hour. See "Privacy" in [docs/api.md](docs/api.md).
- **Restarts.** Jobs are in memory; a restart forgets them (status 404) while their transactions stay on chain.
- **Known limits.** There is no fee bumping yet: a transaction that gas outgrows stays in the mempool and holds up the
  hot wallet's later ones, and it is reported `failed` with `dropped` after 15 minutes even if it lands later. The
  simulation runs on the latest block at the real gas price, but a transaction can still revert once mined for
  reasons tied to the block it lands in (timestamp, coinbase, state changed by an earlier transaction); those cannot
  be ruled out before sending, and their gas is the operator's loss.

## Shared packages

The relayer uses `@moor/contracts` (the ABIs of the deployed contracts) at run time, pinned to a commit of
[moorcash-interface](https://github.com/moor-cash/moorcash-interface):

```json
"@moor/contracts": "github:moor-cash/moorcash-interface#9431897c8736c9fdcde28cf90fda70fc8d5bb591&path:packages/contracts"
```

To move to a newer version, change the commit in that line and run `pnpm install`. The packages ship TypeScript source,
which is why the service runs with `tsx`.

`@moor/shielded`, the wallet library, is needed by both relayers, the type check and the end-to-end test. The
images fetch it by themselves (`deploy/Dockerfile`); everywhere else it is a local link to
`../moor-interface`: clone moorcash-interface there at the pinned commit and run `pnpm install` in it.

## Tests

```sh
pnpm lint
pnpm typecheck
pnpm test        # unit tests: config, validation, rate limit, logging, the HTTP API against a fake chain, the agent
pnpm test:e2e    # local Anvil + real proofs, two to three minutes
```

The end-to-end test needs Foundry (`anvil`, `forge`), a Foundry project with the deployed contracts' sources in
`../moorcash-contract` (or `MOOR_CONTRACTS_DIR`), and the UNSAFE proving key that `pnpm --filter @moor/circuits
sol:fixtures` builds in `../moor-core` (or `MOOR_CORE_DIR`). It starts `anvil --hardfork prague` and deploys the
contracts the way the deployment scripts do: the Pool behind its proxy with its vault beacon, factory and Governance,
then the RelayerRegistry (4-day unstake delay) with its FeeForwarder and relay router. Only the verifier (UNSAFE), the
tokens, the swap venue and the price oracle of the stake burn are stand-ins. It starts this service in its own process
with Anvil account 5 as the hot wallet and registers and stakes it with the CLI code, next to a second listed relayer
that is broken on purpose.

What it checks:

- Alice (account 1) deposits ETH and USDC herself, then sends 250 USDC to Bob through the relayer with `RelayClient`.
  The transaction's sender is the relayer's hot wallet and it goes to the relay router; the hot wallet gained exactly
  `relayerFee` minus the gas it paid; a tenth of the fee was burned from its stake; the native vault accrued no MOOR fee
  on the relayer fee (ADR-0033); Bob's scanner finds the note.
- Failover: the broken relayer at the same fee answers 500 and the same proof goes to the real one. It then quotes less
  and never answers, and after the timeout the user is asked to accept the real relayer's higher fee and the send is
  proved again with it. A declined increase stops the send with `fee_increase_declined`, frees the notes and sends
  nothing to the real relayer.
- A native-coin payout to a contract is refused before any gas is spent, and a Private Swap goes through.
- Carol (account 3) holds only USDC in the pool. Her withdrawal and her private send each pay the relayer out of the
  USDC itself (ADR-0049).

A second test runs the agent as its own process from a wallet that is not listed: it asks for the stake, registers once
the wallet holds it, tops it up to the daily limit and no further, and sets the fee from gas, all with a dead RPC first in
the list.

Every process is stopped at the end.
