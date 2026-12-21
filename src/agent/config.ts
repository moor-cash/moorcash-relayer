import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';

import { ConfigError, integer, loadChains, required } from '../config';
import type { ChainConfig } from '../config';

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
  registry: { rpcUrl: string; address: Address } | null;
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
    pauseFile: required(env, 'RELAYER_PAUSE_FILE'),
    statsUrl: `http://127.0.0.1:${statsPort}/stats`,
    chains: loadChains(env),
    registry: registry(env),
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

function registry(env: Env): AgentConfig['registry'] {
  const rpcUrl = env.REGISTRY_RPC_URL?.trim();
  const address = env.REGISTRY_ADDRESS?.trim();
  if (!rpcUrl && !address) return null;
  if (!rpcUrl || !address) {
    throw new ConfigError('set both REGISTRY_RPC_URL and REGISTRY_ADDRESS, or neither');
  }
  if (!/^(https?|wss?):\/\//.test(rpcUrl)) throw new ConfigError('REGISTRY_RPC_URL is not a URL');
  if (!isAddress(address, { strict: false })) {
    throw new ConfigError('REGISTRY_ADDRESS is not an address');
  }
  return { rpcUrl, address: getAddress(address) };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function flag(value: string | undefined, name: string): boolean {
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new ConfigError(`${name} must be true or false`);
}
