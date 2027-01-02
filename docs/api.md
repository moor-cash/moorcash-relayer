# Relayer HTTP API, version 1

A relayer takes a proved MOOR transaction (a private send, a withdrawal or a Private Swap) and submits `Pool.transact`
(or `Pool.swap`) from its own hot wallet, so the user's 0x address never appears as the sender. The pool pays the relayer its fee from the user's
fee lane in the chain's native coin (ADR-0022 D8). This document is the contract between wallets (the MOOR app,
`RelayClient` in `@moor/shielded`) and any relayer implementation, this repository's included.

Anyone can run a relayer and list it in RelayerRegistry. MOOR runs one on the same terms as every other (ADR-0048).

A Moor Pool on Solana has a relayer of its own with an interface of its own: [solana.md](solana.md).

## Conventions

- Base URL: the URL the relayer registered in RelayerRegistry, with any path it has. Endpoints are appended to it:
  `https://relay.example/moor` serves `https://relay.example/moor/fees`.
- HTTPS only in production. Wallets refuse plain `http` except for `localhost` and `127.0.0.1` in local testing.
- JSON in both directions, UTF-8. Requests with a body send `content-type: application/json`.
- Integers that can pass 2^53 (amounts, field elements, deadlines) are **decimal strings**: no sign unless signed, no
  leading zeros, no exponent. `chainId` is a JSON number.
- Byte strings are `0x` hex with an even number of digits, any case. Addresses are 20-byte `0x` hex, any case.
- No authentication, no cookies, no API keys. Every response carries `access-control-allow-origin: *`; preflight
  (`OPTIONS`) allows `GET, POST` and the `content-type` header. Wallets call with `credentials: 'omit'`.
- Responses carry `cache-control: no-store` (except `/fees`, which may be cached for 60 s),
  `x-content-type-options: nosniff` and `referrer-policy: no-referrer`.
- Versioned paths (`/v1/...`) change only with a new version. `/fees` and `/health` are unversioned because the
  registry and the app read them as they are; their documents carry their own `version` field where it matters.

## GET /fees

The least the relayer takes per transaction, by chain and token. It may change as gas does. Wallets may pay more: the
app pays one price, worked out from gas, to every relayer that takes it (ADR-0067). The relayer fee is always paid in
the native coin, under the key `0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`. A fee is a fixed amount, never a
percentage.

```json
{
  "version": 1,
  "fees": {
    "84532": { "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": "200000000000000" }
  }
}
```

- Chain ids are decimal strings without leading zeros; token keys are lowercase addresses; fees are decimal strings
  in base units (wei for the native coin), at most 39 digits.
- Wallets skip a document over 16 KiB, with more than 64 chains or 64 tokens per chain, or with anything malformed.
- The fee is a promise, and a fee that was replaced is honoured for another 15 minutes: a relay request whose
  `extData.relayerFee` is at least that amount must not be refused for its fee alone, except when gas has risen so far that the fee no longer covers it (`fee_too_low` with `requiredFee`).

## GET /health

```json
{
  "status": "ok",
  "api": "v1",
  "relayer": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  "chains": [{ "chainId": 84532, "pools": ["0x..."], "fee": "200000000000000", "ready": true }]
}
```

`ready` is false while the relayer cannot reach the chain, its hot wallet is at or below its configured minimum, or
gas is above its limit. `status` is `ok` when every chain is ready, otherwise `degraded`. Balances are not shown.
The answer may be up to 15 s old, except for a pause: while the operator has paused the relayer the answer carries
`"paused": true` and `status` is `degraded` at once.

## POST /v1/relay

Submits one `Pool.transact(Transaction txn, ExtData extData, bytes[5] ciphertexts)`. The body carries exactly the
three arguments, plus the chain and pool. Every proof has four main outputs and one fee-lane output (ADR-0030 P3), so
commitments, ciphertext hashes and ciphertexts have five entries each:

