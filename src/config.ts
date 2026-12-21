import { readFileSync } from 'node:fs';

import { getAddress, isAddress, isHex } from 'viem';
import type { Address, Hex } from 'viem';

import type { Level } from './log';

export interface ChainConfig {
  chainId: number;
  rpcUrl: string;
  /** Pools this relayer submits to on this chain, checksummed. */
  pools: readonly Address[];
  /**
   * The registry's relay router on this chain (ADR-0043 F3). When set, every transaction goes through it, which burns
   * part of this relayer's stake per relayed transaction; the app offers relayers that send through it.
   */
  router: Address | null;
  /** Fixed relayer fee in wei of the native coin, the same for every transaction (never a percentage). */
  fee: bigint;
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
}

export interface Config {
  chains: ReadonlyMap<number, ChainConfig>;
  /** The hot wallet's private key. Kept out of logs and error messages; see `readPrivateKey`. */
  privateKey: Hex;
  host: string;
  port: number;
  /** POST /v1/relay requests per client per minute. */
  relayRateLimit: number;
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
 *   RELAYER_84532_RPC_URL=https://...           (one per chain)
 *   RELAYER_84532_POOLS=0xPool1,0xPool2
 *   RELAYER_84532_FEE=200000000000000           wei of the native coin
 *   RELAYER_84532_MAX_GAS_PRICE=5000000000      wei per gas
 *   RELAYER_84532_MIN_BALANCE=0                 optional, wei
 *   RELAYER_84532_SWAP_MARGIN_BPS=10            optional, basis points (provisional)
 *   RELAYER_PRIVATE_KEY=0x... or RELAYER_PRIVATE_KEY_FILE=/run/secrets/relayer-key
 *
 * and the optional RELAYER_HOST, RELAYER_PORT, RELAYER_RATE_LIMIT, RELAYER_READ_RATE_LIMIT, RELAYER_TRUST_PROXY_HOPS,
 * RELAYER_MIN_DEADLINE_SECONDS, RELAYER_CONFIRMATIONS, RELAYER_LOG_LEVEL, RELAYER_PAUSE_FILE, RELAYER_STATS_PORT.
 */
export function loadConfig(env: Env = process.env): Config {
  const chains = loadChains(env);
  const level = env.RELAYER_LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    throw new ConfigError('RELAYER_LOG_LEVEL must be debug, info, warn or error');
  }
  const pauseFile = env.RELAYER_PAUSE_FILE?.trim();
  const statsPort = env.RELAYER_STATS_PORT?.trim();
  return {
    chains,
    privateKey: readPrivateKey(env),
    host: env.RELAYER_HOST ?? '127.0.0.1',
    port: integer(env.RELAYER_PORT ?? '8080', 'RELAYER_PORT', 0, 65_535),
    relayRateLimit: integer(env.RELAYER_RATE_LIMIT ?? '6', 'RELAYER_RATE_LIMIT', 1, 10_000),
    readRateLimit: integer(
      env.RELAYER_READ_RATE_LIMIT ?? '120',
      'RELAYER_READ_RATE_LIMIT',
      1,
      100_000,
    ),
    trustProxyHops: integer(env.RELAYER_TRUST_PROXY_HOPS ?? '0', 'RELAYER_TRUST_PROXY_HOPS', 0, 8),
    minDeadlineSeconds: integer(
      env.RELAYER_MIN_DEADLINE_SECONDS ?? '60',
      'RELAYER_MIN_DEADLINE_SECONDS',
      0,
      86_400,
    ),
    confirmations: integer(env.RELAYER_CONFIRMATIONS ?? '1', 'RELAYER_CONFIRMATIONS', 1, 100),
    logLevel: level as Level,
    pauseFile: pauseFile || null,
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
    const rpcUrl = required(env, `${prefix}RPC_URL`);
    if (!/^(https?|wss?):\/\//.test(rpcUrl)) throw new ConfigError(`${prefix}RPC_URL is not a URL`);
    const pools = list(required(env, `${prefix}POOLS`)).map((pool) => {
      if (!isAddress(pool, { strict: false }))
        throw new ConfigError(`${prefix}POOLS has a bad address`);
      return getAddress(pool);
    });
    if (pools.length === 0) throw new ConfigError(`${prefix}POOLS lists no pool`);
    const routerText = env[`${prefix}ROUTER`];
    if (routerText && !isAddress(routerText, { strict: false }))
      throw new ConfigError(`${prefix}ROUTER is not an address`);
    chains.set(chainId, {
      chainId,
      rpcUrl,
      pools,
      router: routerText ? getAddress(routerText) : null,
      fee: wei(required(env, `${prefix}FEE`), `${prefix}FEE`),
      maxGasPrice: wei(required(env, `${prefix}MAX_GAS_PRICE`), `${prefix}MAX_GAS_PRICE`),
      minBalance: wei(env[`${prefix}MIN_BALANCE`] ?? '0', `${prefix}MIN_BALANCE`),
      swapMarginBps: integer(
        env[`${prefix}SWAP_MARGIN_BPS`] ?? String(DEFAULT_SWAP_MARGIN_BPS),
        `${prefix}SWAP_MARGIN_BPS`,
        0,
        5_000,
      ),
    });
  }
  return chains;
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
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      throw new ConfigError('RELAYER_PRIVATE_KEY_FILE cannot be read');
    }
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

export function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`${name} is required`);
  return value;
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
