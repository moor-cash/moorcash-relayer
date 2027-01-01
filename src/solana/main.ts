import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { solanaChain } from '@moor/shielded';
import {
  PoolAccounts,
  WRAPPED_SOL,
  loadPool,
  solanaRpc,
  solanaSource,
  toBase58,
} from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';
import { LISTED_TOKENS } from '@moor/shielded/solana-tokens';
import { zeroAddress } from 'viem';

import { ConfigError } from '../config';
import { evmJobs, hasDeparted } from '../departures';
import { createLogger } from '../log';
import type { Logger } from '../log';
import { isPaused } from '../pause';
import { Coins } from './coins';
import { loadSolanaConfig } from './config';
import type { SolanaConfig } from './config';
import { History } from './history';
import { MarketPrices, readMarket } from './market';
import { Prices } from './prices';
import { proofCheck } from './proof';
import { raydiumPools } from './raydium';
import { nameOf } from './refusal';
import { SolanaRelayer } from './relayer';
import { createSolanaServer } from './server';

const TICK_EVERY_MS = 5_000;
/** The same while a deposit is on its way, so whoever made it does not wait. */
const LOOK_EVERY_MS = 1_000;
const PRICES_EVERY_MS = 60_000;
const HISTORY_EVERY_MS = 10_000;

const isListed = (mint: SolanaAddress) =>
  mint === zeroAddress || LISTED_TOKENS.some((token) => token.mint === mint);

async function main(): Promise<void> {
  let config: SolanaConfig;
  let log: Logger;
  let prices: Prices;
  try {
    config = loadSolanaConfig();
    log = createLogger(config.logLevel);
    prices = new Prices({ fixed: config.prices, file: config.pricesFile, log });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
  const rpc = solanaRpc([...config.rpcUrls]);
  const { ref, state } = await loadPool(rpc, config.program, config.pool).catch(
    (error: unknown) => {
      log.error('the pool cannot be read', { error: nameOf(error) });
      process.exit(1);
    },
  );
  const pool = new PoolAccounts(ref);
  const market = new MarketPrices();
  const lookAtMarket = () =>
    readMarket(LISTED_TOKENS, (addresses) => rpc.accounts(addresses)).then((list) =>
      market.take(list),
    );
  // What it finds now also decides whether swaps can go through two pools, so it does not start without.
  await lookAtMarket().catch((error: unknown) => {
    log.error('the market cannot be read', { error: nameOf(error) });
    process.exit(1);
  });
  const [usdc] = LISTED_TOKENS;
  const coins = new Coins({
    find: raydiumPools(config.poolList, usdc!.mint),
    read: (addresses) => rpc.accounts(addresses),
    usdc: usdc!,
    holder: (): SolanaAddress => relayer.address,
    budget: config.coinBudget,
  });
  const { evmUrl } = config;
  const relayer: SolanaRelayer = new SolanaRelayer({
    rpc,
    pool,
    secret: config.secret,
    // What its operator says goes before what the market does. A listed token whose price jumped has none for a while.
    price: async (mint) =>
      prices.of(mint) ?? (isListed(mint) ? market.of(mint) : await coins.price(mint)),
    marginBps: config.marginBps,
    priorityFee: config.priorityFee,
    minBalance: config.minBalance,
    risk: (mint, lamports) =>
      isListed(mint) || prices.of(mint) !== undefined || coins.spend(lamports),
    checkProof: proofCheck(state),
    // Only where there are pools to go through.
    middles: market.mints.length > 0 ? [WRAPPED_SOL, LISTED_TOKENS[0]!.mint] : [],
    ...(evmUrl && { departed: (_from, job) => hasDeparted(evmJobs(evmUrl), job) }),
    waitingFile: config.pauseFile && join(dirname(config.pauseFile), 'solana-waiting.json'),
    isPaused: () => isPaused(config.pauseFile),
    log,
  });
  // Envelopes from before a restart are found now rather than by the first person who needs one.
  await relayer.closeOld();
  relayer.waiting.start();
  const history = new History({
    open: (options) => {
      const { chainId, domain } = state;
      return solanaSource(rpc, pool, {
        ...{ chain: solanaChain(chainId), domain },
        ...(config.archiveUrl !== null && { archive: solanaRpc(config.archiveUrl) }),
        ...options,
      });
    },
    file: config.historyFile,
    log,
  });
  const server = createSolanaServer({
    relayer,
    history,
    pool: ref.pool,
    chainId: Number(state.chainId),
    coin: (mint, client) => coins.look(mint, client),
    tokens: () => [...new Set([...prices.mints, ...market.mints])],
    relayRateLimit: config.relayRateLimit,
    readRateLimit: config.readRateLimit,
    trustProxyHops: config.trustProxyHops,
    pauseFile: config.pauseFile,
    log,
  });
  setInterval(() => {
    prices.refresh();
    lookAtMarket().catch((error: unknown) =>
      log.warn('the market cannot be read', { error: nameOf(error) }),
    );
  }, PRICES_EVERY_MS).unref();
  void lookAfter(relayer);
  void follow(history, log);
  server.listen(config.port, config.host, () => {
    const address = server.address();
    log.info('listening', {
      port: typeof address === 'object' && address ? address.port : config.port,
      relayer: toBase58(relayer.address),
      pool: toBase58(ref.pool),
    });
  });

  // A payment on its way lands without this process, and is looked for on the chain when it is posted again.
  const stop = (signal: string) => {
    log.info('stopping', { signal });
    relayer.waiting.stop();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

/** Deposits come from wallets, which leave the hashing to whoever does it: this relayer looks for it. */
async function lookAfter(relayer: SolanaRelayer): Promise<never> {
  for (let last = 0; ;) {
    if (relayer.expectsDeposit() || Date.now() - last >= TICK_EVERY_MS) {
      last = Date.now();
      relayer.tick();
    }
    await sleep(LOOK_EVERY_MS, undefined, { ref: false });
  }
}

/** Reads the pool as a wallet does, and again whenever it has something new. */
async function follow(history: History, log: Logger): Promise<never> {
  for (let failed = 0; ;) {
    await history.refresh().then(
      () => (failed = 0),
      (error: unknown) => {
        if (++failed === 1) log.warn('the history cannot be read', { error: nameOf(error) });
      },
    );
    await sleep(HISTORY_EVERY_MS, undefined, { ref: false });
  }
}

void main();