```json
{
  "chainId": 84532,
  "pool": "0x...",
  "transaction": {
    "proof": "0x...",
    "root": "1234...",
    "nullifiers": ["...", "...", "..."],
    "commitments": ["...", "...", "...", "...", "..."]
  },
  "extData": {
    "recipient": "0x0000000000000000000000000000000000000000",
    "relayer": "0x0000000000000000000000000000000000000000",
    "extAmount": "0",
    "relayerFee": "200000000000000",
    "refund": "0",
    "moorFee": "0",
    "deadline": "1765400000",
    "token": "0x0000000000000000000000000000000000000000",
    "ciphertextHashes": ["0x...", "0x...", "0x...", "0x...", "0x..."],
    "swapDataHash": "0x0000000000000000000000000000000000000000000000000000000000000000"
  },
  "ciphertexts": ["0x...", "0x...", "0x...", "0x...", "0x..."]
}
```

| Field                      | Type       | Rule                                                                       |
| -------------------------- | ---------- | -------------------------------------------------------------------------- |
| `chainId`                  | number     | A chain this relayer serves                                                |
| `pool`                     | address    | A pool this relayer serves on that chain                                   |
| `transaction.proof`        | bytes      | Exactly 512 bytes (Groth16 A, B, C in EIP-2537 encoding)                   |
| `transaction.root`         | uint256    | Merkle root the proof was made against                                     |
| `transaction.nullifiers`   | uint256[3] | Main-lane inputs, then the fee-lane input                                  |
| `transaction.commitments`  | uint256[5] | Main-lane outputs 0 to 3, then the fee-lane output                         |
| `extData.recipient`        | address    | Withdrawal recipient; zero for a private send                              |
| `extData.relayer`          | address    | Must be zero: whoever submits receives the fee (ADR-0017)                  |
| `extData.extAmount`        | int256     | Zero (send) or negative (withdrawal, swap). Deposits are refused           |
| `extData.relayerFee`       | uint256    | At least the relayer's `/fees` quote for the chain's native coin           |
| `extData.refund`           | uint256    | Native coin for a withdrawal recipient's gas                               |
| `extData.moorFee`          | uint256    | MOOR fee of a withdrawal (0.15%) or swap (0.20%), in the main lane's asset |
| `extData.deadline`         | uint256    | Unix seconds; at least 60 s ahead of the latest block when received        |
| `extData.token`            | address    | Main lane's token for a withdrawal; zero for a private send or native coin |
| `extData.ciphertextHashes` | bytes32[5] | `keccak256` of each ciphertext                                             |
| `extData.swapDataHash`     | bytes32    | Zero, except on a swap: `keccak256(abi.encode(swapData))`                  |
| `ciphertexts`              | bytes[5]   | 1 to 1,024 bytes each (316 today)                                          |

### A place in line

With many requests at once, one that has waited behind others for 5 s is refused with `unavailable`. A wallet that can
wait asks for `POST /v1/relay?queue=1` instead. When its transaction has not gone out within 3 s, the answer has no hash:

```json
{ "id": "5f0c...", "queued": true }
```

The transaction keeps its place, is checked in full when its turn comes, and goes out after the ones before it, also
when the wallet is closed by then. `GET /v1/status/:id` says `pending` until that moment and `submitted`, with the hash,
after it. A transaction that is not sent after all is `failed`, and `error` is what the POST would have been answered
with. After a restart the job is a 404: the relayer has forgotten it, and the same request gets a new place. A relayer
that does not know `queue` ignores it.

### Private Swap (provisional)

A Private Swap (ADR-0030 P5) uses the same endpoint and the same fields, plus the two arguments `Pool.swap` takes
beyond those of `Pool.transact`. When `swapData` is present the relayer submits
`Pool.swap(txn, extData, swapData, ciphertexts, surplusCiphertext)` instead of `Pool.transact`. ADR-0030 leaves the
relayer API's swap request type open; this shape is provisional until it is ruled on.

```json
{
  "...": "every field above, with extData.swapDataHash non-zero",
  "swapData": {
    "tokenOut": "0x...",
    "minOut": "99000000",
    "path": "0x...",
    "surplusP": "1234...",
    "surplusCiphertextHash": "0x..."
  },
  "surplusCiphertext": "0x..."
}
```

