import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { PoolAccounts, loadPool, solanaAddress, solanaRpc, toBase58 } from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';

import { createLogger } from '../log';
import { proofCheck } from './proof';
import { SolanaRelayer } from './relayer';
import type { TokenPrice } from './relayer';
import { createSolanaServer } from './server';

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`set ${name}`);
  return value;
};

/** A key file as Solana's own tools write it: a JSON list of the 64 bytes, the first 32 of them secret. */
function secretFrom(file: string): Uint8Array {
  const bytes: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error('the key file has 64 numbers');
  return Uint8Array.from(bytes as number[]).slice(0, 32);
}

/** `mint=lamports:units`, separated by commas: what `units` of the token are worth. */
function pricesFrom(text: string): Map<SolanaAddress, TokenPrice> {
  return new Map(
    text
      .split(',')
      .filter(Boolean)
      .map((entry) => {
        const [, mint, lamports, units] = /^(\w+)=(\d+):(\d+)$/.exec(entry.trim()) ?? [];
        if (!mint) throw new Error(`not a price: ${entry}`);
        return [solanaAddress(mint), { lamports: BigInt(lamports!), units: BigInt(units!) }];
      }),
  );
}

const ADVANCE_EVERY_MS = 5_000;
/** The same while a deposit is on its way, so whoever made it does not wait. */
const LOOK_EVERY_MS = 1_000;

async function main() {
  const log = createLogger();
  // The spares come after the first, separated by commas.
  const rpc = solanaRpc(env('SOLANA_RPC_URL').split(','));
  const { ref, state } = await loadPool(
    rpc,
    solanaAddress(env('MOOR_SOLANA_PROGRAM')),
    solanaAddress(env('MOOR_SOLANA_POOL')),
  );
  const prices = pricesFrom(env('SOLANA_TOKEN_PRICES', ''));
  const relayer = new SolanaRelayer({
    rpc,
    pool: new PoolAccounts(ref),
    secret: secretFrom(env('SOLANA_KEY_FILE')),
    price: (mint) => Promise.resolve(prices.get(mint)),
    marginBps: BigInt(env('SOLANA_MARGIN_BPS', '2000')),
    priorityFee: BigInt(env('SOLANA_PRIORITY_FEE', '14000')),
    minBalance: BigInt(env('SOLANA_MIN_BALANCE', '20000000')),
    checkProof: proofCheck(state),
    log,
  });
  // Envelopes from before a restart are found now rather than by the first person who needs one.
  await relayer.closeOld();
  const server = createSolanaServer({
    relayer,
    pool: ref.pool,
    chainId: Number(state.chainId),
    tokens: [...prices.keys()],
    relayRateLimit: Number(env('RELAY_RATE_LIMIT', '30')),
    readRateLimit: Number(env('READ_RATE_LIMIT', '240')),
    trustProxyHops: Number(env('TRUST_PROXY_HOPS', '0')),
    log,
  });
  // Deposits come from wallets, which leave the hashing to whoever does it: this relayer looks for it. Each of these
  // shares one run with whoever calls it meanwhile, and none waits for another.
  void (async () => {
    for (let last = 0; ;) {
      if (relayer.expectsDeposit() || Date.now() - last >= ADVANCE_EVERY_MS) {
        last = Date.now();
        void relayer.finish();
        void relayer.closeOld();
        void relayer.settleUnknown();
      }
      await sleep(LOOK_EVERY_MS, undefined, { ref: false });
    }
  })();
  const port = Number(env('PORT', '8790'));
  server.listen(port, env('HOST', '127.0.0.1'), () =>
    log.info('listening', { port, relayer: toBase58(relayer.address), pool: toBase58(ref.pool) }),
  );
}

await main();
