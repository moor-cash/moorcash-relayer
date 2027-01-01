import { solanaAddress } from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';

import {
  ConfigError,
  integer,
  logLevel,
  otherRelayer,
  required,
  secretFile,
  urls,
} from '../config';
import type { Level } from '../log';
import { pricesFrom } from './prices';
import type { PriceList } from './prices';
import { RAYDIUM_LIST } from './raydium';

export interface SolanaConfig {
  /** Asked in order; the ones after the first are backups. */
  rpcUrls: readonly string[];
  /** A node that keeps every transaction, for the ones the others have thrown away. */
  archiveUrl: string | null;
  program: SolanaAddress;
  pool: SolanaAddress;
  /** The secret half of the relayer's own key. Kept out of logs and error messages. */
  secret: Uint8Array;
  /** Prices that never change while it runs, and a file of prices that do. */
  prices: PriceList;
  pricesFile: { path: string; maxAgeMs: number } | null;
  /** Where the pools of a coin that is not listed are looked up. */
  poolList: string;
  marginBps: bigint;
  /** Lamports for a place in the block, per transaction. */
  priorityFee: bigint;
  /** Lamports it keeps for the tree's work: with less it takes nothing on. */
  minBalance: bigint;
  /** Lamports it spends in a day on payments whose fee is in a coin anybody could have made. */
  coinBudget: bigint;
  host: string;
  port: number;
  /** Payments and deposits per client per minute. */
  relayRateLimit: number;
  readRateLimit: number;
  trustProxyHops: number;
  logLevel: Level;
  pauseFile: string | null;
  /** The same operator's relayer of the other chains, asked whether a swap that arrives here left there. */
  evmUrl: string | null;
  historyFile: string | null;
}

type Env = Record<string, string | undefined>;

/** Room for a job that is asked for every second, by several people behind one address. */
const READS_PER_MINUTE = '240';

/**
 * Reads the configuration from the environment:
 *
 *   SOLANA_RPC_URL=https://...,https://...      backups after a comma
 *   SOLANA_ARCHIVE_URL=https://...              optional: a node that keeps every transaction, for old ones only
 *   MOOR_SOLANA_PROGRAM=, MOOR_SOLANA_POOL=     base58
 *   SOLANA_KEY_FILE=/run/secrets/solana-key     as Solana's own tools write it
 *   SOLANA_TOKEN_PRICES=mint=lamports:units,... optional: tokens it takes its fee in, and what so many units are worth
 *   SOLANA_TOKEN_PRICES_FILE=/data/prices       optional: the same, read again every minute
 *   SOLANA_TOKEN_PRICES_MAX_AGE=86400           seconds after which a file nobody has touched no longer counts
 *   SOLANA_POOL_LIST=https://...                optional: another server that answers like Raydium's list of pools
 *   SOLANA_HISTORY_FILE=/data/history.jsonl     optional: what it has read of the pool, for the next start
 *   SOLANA_MARGIN_BPS=2000, SOLANA_PRIORITY_FEE=14000, SOLANA_MIN_BALANCE=20000000
 *   SOLANA_COIN_BUDGET=200000000                lamports a day for payments that bring only a coin that is not listed
 *
 * and, as for the relayer of the other chains, RELAYER_HOST, RELAYER_PORT, RELAYER_RATE_LIMIT,
 * RELAYER_READ_RATE_LIMIT, RELAYER_TRUST_PROXY_HOPS, RELAYER_LOG_LEVEL and RELAYER_PAUSE_FILE. RELAYER_EVM_URL is the
 * operator's own relayer of those chains, for swaps that arrive here. The names this one had
 * before (HOST, PORT, RELAY_RATE_LIMIT, READ_RATE_LIMIT, TRUST_PROXY_HOPS) are read where those are missing.
 */