| Field                            | Type    | Rule                                                                            |
| -------------------------------- | ------- | ------------------------------------------------------------------------------- |
| `swapData.tokenOut`              | address | Output token; zero for the native coin                                          |
| `swapData.minOut`                | uint128 | The total of the proof's output-asset notes and the router's `amountOutMinimum` |
| `swapData.path`                  | bytes   | A v3 path or a route of encoded calls, 43 to 8,192 bytes; the chain checks it   |
| `swapData.surplusP`              | uint256 | Owner part of the user's surplus note                                           |
| `swapData.surplusCiphertextHash` | bytes32 | `keccak256(surplusCiphertext)`                                                  |
| `surplusCiphertext`              | bytes   | 1 to 1,024 bytes (316 today)                                                    |

`swapData` and `surplusCiphertext` come together or not at all. Without them `extData.swapDataHash` must be zero; with
them it must equal `keccak256(abi.encode(swapData))`, or the request is refused with `bad_request`. A surplus
ciphertext that does not match its hash is refused with `ciphertext_mismatch`. On a swap `extData.token` is the input
token, `extData.extAmount` is minus the amount the router receives, and `recipient` and `refund` are zero. The relayer
fee comes from the fee lane, or from the swap's own route, which sells a part of the input and pays the relay router
(ADR-0049 T2; `extData.relayerFee` is then `0`). A relayer that sends through the relay router reads what it would be
paid from the simulation, so nothing in the body states it. A swap pays nobody outside the pool, so the native-payout
check below does not apply to it.

The simulation before sending matters more for a swap: a price move below `minOut` makes `Pool.swap` revert, and the
simulation catches it (`simulation_failed`, reason `Too little received` from the router) before the relayer spends
gas. Between the simulation and inclusion the price can still move; that revert costs the relayer the gas and pays it
no fee, and the notes stay unspent, so the same swap could be sent again and again. Two provisional defaults limit
this until ADR-0030's open point on the swap simulation step is ruled on:

- A swap is simulated with `eth_simulateV1`, which returns its logs, and is refused with `simulation_failed`, reason
  `slippage_too_tight`, unless the `amountOut` of its `SwapExecuted` event is at least
  `minOut * (10000 + RELAYER_<chainId>_SWAP_MARGIN_BPS) / 10000` (default 10, so 0.10% above `minOut`). A swap made
  with the app's default 0.50% price protection clears it; one with `minOut` at the quote itself does not. A chain
  whose RPC lacks `eth_simulateV1` cannot relay swaps (`unavailable`).
- A transaction that reverted once mined can be tried again at once, with the same notes. Reverts that a market, a
  token or a recipient's code can cause (swaps, token withdrawals, native coin sent to an address with code) are left
  out of the failures in a row that pause the relayer.
- Where the route pays the relayer, what it pays in the simulation must clear the quote by the same margin, unless it is
  exactly the quote.

A swap uses more gas than a send, so set a fee that covers one: the agent figures its fee on 2.0 million gas. Where the
fee does not cover the gas limit at the current gas price, the relayer answers `fee_too_low` with `requiredFee`. The gas
is held against the fee the call enforces, never against what the simulation happened to pay. A swap's call normally
enforces the lowest quote still honoured; when the gas costs more than that and the route pays enough in the simulation,
the relayer has the call enforce the gas instead. No transaction gets a gas limit above 6,000,000 (`simulation_failed`,
reason `too_much_gas`). Operators should send swaps through a private transaction route where the chain has one, since a
public mempool lets others trade against the swap up to `minOut` [unverified per chain].

### A fee paid out of the amount

A withdrawal, or a send without a private native note, can pay its relayer out of what it withdraws (ADR-0049 T1, T3).
Its proof names a one-time address as `extData.recipient`, and the body adds the terms that address was derived from:

```json
{
  "...": "every field above, without swapData",
  "terms": {
    "recipient": "0x...",
    "token": "0x...",
    "fee": "200000000000000",
    "sold": "61000000",
    "path": "0x...",
    "salt": "0x..."
  }
}
```

