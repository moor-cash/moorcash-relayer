import { dirname, join } from 'node:path';

import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';

import {
  ConfigError,
  flag,
  integer,
  loadChains,
  loadRegistry,
  required,
  secretFile,
  wei,
} from '../config';
import type { ChainConfig } from '../config';
import { RELAY_GAS } from '../fee';

export interface AgentConfig {
  /** The relayer's public origin, as registered in RelayerRegistry, without a trailing slash. */
  publicUrl: string;
  /** The hot wallet's address, from configuration: the agent never reads the key. */
  relayerAddress: Address;
  alertWebhook: string | null;
  intervalMs: number;
  /** Failed transactions in a row (reverted or never mined) that pause the relayer. */
  maxFailedSubmissions: number;
  /** Set while the operator is deliberately leaving the registry, so an unstake alerts without pausing. */
  allowUnstake: boolean;
  pauseFile: string;
  statsUrl: string;
  chains: ReadonlyMap<number, ChainConfig>;
  /** Null until RelayerRegistry is deployed (ADR-0048 D6); stake and unstake are then not watched. */
  registry: { rpcUrls: readonly string[]; address: Address } | null;
  /** Least profit over the gas a relay uses, in percent, when the fee follows gas (a chain with FEE_MIN and FEE_MAX). */
  feeMarginPercent: number;
  gasPerRelay: number;
  /** Zero: the stake is left to a person. The relayer keeps to this limit; the agent reads it to explain itself. */
  stakeDailyLimit: bigint;
  /**
   * What a first stake or a top-up brings the stake to, in percent of `minStake`. More than the minimum brings no more
   * work, only more to burn before the next top-up.
   */
  stakeTargetPercent: number;
  telegram: { token: string; owner: number } | null;
  reportHourUtc: number;
  memoryFile: string;
}

type Env = Record<string, string | undefined>;

/**
 * Reads the agent's settings next to the relayer's own (RELAYER_CHAINS and the per-chain variables, RELAYER_PAUSE_FILE,
 * RELAYER_STATS_PORT, REGISTRY_RPC_URL, REGISTRY_ADDRESS), plus:
 *
 *   AGENT_PUBLIC_URL=https://relay.example        required
 *   AGENT_RELAYER_ADDRESS=0x...                   required, the hot wallet's address
 *   AGENT_ALERT_WEBHOOK=https://...               optional
 *   AGENT_CHECK_INTERVAL_SECONDS=60               optional
 *   AGENT_MAX_FAILED_SUBMISSIONS=3                optional
 *   AGENT_ALLOW_UNSTAKE=false                     optional
 *   AGENT_FEE_MARGIN_PERCENT=10                   optional
 *   AGENT_GAS_PER_RELAY=2000000                   optional
 *   AGENT_STAKE_TARGET_PERCENT=110                optional, percent of minStake
 *   AGENT_TELEGRAM_TOKEN_FILE=/run/secrets/...    optional, with AGENT_TELEGRAM_OWNER
 *   AGENT_TELEGRAM_OWNER=123456789                the owner's Telegram user id
 *   AGENT_REPORT_HOUR_UTC=8                       optional
 */
export function loadAgentConfig(env: Env = process.env): AgentConfig {
  // The agent hands its environment to the relayer, so an inline key would sit in this process too.
  if (env.RELAYER_PRIVATE_KEY) {
    throw new ConfigError(
      'under the agent the key comes from RELAYER_PRIVATE_KEY_FILE; unset RELAYER_PRIVATE_KEY',
    );
  }
  const address = required(env, 'AGENT_RELAYER_ADDRESS');
  if (!isAddress(address, { strict: false })) {
    throw new ConfigError('AGENT_RELAYER_ADDRESS is not an address');
  }
  const webhook = env.AGENT_ALERT_WEBHOOK?.trim();
  if (webhook && !isHttpsUrl(webhook))
    throw new ConfigError('AGENT_ALERT_WEBHOOK must be an https URL');
  const pauseFile = required(env, 'RELAYER_PAUSE_FILE');
  const statsPort = integer(required(env, 'RELAYER_STATS_PORT'), 'RELAYER_STATS_PORT', 1, 65_535);
  return {
    publicUrl: publicUrl(required(env, 'AGENT_PUBLIC_URL')),
    relayerAddress: getAddress(address),
    alertWebhook: webhook || null,
    intervalMs:
      integer(env.AGENT_CHECK_INTERVAL_SECONDS ?? '60', 'AGENT_CHECK_INTERVAL_SECONDS', 10, 3_600) *
      1_000,
    maxFailedSubmissions: integer(
      env.AGENT_MAX_FAILED_SUBMISSIONS ?? '3',
      'AGENT_MAX_FAILED_SUBMISSIONS',
      1,
      100,
    ),
    allowUnstake: flag(env.AGENT_ALLOW_UNSTAKE, 'AGENT_ALLOW_UNSTAKE'),
    pauseFile,
    statsUrl: `http://127.0.0.1:${statsPort}/stats`,
    chains: loadChains(env),
    registry: loadRegistry(env),
    feeMarginPercent: integer(
      env.AGENT_FEE_MARGIN_PERCENT ?? '10',
      'AGENT_FEE_MARGIN_PERCENT',
      0,
      1_000,
    ),
    gasPerRelay: integer(
      env.AGENT_GAS_PER_RELAY ?? String(RELAY_GAS),
      'AGENT_GAS_PER_RELAY',
      100_000,
      6_000_000,
    ),
    stakeDailyLimit: wei(env.RELAYER_STAKE_DAILY_LIMIT?.trim() || '0', 'RELAYER_STAKE_DAILY_LIMIT'),
    stakeTargetPercent: integer(
      env.AGENT_STAKE_TARGET_PERCENT ?? '110',
      'AGENT_STAKE_TARGET_PERCENT',
      101,
      200,
    ),
    telegram: loadTelegram(env),
    reportHourUtc: integer(env.AGENT_REPORT_HOUR_UTC ?? '8', 'AGENT_REPORT_HOUR_UTC', 0, 23),
    memoryFile: join(dirname(pauseFile), 'agent.json'),
  };
}

function loadTelegram(env: Env): AgentConfig['telegram'] {
  const file = env.AGENT_TELEGRAM_TOKEN_FILE?.trim();
  const owner = env.AGENT_TELEGRAM_OWNER?.trim();
  if (!owner) return null;
  if (!file) throw new ConfigError('AGENT_TELEGRAM_OWNER needs AGENT_TELEGRAM_TOKEN_FILE');
  return {
    token: secretFile(file, 'AGENT_TELEGRAM_TOKEN_FILE'),
    owner: integer(owner, 'AGENT_TELEGRAM_OWNER', 1, Number.MAX_SAFE_INTEGER),
  };
}

/** Strips a trailing slash so the URL compares equal to the one in the registry. */
export function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

function publicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('AGENT_PUBLIC_URL is not a URL');
  }
  // Plain http only for a dry run against a relayer on this machine; wallets refuse it anywhere else.
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new ConfigError('AGENT_PUBLIC_URL must be an https URL');
  }
  return normalizeUrl(value);
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
