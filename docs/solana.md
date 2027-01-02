# The relayer for Solana

A process of its own (`pnpm start:solana`, `src/solana/main.ts`) for one Moor Pool on Solana. It does for that pool what
the relayer of the other chains does for theirs, and three things more: it hashes notes into the tree, it writes a
payload down on chain where no transaction has room for it, and it makes token accounts. It has its own key, its own port
and its own HTTP interface, which this document describes for wallets first and for operators after that.

## Conventions

The ones of [api.md](api.md#conventions), with these differences:

- Addresses, signatures and tokens are base58. SOL is `11111111111111111111111111111111`.
- `payload` is lower-case `0x` hex: the bytes the pool's program takes.
- Amounts are in lamports, or in the smallest unit of the token.

## GET /v1/solana

What this relayer serves and asks.

```json
{
  "version": 1,
  "chainId": 104,
  "pool": "7xDF...",
  "relayer": "B7b7...",
  "fees": {
    "11111111111111111111111111111111": {
      "transaction": "2500464",
      "tokenAccount": "1786050",
      "vault": "3492900"
    },
    "EPjF...": { "transaction": "150585", "tokenAccount": "107561", "vault": "210353" }
  },
  "sponsor": {
    "perSol": { "1111...": "1200000000", "EPjF...": "72270000" },
    "priorityFee": "14000"
  },
  "middles": { "So11...": ["9xQe..."], "EPjF...": ["4Nd1..."] }
}
```

`tokenAccount` comes on top of `transaction` when a withdrawal pays a token to a wallet that has no account for it. A
wallet that has one never pays it. `vault` comes on top when a swap is the first to bring a token into the pool: the
relayer opens the pool's account for it in the same transaction.

`sponsor` is for [transactions of one-time keys](#post-v1solanasponsor): what it asks for each SOL they cost it, by token and
with its margin in it, and what it pays itself for a place in a block.

`middles` are token accounts of the pool's swap authority, by token. A swap through two pools needs one of them for what
passes from the first to the second. They are empty between swaps, and a wallet checks that each belongs to that
authority and holds nothing (`canPassThrough`).

The fees follow the network's price for an account, which is read every ten minutes, and the prices of the tokens. A fee
that was replaced by a higher one is honoured for another 15 minutes. A token that is missing here is not taken as a fee,
which can change at any time; SOL is always here.

## GET /v1/solana/tokens/:mint

Where a token trades that is not in Moor's list, so that a wallet has to ask no other server about it.

```json
{
  "mint": "7GCi...",
  "pools": [{ "venue": "amm4", "address": "FRhB..." }],
  "fees": { "transaction": "5964842135", "tokenAccount": "4260797817", "vault": "8332549997" }
}
```

`pools` are Raydium pools of the token with SOL or USDC, at most three of each, and none when there are none. Only their
addresses come from Raydium's list. A wallet reads from the chain what they hold, and decides on that.

`fees` is there when the relayer takes its fee in this token: its pools have to be deep enough for $1,000 to go in and
out again with a loss of less than 10%, and the relayer may not hold more than half a SOL's worth of it already. Read
at most once a minute for each token.

Whoever makes a token can make it worthless again after a fee was paid in it. So payments that bring the relayer nothing
but such tokens may cost it `SOLANA_COIN_BUDGET` lamports in 24 hours, all of them together. After that it takes its fee
in SOL and in listed tokens only, and answers `unsupported_transaction` with the reason `fee_token` to the others.

One visitor can ask for 20 tokens a minute that nobody asked for before, and all of them together for 100. One the
relayer knows already is answered from memory when there is more to read than that.

## POST /v1/solana/relay

Sends a private send, a withdrawal or a swap.

```json
{
  "payload": "0x...",
  "accounts": [{ "address": "...", "writable": true }],
  "tokenProgram": "...",
  "tokenProgramOut": "..."
}
```

The payload has to name this relayer, by the `address` of [its status](#get-v1solanastatus): bit 7 of the byte for the
kind is set, and the proof was made for that address. The pool then takes the payment from this relayer and from nobody
else, so its fee cannot be taken by someone who saw the payment on its way. A payload that names nobody is refused with
`bad_request`, one that names another relayer with `simulation_failed` and `66`.

`accounts` are those of a swap's route, in the order of its flags. The two programs are optional, for tokens of the newer
token program.

The answer is a job, usually within two seconds and with the payment already on chain:

```json
{ "id": "4f0c...", "status": "landed", "signature": "5KtP...", "slot": 312345678 }
```

**An error means that this relayer has not sent the payment. A job means that it is out, whatever its status.** The
relayer tries every payment on its node before it sends it, so an error costs nobody anything. Before it refuses one it
looks for its notes on chain: it may have sent the same payment before it was started again. Then the answer is a job
that has `landed`, with the signature from then. Answers about the relayer rather than the payment can come without that look: `paused`, `conflict`, `rate_limited`
without a `reason`, and `unavailable` or `insufficient_relayer_balance` while no node answers. A wallet that already got
a job for the same payment, or no answer at all, then looks for its notes itself.

The same request has one job for an hour, however often it is posted, also while it is being sent. So a wallet that lost
the answer can post the same body again without a risk. A payment that failed for good can be posted again too, and is
sent anew.

### When many come at once

Every payment writes to the same accounts of the pool, so the network takes about 13 of them a second. The relayer has up to
64 on their way at a time, fewer while its node turns questions away, and the others wait their turn in the order they came.

Ask for `POST /v1/solana/relay?queue=1` to wait for as long as that takes. A payment without a turn after 3 s is answered
with the `status` `waiting`. Ask for its job every few seconds: it becomes `sending` when its turn comes, and `failed` with
`deadline_too_soon` when its deadline comes first, in which case nothing was sent. A payment that no node takes is tried
again by itself. After a restart the job is gone (`not_found`), and the same body can be posted again.

Without `queue=1` the answer after 3 s says `sending`, without a `signature` until it is sent. After a minute in line such a
payment is given up on and its job is `failed` with `unavailable`. With 7,000 in line the next one gets `unavailable` at once.

Until its deadline, this relayer can still send a payment it was given. A wallet that wants to be sure that it is over
waits for the deadline, or spends one of its notes in another payment.

## POST /v1/solana/sponsor

Pays the network for a transaction of a one-time key, which is how a swap between chains leaves Solana and arrives there. Such
a key holds a token and no SOL. It signs a transaction that names this relayer as the one who pays, and that pays the relayer
back.

```json
{ "transaction": "AgAAAA..." }
```

`transaction` is base64, in the small format or the large one, with the key's signature in the second place and zeros in the
first. The answer is a job, followed like one of a payment. An error means that nothing was sent and that the relayer's
signature has left it for no one but its own node.

The relayer adds up what the transaction costs it from the instructions, not from a trial of it:

| Counted               | As                                                                               |
| --------------------- | -------------------------------------------------------------------------------- |
| Signatures            | 5,000 lamports for each of the two                                               |
| Priority fee          | In full, and no more than about four times its own                               |
| SOL it sends          | In full, less what the same transaction sends back to it                         |
| Token accounts        | The rent of each one it is named to pay for, whether or not there is one already |
| Accounts closed to it | Taken off, at today's rent                                                       |

The fee has to be worth that times the margin: a `transferChecked` into the relayer's own account for one token it has a
price for, or more SOL sent back than it lent. `fee_too_low` comes with the `requiredFee`.

It signs only when its address appears where one of Solana's own programs does a known thing with it: paying for a token
account of the classic token program, owning one, sending or getting SOL, or getting the rent of a closed account. Other
refusals, all `unsupported_transaction`:

| `reason`          | Meaning                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `touches_relayer` | Its address is somewhere else, or the transaction uses a nonce, with which it could be held back and sent later |
| `program`         | It calls a program other than Solana's own, the pool's, those of the bridges and Raydium's                      |
| `cost`            | It costs more than 0.03 SOL. A bridge's dearest order takes half of that                                        |
| `priority_fee`    | It outbids everybody                                                                                            |
| `fee_token`       | This relayer takes no fee in that token                                                                         |

Transactions that take addresses from a lookup table are refused with `bad_request`. `simulation_failed` has the number of the
instruction and the error of its program as its `reason`, such as `3:1`, or `blockhash` for one that is too old.

One transaction of a key is on its way at a time (`conflict`). A key whose transactions failed on chain three times waits
before the next one (`rate_limited`, `failed_before`). Each of those costs the relayer its signatures and the priority fee: a
key can move its money away between the trial and the block. The rate limit for each client is what bounds that.

### The last step of a swap, signed ahead

An ordinary transaction is good for about a minute, and money from another chain can take longer. So the last step of a
swap goes by a nonce account of this relayer's: it stays good until the relayer sends it, and nobody has to keep a page open.

`POST /v1/solana/nonce` lends one for three minutes:

```json
{ "from": 8453, "job": "5f0c1c8e9b7a4d2e8f6a1b3c4d5e6f70" }
```

`job` is what the operator's relayer of the chain `from` called the transaction that sent the money; without `from` it is a
sponsored one of this relayer that handed money to a bridge. Each swap gets two at most (`too_many`), and one that did not
leave gets none (`no_departure`). The answer has the account and the value it holds, both in base58:

```json
{ "nonce": "9SENqjPB...", "value": "4vJ9JU1b..." }
```

The key signs a transaction that names `value` instead of a recent blockhash, and whose first instruction advances `nonce`
with the relayer as its authority. It goes to `POST /v1/solana/sponsor` with what it waits for:

```json
{
  "transaction": "gQIAAA...",
  "nonce": "9SENqjPB...",
  "waitsFor": { "account": "7Yp3...", "amount": "78708647" }
}
```

`account` is the key itself for SOL, or its account of a token. The answer is an `id` with the `status` `waiting`. Once
`amount` is there, the transaction is sent under the rules above. Up to four with the same nonce may be handed in, signed
by the same key for the same account at several fees and amounts. Of those whose `amount` is there, the one with the lowest
fee that pays for the moment goes, and the others can never land after it.

The relayer keeps them for eight days. It has fifty of these accounts at most, each made when it is first needed and worth
about 0.0015 SOL. With all of them in use, a swap that has waited longer than half an hour makes room for a new one. Where
`RELAYER_PAUSE_FILE` is set they are kept beside it in `solana-waiting.json` and outlive a restart.

## GET /v1/solana/jobs/:id

| `status`  | Meaning                                                                                                  | More fields                 |
| --------- | -------------------------------------------------------------------------------------------------------- | --------------------------- |
| `waiting` | Kept until its money is there, or in line. Ask again in a few seconds                                    |                             |
| `sending` | On its way. Ask again in a second                                                                        | `signature`                 |
| `landed`  | On chain                                                                                                 | `signature`, `slot`         |
| `failed`  | Not on chain, and this relayer sends it no more                                                          | `error`, mostly `signature` |
| `unknown` | It may be on chain and no node can tell. The relayer goes on asking, and it becomes `landed` or `failed` | `error`, mostly `signature` |

A job that hands money to a bridge also has `"departs": true`.

```json
{
  "id": "4f0c...",
  "status": "failed",
  "signature": "5KtP...",
  "error": {
    "code": "simulation_failed",
    "message": "the pool refuses this transaction",
    "reason": "98"
  }
}
```

`signature` is there as soon as it is sent, so a wallet can follow the transaction itself. `error.reason` is the
one of the table below. While a job is `unknown` its `error` is `{"code": "unavailable", "message": "..."}`: never treat
that as a refusal, and look for the notes on chain. Jobs are kept for an hour and forgotten when the relayer is started
again; posting the payment again finds it then.

## POST /v1/solana/deposit

Writes the payload of a deposit where a small transaction can point at it, for wallets that cannot sign one with a proof
in it. The wallet sends the deposit itself.

```json
{ "payload": "0x...", "depositor": "...", "tokenProgram": "..." }
```

`depositor` is the wallet that will sign, and optional. With it, one that has too little is told so before it signs
anything. `tokenProgram` is for tokens of the newer token program.

```json
{ "envelope": "9hQz...", "writer": "B7b7..." }
```

The relayer pays for this and is not paid for it, so it tries the deposit as a whole first and writes down only what the
pool would take. The envelope stays for five minutes; then the relayer takes its rent back. The same payload gets the
same envelope. One client has 8 open at most and all of them together 40, and they hold a fifth of the relayer's SOL at
most. `unavailable`,
`rate_limited`, `insufficient_relayer_balance` and `paused` say nothing about the deposit itself: the wallet can write
the envelope on its own.

## GET /v1/solana/history?from=0

What a wallet reads to find its notes, ready made: a node gives it one transaction at a time.

```json
{
  "records": [
    { "leaf": 0, "slot": 312345678, "signature": "5KtP...", "time": 1700000000, "data": "AQID..." }
  ],
  "next": 1250
}
```

The records are the pool's own, oldest first, from the transaction whose first note has the place `from` in the tree or
from the next one after it; `data` is one record in base64. A page has 250 of them at most, and `next` is the `from` of
the next page or `null`. The newest are up to ten seconds old, and after a start without `SOLANA_HISTORY_FILE` the list
is empty until all of it has been read once.

It is the same for everybody. A wallet should ask from a round number, so its question does not say how far it had read,
and it must not take the answer on trust: the records have to lead to the running hash in the pool's tree
(`solanaSource` of `@moor/shielded` does this, and asks a node for what is missing or wrong).

## GET /health

```json
{ "status": "ok", "ready": true, "address": "B7b7...", "lamports": "1999000000", "waiting": "0" }
```

`ready` is false when the relayer could not pay for one more payment above its floor, or when no node answers; the
numbers are then missing. `waiting` counts notes that are not under a root yet. `status` is `ok` or `degraded`, and
`"paused": true` is there while the operator has paused it. The answer is up to 15 s old, except for a pause.

## Errors

The form, the codes and their HTTP status are those of [api.md](api.md#errors). What `reason` can be:

| Code                      | `reason`        | Meaning                                                                                                                        |
| ------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `simulation_failed`       | a number        | The pool's own error: `54` expired, `55` unknown root, `66` invalid proof, `67` its notes went into another payment, and so on |
| `simulation_failed`       | `token_account` | The recipient's token account cannot be made, or belongs to somebody else                                                      |
| `simulation_failed`       | `rent`          | It would leave an account with less than Solana asks for                                                                       |
| `simulation_failed`       | `balance`       | The depositor does not have this much. Only for a deposit that names its depositor                                             |
| `unsupported_transaction` | `fee_token`     | A part of the fee is in a token this relayer does not take                                                                     |
| `rate_limited`            | `failed_before` | These notes failed on chain three times. `retryAfter` says in how many seconds they are taken again                            |

`rate_limited` always carries `retryAfter`, in seconds, next to the header `retry-after`. `fee_too_low` carries
`requiredFee`. `conflict` says that another payment with one of these notes is on its way.

## Limits

- Body: 32 KiB. Path: 200 characters.
- Per client per minute: payments and deposits together (30) and everything else (240). An IPv6 client is its whole /64.
- Notes whose payment fails on chain are taken three times. Then they wait 20 seconds, and twice as long after every
  further failure, an hour at most. Whoever arranges for a payment to pass its trial and fail in the block makes the
  relayer pay each time.

## What it logs

Job ids, slots, error codes and trouble with its nodes. Never an address, an amount, a signature, a note, a client or a
payload, and nothing of what a node says about an error, which may name an account. The one exception is the line at the
start, which names the relayer's own account and the pool. With `RELAYER_LOG_LEVEL=warn`, as MOOR runs its relayers, job
ids of payments that worked are left out too.

## Running it

It needs a Solana node, the program and the pool, and a key of its own with some SOL. The fee pays for the records of
the spent notes, for sending, and for the hashing after it. What the SOL is for is the rent of open envelopes, which
comes back: with half a SOL about 15 deposits can be open at once, at 2,575 lamports a byte.

On a server that `install.sh` set up behind the Cloudflare Tunnel, one command adds it:

```sh
bash /opt/moor-relayer/deploy/add-solana.sh
```

It makes a key in `deploy/secrets/solana.key`, writes the settings to `deploy/.env.solana` and starts a second container
beside the first, which keeps its own settings and key. To the first one's settings it adds each chain's
`MoorSolanaOrders`, so that it sends swaps to Solana too. Then it prints the wallet that needs SOL. In the tunnel, add a
hostname of its own for it with the service `http://solana:8790`. Run it again to update both. Its log is
`docker compose logs solana`, and `docker compose exec solana touch /var/lib/moor-relayer/paused` pauses it.

Anywhere else it runs from a checkout, with moorcash-interface next to it ([README](../README.md)), under a service such as
the one below.

- **One process per key.** Two would count the same places for envelopes and close each other's.
- **Under something that starts it again**, such as systemd or Docker. It forgets its jobs then and nothing else: open
  envelopes are found again, and payments that were on their way are found on chain when they are posted again.
- **After an upgrade of the program that brings a new proof key**, put that key in `src/solana/vk_bls12381_20.bin`.
  Until then swaps with a long route are refused with `66`, and everything else works.

```ini
# /etc/systemd/system/moor-relayer-solana.service
[Service]
User=moor-relayer
WorkingDirectory=/opt/moor-relayer
EnvironmentFile=/etc/moor-relayer/solana.env
ExecStart=/usr/bin/node --import tsx src/solana/main.ts
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

A wrong setting ends the start with exit code 2 and one line that says which.

| Variable                      | Default              | Meaning                                                                                           |
| ----------------------------- | -------------------- | ------------------------------------------------------------------------------------------------- |
| `SOLANA_RPC_URL`              | required             | Nodes, comma separated, asked in this order until one answers                                     |
| `SOLANA_ARCHIVE_URL`          |                      | A node that keeps every transaction. Asked only for old ones that the nodes above have dropped    |
| `MOOR_SOLANA_PROGRAM`         | required             | The pool's program                                                                                |
| `MOOR_SOLANA_POOL`            | required             | The pool                                                                                          |
| `SOLANA_KEY_FILE`             | required             | The relayer's key, as `solana-keygen` writes it: 64 numbers in JSON                               |
| `SOLANA_MARGIN_BPS`           | `2000`               | What it asks above its cost, in hundredths of a percent                                           |
| `SOLANA_PRIORITY_FEE`         | `14000`              | Lamports for a place in the block, per transaction                                                |
| `SOLANA_MIN_BALANCE`          | `20000000`           | Lamports it keeps for the tree's work. With less it takes no payment and no deposit on            |
| `SOLANA_COIN_BUDGET`          | `200000000`          | Lamports a day it spends on payments whose fee is only in a token that is not listed              |
| `SOLANA_TOKEN_PRICES`         |                      | Tokens it takes as a fee, as `mint=lamports:units,...`: what so many units are worth in lamports  |
| `SOLANA_TOKEN_PRICES_FILE`    |                      | A file with the same, one per line or comma separated, read every minute. It wins over the above  |
| `SOLANA_TOKEN_PRICES_MAX_AGE` | `86400`              | Seconds after which a file that nobody has written to no longer counts                            |
| `SOLANA_POOL_LIST`            | Raydium's own        | Where to ask for the pools of a token that is not listed                                          |
| `SOLANA_HISTORY_FILE`         |                      | Where to keep what it has read of the pool, so a restart does not read it from the node again     |
| `RELAYER_HOST` / `_PORT`      | `127.0.0.1` / `8790` | Listen address                                                                                    |
| `RELAYER_RATE_LIMIT`          | `120`                | Payments and deposits per client per minute                                                       |
| `RELAYER_READ_RATE_LIMIT`     | `240`                | Other requests per client per minute                                                              |
| `RELAYER_TRUST_PROXY_HOPS`    | `0`                  | Reverse proxies in front. **Behind a tunnel this is 1**: with 0 all users share one limit         |
| `RELAYER_LOG_LEVEL`           | `info`               | `debug`, `info`, `warn` or `error`                                                                |
| `RELAYER_EVM_URL`             |                      | The operator's own relayer of the other chains, asked whether a swap that arrives here left there |
| `RELAYER_PAUSE_FILE`          |                      | While this file exists, payments and deposits are answered with `paused` (503)                    |

The names this relayer had before (`HOST`, `PORT`, `RELAY_RATE_LIMIT`, `READ_RATE_LIMIT`, `TRUST_PROXY_HOPS`) still work
where the new ones are not set.

**Prices.** The tokens of Moor's list are priced from their Raydium pools, read from the node every minute, and others
the same way when somebody asks. There is nothing to set for that. A price set here goes before the one of the market.
With `SOLANA_TOKEN_PRICES` alone they stay as they were at the start, so a token that falls costs the relayer
money. Let something you trust write the file instead. A file that is missing or half written changes nothing until it is
too old, and then its tokens are no longer taken; payments in SOL go on. A price that more than doubles or halves between
two reads takes that token out until the file is back in range or the relayer is started again.

**What to watch.** `/health` for `degraded`, and these warnings in the log:

| Line                                                    | What to do                                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `it is short of SOL and takes nothing on`               | Send it SOL                                                                                  |
| `a proxy is in front: ...`                              | Set `RELAYER_TRUST_PROXY_HOPS`                                                               |
| `the history cannot be read`, `... cannot be saved`     | Look at its node, or at the folder of `SOLANA_HISTORY_FILE`. Wallets read the node meanwhile |
| `the market cannot be read`, often                      | Its node is behind or refuses large requests. The last prices count until it can be read     |
| `the tree does not move`                                | Its node is behind or wrong. It tries again by itself, more slowly each time                 |
| `relay failed`, many in a row                           | Somebody may be making payments fail on purpose, or the priority fee is too low              |
| `a price moved too far at once; ...`                    | Look at the file. Start the relayer again if the price is right                              |
| `node trouble`, `advance failed`, `rents unread`, often | Add another node to `SOLANA_RPC_URL`                                                         |