| Field             | Type    | Rule                                                                                    |
| ----------------- | ------- | --------------------------------------------------------------------------------------- |
| `terms.recipient` | address | Who gets the rest; zero for a send, where everything withdrawn is the fee               |
| `terms.token`     | address | Same as `extData.token`                                                                 |
| `terms.fee`       | uint256 | Native coin paid to the relayer; with `extData.relayerFee`, at least the `/fees` quote  |
| `terms.sold`      | uint256 | How much of the token is sold for the fee; zero for the native and wrapped native coin  |
| `terms.path`      | bytes   | From the token to the wrapped native coin, up to 8,192 bytes; `0x` when nothing is sold |
| `terms.salt`      | bytes32 | Random, so that every one-time address is new                                           |

The relayer submits `RelayRouter.withdraw(pool, txn, extData, ciphertexts, terms, minFee)`. The router recomputes the
address, so changed terms revert in the simulation. A relayer without `RELAYER_<chainId>_ROUTER` refuses with
`unsupported_transaction`, reason `router_required`. When a part is sold, the limit on swaps above applies here too:
the sale must raise the margin above `terms.fee` in the simulation.

`minFee` is the relayer's quote or the fee the request states, whichever is higher. The router reverts when less
arrives, burns the ADR-0043 share and pays the relayer everything that arrived.

A withdrawal that ends as a token in a Solana wallet carries `solanaOrder` instead of `terms`:

```json
{
  "solanaOrder": {
    "contract": "0x...",
    "terms": {
      "token": "0x...",
      "fee": "200000000000000",
      "maxBridgeFee": "1000000000000000",
      "maxBridgeBps": "4",
      "soldForNative": "61000000",
      "nativePath": "0x...",
      "stablePath": "0x...",
      "minStable": "99000000",
      "takeToken": "0x...",
      "minTake": "650000000",
      "receiver": "0x...",
      "orderKey": "0x...",
      "refundKey": "0x...",
      "deadline": "1900000600",
      "salt": "0x..."
    }
  }
}
```

These are the terms of the chain's `MoorSolanaOrders`, and `extData.recipient` is their one-time address. `takeToken`,
`receiver` and `orderKey` are 32-byte Solana keys. `terms.deadline` is the last second in which the order can be placed,
as Unix time. `terms.fee` is native coin for the relayer and has to meet the `/fees` quote like any other fee;
`extData.relayerFee` has to be zero. `terms.maxBridgeFee` is the most of the native coin the bridge may charge, and
`terms.maxBridgeBps` the most it may keep of the amount, in hundredths of a per cent. The relayer submits `MoorSolanaOrders.relay(txn, extData, ciphertexts, terms, minFee)`,
which withdraws, sells what the terms say, places the order and pays the fee, or reverts as a whole. The contract is the
one in `RELAYER_<chainId>_SOLANA_ORDERS`; without it, or for another `contract`, the relayer refuses with
`unsupported_transaction`, reason `solana_orders_required`. Where a part is sold for the stablecoin or for the fees, the
sale must raise the swap margin above `terms.minStable` or `terms.fee` in the simulation.

A swap between two chains keeps its money in one-time accounts of the chain's `MoorAccounts` on the way (ADR-0072). Whoever
holds an account's key signs an order for it, and the relayer sends the order:

```json
{ "chainId": 8453, "run": { "contract": "0x...", "data": "0x..." } }
```

`data` is the call `MoorAccounts.run(order, signature)`, at most 12 KiB. With the fields of a withdrawal in front of
`run`, the withdrawal and the order go out as one transaction, through Multicall3: both happen or neither does.
`extData.relayerFee` has to be zero then, since the order pays. `order.feeTo` has to be this relayer's address (`relayer`
in the signed document of `/fees`), and `order.fee` is the native coin the account pays it after everything else worked.

These orders differ a lot in size, so the fee follows the gas: the order has to pay the share of the `/fees` quote that
its gas limit is of 2,400,000, and at least the gas limit at the current gas price. A lower one is refused with
`fee_too_low`, and `requiredFee` says what this very order costs. Signing it again with that fee needs no new proof.

One order of a key is sent at a time; another one is refused with `conflict` until the first is confirmed or has failed. The
contract is the one in `RELAYER_<chainId>_ACCOUNTS`. Without it, or for another `contract`, the answer is
`unsupported_transaction`, reason `accounts_required`; for an order that pays somebody else the reason is `fee_to_another`.

The last step of such a swap can be handed in before its money is there, so that nobody has to keep a page open:

```json
{
  "chainId": 8453,
  "run": { "contract": "0x...", "data": "0x..." },
  "waitsFor": { "job": "5f0c1c8e9b7a4d2e8f6a1b3c4d5e6f70", "token": "0x...", "amount": "78708647" }
}
```

`job` is the `id` this relayer gave the swap's first transaction; a step for any other is refused with
`unsupported_transaction`, reason `no_departure`. For a swap that left Solana, `waitsFor` also has `"from": 101` and `job` is
the one the operator's own relayer there gave for the order of the bridge. This relayer asks that one, at
`RELAYER_SOLANA_URL`, and answers `unavailable` while it does not reply. The answer is its `id` with the `status` `waiting`. Once `amount`
of `token` (the zero address is the native coin) is at the account of the order's key, the order is sent under the rules
above. The same step may be handed in at several fees and amounts, up to twelve orders for one swap (`too_many`): the lowest
fee that pays for the gas of that moment goes, with the largest amount that is there, and the rest are dropped. A step that is refused is tried again with growing pauses,
until the order's deadline or for eight days. Where `RELAYER_PAUSE_FILE` is set, waiting steps are kept beside it in
`waiting.json` and outlive a restart.

Unknown fields are refused, at every level. The body is at most **32 KiB** (a real request is about 6 KB).

What the relayer does, in order: checks the shape; checks the chain and pool; checks `extData.relayer == 0`, that the
transaction is not a deposit, that the stated fee meets its quote, and that every ciphertext matches its hash; returns
the existing job if the exact same transaction is already in flight, or refuses one that spends a nullifier another
in-flight job spends; then, up to five requests at a time per chain, checks the deadline against the latest block, reads
the gas price (at most a second old) and checks it against its limit, simulates the call with `eth_call` from its hot
wallet at the fee per gas it will pay, estimates gas, checks the fee against the gas limit at the current gas price and
checks its balance, less what the transactions already on their way may cost; and sends, one transaction at a time per
chain. A request that waited behind others for more than 5 s in all is dropped: the wallet has moved on by then.

An address with code (a contract wallet, or an account delegated under EIP-7702, whose code starts with `0xef0100`) is
paid native coin like any other. The coin reaches it with a plain call, so its code can succeed in the simulation and
revert once mined (by checking `tx.gasprice`, the block or the coinbase), and the relayer then pays the gas for
nothing, as often as someone repeats it. The relayer accepts that cost. It ends at the configured minimum balance,
below which nothing is sent.

Success, HTTP 200:

```json
{ "id": "5f0c1c8e9b7a4d2e8f6a1b3c4d5e6f70", "txHash": "0x..." }
```

The transaction has been handed to the node when this answer is sent. Where the node lost its answer, it may not have
arrived: `status` tells. Posting the same body again returns the same `id`
and `txHash`, waiting for the first request to be sent if it is still in progress.

### Front-running

`extData.relayer` is zero, so the pool pays `relayerFee` to whoever submits the transaction first (binding ANY,
ADR-0017). On a chain with a public mempool anyone can copy a relayer's pending transaction with a higher tip, take
the fee, and leave the relayer's own transaction to revert with `NullifierAlreadySpent`. This costs the user nothing:
the payment still happens exactly once. It costs the operator the gas of the reverted transaction, which
`MAX_GAS_PRICE` caps per transaction. Operators on such chains should send through a private transaction RPC or a
builder endpoint; rollups whose sequencer keeps a private mempool are less exposed.

## GET /v1/status/:id

```json
{ "id": "5f0c...", "status": "confirmed", "txHash": "0x...", "blockNumber": "123456" }
```

