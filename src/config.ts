import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getAddress, isAddress, isHex } from 'viem';
import type { Address, Hex } from 'viem';

import { LISTED_POOLS } from './list/pools';
import type { ListedPool } from './list/pools';
import type { Level } from './log';

export interface ChainConfig {
  chainId: number;
  /** Asked in order; the ones after the first are backups. */
  rpcUrls: readonly string[];
  /** Pools this relayer submits to on this chain, checksummed. */
  pools: readonly Address[];
  /**
   * The registry's relay router on this chain (ADR-0043 F3). When set, every transaction goes through it, which burns
   * part of this relayer's stake per relayed transaction; the app offers relayers that send through it.
   */
  router: Address | null;
  /** The chain's MoorSolanaOrders, which turns a withdrawal into an order for a token on Solana (ADR-0058). */
  solanaOrders: Address | null;
  /** The chain's MoorAccounts, whose one-time accounts hold money on its way between two chains (ADR-0072). */
  accounts: Address | null;
  /**
   * Relayer fee in wei of the native coin, the same for every transaction (never a percentage). The agent moves it
   * between `minFee` and `maxFee` as gas changes; without a range all three are the same.
   */
  fee: bigint;
  minFee: bigint;
  maxFee: bigint;
  /** Refuse to submit while the network asks more than this per gas, in wei. */
  maxGasPrice: bigint;
  /** Refuse to submit while the hot wallet holds less than this, in wei, on top of the transaction's own cost. */
  minBalance: bigint;
  /**
   * A swap is relayed only while its simulated output runs at least this many basis points above `minOut`: one that
   * runs closer reverts on a small price move before inclusion, leaving the gas with this relayer. Provisional, as
   * ADR-0030 leaves the relayer's swap simulation step open.
   */
  swapMarginBps: number;
  /** The pool whose short list this relayer makes and signs for on this chain (list/format.ts). */
  list: ListedPool | null;
}

export interface Config {
  chains: ReadonlyMap<number, ChainConfig>;
  /** The hot wallet's private key. Kept out of logs and error messages; see `readPrivateKey`. */
  privateKey: Hex;
  host: string;
  port: number;
  /** The same operator's relayer on Solana, asked whether a swap that arrives here left there. */
  solanaUrl: string | null;
  /** POST /v1/relay requests per client per minute. People on one phone network or office line are one client. */
  relayRateLimit: number;
  /** Carry other relayers' sealed requests (ADR-0050 D2). Needs `registry`, which says who they are. */
  forward: boolean;
  registry: { rpcUrls: readonly string[]; address: Address } | null;
  /** Requests to carry, per client per minute. */
  forwardRateLimit: number;
  /** Sealed requests, and the transactions among them, per IP relay per minute. */
  sealedRateLimit: number;
  sealedRelayRateLimit: number;
  /** Local testing only: other relayers may be on this machine and on plain http. */
  allowLocalRelayers: boolean;
  /** Any other request per client per minute. */
  readRateLimit: number;
  /** Reverse proxies in front of this service whose X-Forwarded-For entries are trusted. */
  trustProxyHops: number;
  /** Seconds a transaction's deadline must still be ahead when it arrives. */
  minDeadlineSeconds: number;
  confirmations: number;
  logLevel: Level;
  /** While this file exists, POST /v1/relay answers `paused` (ADR-0048 D2). Null: no pause switch. */
  pauseFile: string | null;
  /**
   * The most of the stake token the agent may have this process add to its own stake in a day, in base units. Zero: the
   * stake is left to a person.
   */
  stakeDailyLimit: bigint;
  /** Where the day's top-ups are kept, so a restart does not start the day over. */
  stakeFile: string | null;
  /** Port of the read-only stats endpoint on 127.0.0.1, for the agent next to the relayer. Null: not served. */
  statsPort: number | null;
}

/**
 * 0.10%: a swap made with the app's default 0.50% price protection clears it with room to spare, while a `minOut` set
 * at the quote itself, which any trade on the pool would push into a revert, is refused.
 */
export const DEFAULT_SWAP_MARGIN_BPS = 10;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Env = Record<string, string | undefined>;