export function loadSolanaConfig(env: Env = process.env): SolanaConfig {
  const count = (name: string, before: string, fallback: string, min: number, max: number) =>
    integer(env[name] ?? env[before] ?? fallback, name, min, max);
  const whole = (name: string, fallback: string, max = Number.MAX_SAFE_INTEGER) =>
    BigInt(integer(env[name] ?? fallback, name, 0, max));
  const pricesPath = env.SOLANA_TOKEN_PRICES_FILE?.trim();
  return {
    rpcUrls: nodes(env),
    archiveUrl: archive(env),
    program: address(env, 'MOOR_SOLANA_PROGRAM'),
    pool: address(env, 'MOOR_SOLANA_POOL'),
    secret: solanaSecret(env),
    prices: fixedPrices(env.SOLANA_TOKEN_PRICES ?? ''),
    pricesFile: pricesPath
      ? {
          path: pricesPath,
          maxAgeMs:
            1_000 *
            integer(
              env.SOLANA_TOKEN_PRICES_MAX_AGE ?? '86400',
              'SOLANA_TOKEN_PRICES_MAX_AGE',
              60,
              31_536_000,
            ),
        }
      : null,
    poolList: poolList(env),
    marginBps: whole('SOLANA_MARGIN_BPS', '2000', 1_000_000),
    priorityFee: whole('SOLANA_PRIORITY_FEE', '14000'),
    minBalance: whole('SOLANA_MIN_BALANCE', '20000000'),
    coinBudget: whole('SOLANA_COIN_BUDGET', '200000000'),
    host: env.RELAYER_HOST ?? env.HOST ?? '127.0.0.1',
    port: count('RELAYER_PORT', 'PORT', '8790', 0, 65_535),
    relayRateLimit: count('RELAYER_RATE_LIMIT', 'RELAY_RATE_LIMIT', '120', 1, 10_000),
    readRateLimit: count(
      'RELAYER_READ_RATE_LIMIT',
      'READ_RATE_LIMIT',
      READS_PER_MINUTE,
      1,
      100_000,
    ),
    trustProxyHops: count('RELAYER_TRUST_PROXY_HOPS', 'TRUST_PROXY_HOPS', '0', 0, 8),
    logLevel: logLevel(env),
    pauseFile: env.RELAYER_PAUSE_FILE?.trim() || null,
    evmUrl: otherRelayer(env, 'RELAYER_EVM_URL'),
    historyFile: env.SOLANA_HISTORY_FILE?.trim() || null,
  };
}

function nodes(env: Env): readonly string[] {
  const found = urls(required(env, 'SOLANA_RPC_URL'), 'SOLANA_RPC_URL');
  // One that cannot be parsed fails at every request, with an error that repeats it and the key in it.
  if (!found.every((url) => URL.canParse(url))) {
    throw new ConfigError('SOLANA_RPC_URL is not a URL');
  }
  return found;
}

/** The 32 secret bytes in the key file. */
export function solanaSecret(env: Env): Uint8Array {
  return secretFrom(required(env, 'SOLANA_KEY_FILE'));
}

function archive(env: Env): string | null {
  const url = env.SOLANA_ARCHIVE_URL?.trim();
  if (!url) return null;
  if (!/^https?:/.test(url) || !URL.canParse(url)) {
    throw new ConfigError('SOLANA_ARCHIVE_URL is not a URL');
  }
  return url;
}

function poolList(env: Env): string {
  const url = (env.SOLANA_POOL_LIST?.trim() || RAYDIUM_LIST).replace(/\/+$/, '');
  if (!/^https?:/.test(url) || !URL.canParse(url)) {
    throw new ConfigError('SOLANA_POOL_LIST is not a URL');
  }
  return url;
}

function address(env: Env, name: string): SolanaAddress {
  try {
    return solanaAddress(required(env, name));
  } catch (error) {
    throw error instanceof ConfigError ? error : new ConfigError(`${name} is not a Solana address`);
  }
}

function fixedPrices(text: string): PriceList {
  try {
    return pricesFrom(text);
  } catch (error) {
    throw new ConfigError(`SOLANA_TOKEN_PRICES: ${(error as Error).message}`);
  }
}

/** A key file as Solana's own tools write it: a JSON list of the 64 bytes, the first 32 of them secret. */
function secretFrom(file: string): Uint8Array {
  const text = secretFile(file, 'SOLANA_KEY_FILE');
  let bytes: unknown;
  try {
    bytes = JSON.parse(text);
  } catch {
    // Said below: what a parser says about it repeats a part of the key.
  }
  const isByte = (value: unknown) => Number.isInteger(value) && Number(value) >> 8 === 0;
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every(isByte)) {
    throw new ConfigError('SOLANA_KEY_FILE does not hold a list of 64 bytes');
  }
  return Uint8Array.from(bytes as number[]).slice(0, 32);
}