| `status`    | Meaning                                                                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`   | Accepted, not yet sent: the POST is still being answered, or the transaction is held or in line                                                             |
| `submitted` | Sent; `txHash` is set                                                                                                                                       |
| `confirmed` | Mined and succeeded with the relayer's configured confirmations; `blockNumber` is set                                                                       |
| `failed`    | `code` is `reverted` (mined and reverted) or `dropped` (no receipt within 15 minutes, or never sent, in which case `error` says why); `reason` may say more |

Jobs are kept in memory for an hour after they are created; after that, or after a restart, the answer is 404 and the
chain is the record. `id` is 32 lowercase hex characters; anything else is a 404.

## GET /v1/list/:chainId

What this relayer makes of the pool's short list, a few bytes for each transaction from which a wallet can tell its own
([src/list/format.ts](../src/list/format.ts) has the format). A server hands the list out; the relayer reads the chain
itself, makes the list with its own code, and signs for what it got. Wallets use the list only as far as it is signed, so
neither the server nor a relayer can leave a payment out alone. Optional: a relayer without it answers 404.

`GET /v1/list/4663?groups=12`

```json
{ "groups": 12, "digest": "0x4358...", "signature": "0xf100..." }
```

- `groups` is how many of the list's first groups the digest is of: as many as were asked for or fewer, when the relayer
  has not read that far or keeps no more of an older part than the hash of each 16 groups.
- `digest` is the SHA-256 of the SHA-256 hashes of each 16 groups; the last of those may have fewer.
- `signature` is the hot wallet's EIP-191 signature of these lines, joined by line feeds, the address in lowercase:

```
Moor short list
Version: 1
Chain: 4663
Pool: 0x...
Groups: 12
Digest: 0x...
```

- 404 `not_found` for a chain whose list this relayer does not make, and while no group is full; 400 `bad_request` when
  `groups` is not a whole number from 1 up.

## Errors

Every error is JSON with the HTTP status below:

```json
{
  "error": {
    "code": "fee_too_low",
    "message": "the relayer fee is below this relayer's quote",
    "requiredFee": "200000000000000"
  }
}
```

`reason` is present on `simulation_failed` and carries the Pool's custom error name when the revert decodes (for
example `NullifierAlreadySpent`, `UnknownRoot`, `InvalidProof`, `Expired`). On `unsupported_transaction` it is
`router_required` when the fee is paid out of the amount and this relayer does not use the relay router. On a swap,
`simulation_failed` carries `slippage_too_tight` when the simulated output runs too close to `minOut` (see Private
Swap). `requiredFee` is present on `fee_too_low`.

A relayer's error never ends a wallet's attempt: a wallet cannot tell an honest refusal from a relayer that refuses
to keep it from reaching the next one. Every error moves the wallet to the next relayer, up to the number it is
willing to try. The wallet's own `eth_call` before the first relayer sees the transaction is what catches a
transaction that is wrong in itself. The last column says what the code means for the wallet.

| Code                           | HTTP | Meaning                                                                    | For the wallet                                             |
| ------------------------------ | ---- | -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `bad_request`                  | 400  | Malformed JSON or a field breaks the rules above                           | Next relayer                                               |
| `payload_too_large`            | 413  | Body over 32 KiB                                                           | Next relayer                                               |
| `unsupported_media_type`       | 415  | Not `application/json`                                                     | Next relayer                                               |
| `unsupported_chain`            | 400  | This relayer does not serve the chain                                      | Next relayer                                               |
| `unsupported_pool`             | 400  | This relayer does not serve the pool                                       | Next relayer                                               |
| `relayer_must_be_zero`         | 400  | `extData.relayer` is not zero                                              | Next relayer                                               |
| `unsupported_transaction`      | 400  | A deposit, or a fee paid out of the amount without the router (`reason`)   | Next relayer; if all refuse, send from the user's wallet   |
| `fee_too_low`                  | 400  | Below the quote, or below what its gas costs right now (`requiredFee`)     | The same relayer once more at `requiredFee`, then the next |
| `deadline_too_soon`            | 400  | `deadline` is less than 60 s ahead                                         | Next relayer; if all refuse, prove again                   |
| `ciphertext_mismatch`          | 400  | A ciphertext does not hash to its `ciphertextHashes` entry                 | Next relayer                                               |
| `simulation_failed`            | 422  | `eth_call` reverts; see `reason`                                           | Next relayer; check the pool first if it may have landed   |
| `conflict`                     | 409  | Another in-flight transaction here spends one of these nullifiers          | Next relayer                                               |
| `rate_limited`                 | 429  | Too many requests from this client; `retry-after` header in seconds        | Next relayer; the last one again after a pause             |
| `gas_price_too_high`           | 503  | Gas is above the relayer's limit                                           | Next relayer                                               |
| `insufficient_relayer_balance` | 503  | The hot wallet cannot pay for gas                                          | Next relayer                                               |
| `unavailable`                  | 503  | The relayer cannot reach its node, is full, or the request queued over 5 s | Next relayer; the last one again after a pause             |
| `paused`                       | 503  | The operator has paused relaying; fees, health and job status still answer | Next relayer                                               |
| `not_found`                    | 404  | Unknown path or job                                                        |                                                            |
| `method_not_allowed`           | 405  | Wrong method; `allow` header lists the right one                           |                                                            |
| `internal`                     | 500  | Anything else                                                              | Next relayer                                               |

## Limits

- Body: 32 KiB. Proof: 512 bytes. Each ciphertext: 1 to 1,024 bytes.
- Rate limit per client per minute: relay requests (default 30) and everything else (default 120), configurable.
  An IPv6 client is its whole /64, so one connection has one allowance.
- Headers must arrive within 10 s and the whole request within 60 s. A body that passes 32 KiB is answered with 413
  at once and the connection closed; the rest is not read.

## Failover (what wallets do)

A wallet sends a transaction to **one relayer at a time**, among the active relayers that quote the chain's native coin.
It works out one price for all of them from the gas price it reads and the router's burn: 2,000,000 gas with a fifth of
headroom on the gas and a fifth on its price, plus the burn, rounded up to two digits, and at most 1.5 times the highest
fee quoted (MOOR ADR-0067). A quote up to that price is raised to it, and per transaction the wallet draws one of those
relayers at random, each with the same chance: neither stake nor a lower quote brings more work. Failover tries the rest
of them in the order drawn, then the relayers that ask for more, from the lowest fee up. A wallet that cannot read the
gas price pays each relayer its own quote and draws evenly among those within 1.2 times the cheapest. A fresh draw per
transaction keeps a wallet from being pinned to one relayer. When the next relayer charges more than the fee the user
accepted, the wallet shows the new fee and goes on only if the user confirms; an equal or lower fee goes ahead without
asking. Before the first relayer sees it, the wallet runs the transaction with `eth_call` on its own RPC; a revert there
ends the attempt. After that, it moves to the next relayer when the POST is not answered within about 8 s, is answered
with any error, the job ends `failed`, or the transaction does not show up on chain in time.

The wallet does not take a relayer's word for the outcome. `confirmed` counts only once the wallet's own RPC shows
the transaction's nullifiers spent in the pool (`Pool.isSpent`); a relayer that claims success without it is dropped
at the deadline like one that never answered.

The relayer fee is bound in the proof, so the wallet proves again when the next relayer's fee differs and resends the
same proof when it does not. A relayer that was given an earlier version may still submit it, so every new version
must spend at least one note of each earlier one; then at most one version can land. If proving again picks other
notes (a new incoming note changed the selection), the wallet stops with `conflict` rather than risk paying twice.

After any failure while a relayer may still hold an earlier version, the wallet checks the pool for each version's
nullifiers. If one landed through a relayer that accepted it, that is the result. If it landed through a relayer that
never answered, the wallet reports `unknown_outcome`: the payment went through, its hash is unknown, and the app
rescans rather than offering a retry.

Wallets refuse plain `http` relayer URLs except `localhost` and `127.0.0.1`, and those only when local testing is
switched on.

## Privacy

What a relayer sees: the request's IP address, the time, and the transaction itself, which is public once it is on
chain (nullifiers, commitments, ciphertexts, the fee, and for a withdrawal the recipient, token and amount). It does
not see the sender's 0x address, the notes' values on a private send, or who the recipient of a send is.

What a relayer must not do: keep IP addresses, log request bodies or headers, or link requests to each other beyond
what rate limiting needs. This implementation counts requests under a salted hash of the address that changes every
minute and is never written anywhere; its logs hold job ids, chain ids, transaction hashes and error codes.

What users can do: the IP address is the one link a relayer can see. Reaching the relayer through Tor or a VPN keeps
the relayer from tying the transaction to the user's network address. The status poll comes from the same address as
the POST, so it should take the same route.