/**
 * Reads the configuration from the environment:
 *
 *   RELAYER_CHAINS=84532,31337
 *   RELAYER_84532_RPC_URL=https://...           (one per chain; backups after a comma)
 *   RELAYER_84532_POOLS=0xPool1,0xPool2
 *   RELAYER_84532_FEE=200000000000000           wei of the native coin
 *   RELAYER_84532_FEE_MIN=100000000000000       optional, with FEE_MAX: the agent follows gas between them
 *   RELAYER_84532_FEE_MAX=900000000000000
 *   RELAYER_84532_MAX_GAS_PRICE=5000000000      wei per gas
 *   RELAYER_84532_MIN_BALANCE=0                 optional, wei
 *   RELAYER_84532_SWAP_MARGIN_BPS=10            optional, basis points (provisional)
 *   RELAYER_84532_LIST=0xForwarder,100,50       optional: the first pool's payout contract, first block, blocks to stay
 *                                               behind; or off. Moor's own pools are known (list/pools.ts)
 *   RELAYER_PRIVATE_KEY=0x... or RELAYER_PRIVATE_KEY_FILE=/run/secrets/relayer-key
 *
 * and the optional RELAYER_HOST, RELAYER_PORT, RELAYER_RATE_LIMIT, RELAYER_READ_RATE_LIMIT, RELAYER_TRUST_PROXY_HOPS,
 * RELAYER_MIN_DEADLINE_SECONDS, RELAYER_CONFIRMATIONS, RELAYER_LOG_LEVEL, RELAYER_PAUSE_FILE, RELAYER_STATS_PORT,
 * RELAYER_STAKE_DAILY_LIMIT (base units of the stake token, needs RELAYER_PAUSE_FILE and the registry),
 * RELAYER_FORWARD (true unless set to false), RELAYER_FORWARD_RATE_LIMIT, RELAYER_SEALED_RATE_LIMIT,
 * RELAYER_SEALED_RELAY_RATE_LIMIT, RELAYER_SOLANA_URL (the operator's own relayer there, for swaps that leave Solana), and
 * REGISTRY_RPC_URL with REGISTRY_ADDRESS, which carrying requests needs.
 */
export function loadConfig(env: Env = process.env): Config {
  const chains = loadChains(env);
  const level = logLevel(env);
  const pauseFile = env.RELAYER_PAUSE_FILE?.trim();
  const statsPort = env.RELAYER_STATS_PORT?.trim();
  const registry = loadRegistry(env);
  const stakeDailyLimit = wei(
    env.RELAYER_STAKE_DAILY_LIMIT?.trim() || '0',
    'RELAYER_STAKE_DAILY_LIMIT',
  );
  if (stakeDailyLimit > 0n && (!pauseFile || !registry)) {
    throw new ConfigError(
      'RELAYER_STAKE_DAILY_LIMIT needs RELAYER_PAUSE_FILE and REGISTRY_ADDRESS',
    );
  }
  return {
    chains,
    privateKey: readPrivateKey(env),
    host: env.RELAYER_HOST ?? '127.0.0.1',
    port: integer(env.RELAYER_PORT ?? '8080', 'RELAYER_PORT', 0, 65_535),
    solanaUrl: otherRelayer(env, 'RELAYER_SOLANA_URL'),
    relayRateLimit: integer(env.RELAYER_RATE_LIMIT ?? '120', 'RELAYER_RATE_LIMIT', 1, 10_000),
    readRateLimit: integer(
      env.RELAYER_READ_RATE_LIMIT ?? '120',
      'RELAYER_READ_RATE_LIMIT',
      1,
      100_000,
    ),
    forward: flag(env.RELAYER_FORWARD ?? 'true', 'RELAYER_FORWARD'),
    registry,
    forwardRateLimit: integer(
      env.RELAYER_FORWARD_RATE_LIMIT ?? '60',
      'RELAYER_FORWARD_RATE_LIMIT',
      1,
      100_000,
    ),
    sealedRateLimit: integer(
      env.RELAYER_SEALED_RATE_LIMIT ?? '1200',
      'RELAYER_SEALED_RATE_LIMIT',
      1,
      1_000_000,
    ),
    sealedRelayRateLimit: integer(
      env.RELAYER_SEALED_RELAY_RATE_LIMIT ?? '240',
      'RELAYER_SEALED_RELAY_RATE_LIMIT',
      1,
      100_000,
    ),
    allowLocalRelayers: flag(env.RELAYER_ALLOW_LOCAL_RELAYERS, 'RELAYER_ALLOW_LOCAL_RELAYERS'),
    trustProxyHops: integer(env.RELAYER_TRUST_PROXY_HOPS ?? '0', 'RELAYER_TRUST_PROXY_HOPS', 0, 8),
    minDeadlineSeconds: integer(
      env.RELAYER_MIN_DEADLINE_SECONDS ?? '60',
      'RELAYER_MIN_DEADLINE_SECONDS',
      0,
      86_400,
    ),
    confirmations: integer(env.RELAYER_CONFIRMATIONS ?? '1', 'RELAYER_CONFIRMATIONS', 1, 100),
    logLevel: level,
    pauseFile: pauseFile || null,
    stakeDailyLimit,
    stakeFile: pauseFile ? join(dirname(pauseFile), 'stake-topups.json') : null,
    statsPort: statsPort ? integer(statsPort, 'RELAYER_STATS_PORT', 1, 65_535) : null,
  };
}

/** The per-chain settings, shared by the relayer and the agent that watches it. */
export function loadChains(env: Env = process.env): ReadonlyMap<number, ChainConfig> {
  const chainIds = list(required(env, 'RELAYER_CHAINS')).map((id) =>
    integer(id, 'RELAYER_CHAINS', 1, 2 ** 53 - 1),
  );
  if (chainIds.length === 0) throw new ConfigError('RELAYER_CHAINS lists no chain');
  const chains = new Map<number, ChainConfig>();
  for (const chainId of chainIds) {
    if (chains.has(chainId)) throw new ConfigError(`chain ${chainId} is listed twice`);
    const prefix = `RELAYER_${chainId}_`;
    const rpcUrls = urls(required(env, `${prefix}RPC_URL`), `${prefix}RPC_URL`);
    const pools = list(required(env, `${prefix}POOLS`)).map((pool) => {
      if (!isAddress(pool, { strict: false }))
        throw new ConfigError(`${prefix}POOLS has a bad address`);
      return getAddress(pool);
    });
    if (pools.length === 0) throw new ConfigError(`${prefix}POOLS lists no pool`);
    const routerText = env[`${prefix}ROUTER`];
    if (routerText && !isAddress(routerText, { strict: false }))
      throw new ConfigError(`${prefix}ROUTER is not an address`);
    const ordersText = env[`${prefix}SOLANA_ORDERS`];
    if (ordersText && !isAddress(ordersText, { strict: false }))
      throw new ConfigError(`${prefix}SOLANA_ORDERS is not an address`);
    const accountsText = env[`${prefix}ACCOUNTS`];
    if (accountsText && !isAddress(accountsText, { strict: false }))
      throw new ConfigError(`${prefix}ACCOUNTS is not an address`);
    const fee = wei(required(env, `${prefix}FEE`), `${prefix}FEE`);
    const minFee = wei(env[`${prefix}FEE_MIN`]?.trim() || String(fee), `${prefix}FEE_MIN`);
    const maxFee = wei(env[`${prefix}FEE_MAX`]?.trim() || String(fee), `${prefix}FEE_MAX`);
    if (minFee > fee || fee > maxFee) {
      throw new ConfigError(`${prefix}FEE must lie between ${prefix}FEE_MIN and ${prefix}FEE_MAX`);
    }
    chains.set(chainId, {
      chainId,
      rpcUrls,
      pools,
      router: routerText ? getAddress(routerText) : null,
      solanaOrders: ordersText ? getAddress(ordersText) : null,
      accounts: accountsText ? getAddress(accountsText) : null,
      fee,
      minFee,
      maxFee,
      maxGasPrice: wei(required(env, `${prefix}MAX_GAS_PRICE`), `${prefix}MAX_GAS_PRICE`),
      minBalance: wei(env[`${prefix}MIN_BALANCE`] ?? '0', `${prefix}MIN_BALANCE`),
      swapMarginBps: integer(
        env[`${prefix}SWAP_MARGIN_BPS`] ?? String(DEFAULT_SWAP_MARGIN_BPS),
        `${prefix}SWAP_MARGIN_BPS`,
        0,
        5_000,
      ),
      list: listOf(env, `${prefix}LIST`, chainId, pools),
    });
  }
  return chains;
}

function listOf(
  env: Env,
  name: string,
  chainId: number,
  pools: readonly Address[],
): ListedPool | null {
  const text = env[name]?.trim();
  if (text === 'off') return null;
  if (!text) {
    const known = LISTED_POOLS.get(chainId);
    return known && pools.includes(known.pool) ? known : null;
  }
  const [forwarder = '', firstBlock = '', behind = '', ...rest] = list(text);
  if (!isAddress(forwarder, { strict: false }) || rest.length > 0)
    throw new ConfigError(`${name} must be off, or an address, a block and a number of blocks`);
  return {
    pool: pools[0]!,
    forwarder: getAddress(forwarder),
    firstBlock: integer(firstBlock, name, 0, 2 ** 53 - 1),
    behind: integer(behind, name, 0, 1_000_000),
  };
}

/**
 * The key comes from RELAYER_PRIVATE_KEY or from the file RELAYER_PRIVATE_KEY_FILE names (a mounted secret), never
 * both. Error messages never include the value. The variable is removed from the environment once read, so child
 * processes and crash dumps of `process.env` do not carry it.
 */
export function readPrivateKey(env: Env): Hex {
  const inline = env.RELAYER_PRIVATE_KEY;
  const file = env.RELAYER_PRIVATE_KEY_FILE;
  if (inline && file)
    throw new ConfigError('set RELAYER_PRIVATE_KEY or RELAYER_PRIVATE_KEY_FILE, not both');
  let raw: string;
  if (file) {
    raw = secretFile(file, 'RELAYER_PRIVATE_KEY_FILE');
  } else if (inline) {
    raw = inline;
    delete env.RELAYER_PRIVATE_KEY;
  } else {
    throw new ConfigError('RELAYER_PRIVATE_KEY or RELAYER_PRIVATE_KEY_FILE is required');
  }
  const key = raw.trim();
  const prefixed = key.startsWith('0x') ? key : `0x${key}`;
  if (!isHex(prefixed) || prefixed.length !== 66) {
    throw new ConfigError('the private key must be 32 bytes of hex');
  }
  return prefixed;
}

export function secretFile(file: string, name: string): string {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    throw new ConfigError(`${name} cannot be read`);
  }
}

export function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`${name} is required`);
  return value;
}

/** RelayerRegistry and the RPC to read it through; null until it is deployed (ADR-0048 D6). */
export function loadRegistry(env: Env): { rpcUrls: readonly string[]; address: Address } | null {
  const rpcUrl = env.REGISTRY_RPC_URL?.trim();
  const address = env.REGISTRY_ADDRESS?.trim();
  if (!rpcUrl && !address) return null;
  if (!rpcUrl || !address) {
    throw new ConfigError('set both REGISTRY_RPC_URL and REGISTRY_ADDRESS, or neither');
  }
  if (!isAddress(address, { strict: false })) {
    throw new ConfigError('REGISTRY_ADDRESS is not an address');
  }
  return { rpcUrls: urls(rpcUrl, 'REGISTRY_RPC_URL'), address: getAddress(address) };
}

export function flag(value: string | undefined, name: string): boolean {
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new ConfigError(`${name} must be true or false`);
}

export function logLevel(env: Env): Level {
  const level = env.RELAYER_LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    throw new ConfigError('RELAYER_LOG_LEVEL must be debug, info, warn or error');
  }
  return level as Level;
}

/** Where the operator's relayer for the other kind of chain answers; null when there is none. */
export function otherRelayer(env: Env, name: string): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  const [url, ...more] = urls(value, name);
  if (more.length > 0 || !URL.canParse(url!)) throw new ConfigError(`${name} is not a URL`);
  return url!.replace(/\/+$/, '');
}

export function urls(value: string, name: string): readonly string[] {
  const found = list(value);
  if (found.length === 0 || !found.every((url) => /^(https?|wss?):\/\//.test(url))) {
    throw new ConfigError(`${name} is not a URL`);
  }
  return found;
}

function list(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function integer(value: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(value)) throw new ConfigError(`${name} must be a whole number`);
  const n = Number(value);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

export function wei(value: string, name: string): bigint {
  if (!/^(0|[1-9]\d{0,38})$/.test(value)) throw new ConfigError(`${name} must be an amount in wei`);
  return BigInt(value);
}
