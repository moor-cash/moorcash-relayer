/**
 * What the agent concludes from one round of readings. Pure functions, so every threshold and every reason to pause
 * is tested without a chain or a relayer.
 */
import type { Address, Hex } from 'viem';

import type { ChainConfig } from '../config';
import { NATIVE_FEE_KEY } from '../relayer';
import { normalizeUrl } from './config';
import { eth, gwei, moor, utc } from './format';

export type AlertLevel = 'info' | 'warn' | 'error';

/** A condition that holds right now. `key` identifies it across rounds, so it alerts once, not every minute. */
export interface Finding {
  key: string;
  level: AlertLevel;
  event: string;
  detail: string;
  /** Set when the condition must stop the relayer from taking new jobs; the text goes into the pause file. */
  pause?: string;
  /** Set when the agent may lift that pause itself and see whether the trouble is over. */
  passing?: true;
}

export interface FeeDocument {
  fees: Record<string, Record<string, string> | undefined>;
}

export interface StatsReading {
  relayer: string | null;
  /** Fee quoted now, by chain id. */
  fees: Record<string, bigint | undefined>;
  confirmed: number;
  failed: number;
  consecutiveFailures: number;
  earned: bigint;
  gasPaid: bigint;
  /** Stake added in the last 24 hours. */
  stakedToday: bigint;
  lastConfirmed: { chainId: number; txHash: Hex } | null;
}

/** `behind`: it answers, but with a block long gone by, or for another chain. */
export type RpcState = 'ok' | 'behind' | 'down';

/** Null fields: no RPC of the chain answered. */
export interface ChainReading {
  chainId: number;
  balance: bigint | null;
  gasPrice: bigint | null;
  /** The relay router's burn, as a share of the fee; zero without a router. */
  burnBps: number | null;
  /** One entry per configured endpoint, in the configured order. */
  rpc: readonly RpcState[];
}

export interface RegistryReading {
  registered: boolean;
  url: string;
  staked: bigint;
  pending: bigint;
  unlockAt: bigint;
  /** The registry lists it, so wallets offer it. */
  active: boolean;
  /** One seat: what it takes to be listed. */
  minStake: bigint;
  /** How far burns may take the stake before the registry stops listing it. */
  keepStake: bigint;
  /** Stake token on the hot wallet, not staked. */
  held: bigint;
}

export interface Observation {
  publicFees: FeeDocument | 'unreachable';
  stats: StatsReading | 'unreachable';
  /** The relayer's last confirmed transaction, looked up on the agent's own RPC. */
  lastConfirmed: { chainId: number; txHash: Hex; onChain: boolean } | null;
  chains: readonly ChainReading[];
  registry: RegistryReading | 'unreachable' | 'not_configured';
}

export interface DecideConfig {
  publicUrl: string;
  relayerAddress: Address;
  maxFailedSubmissions: number;
  allowUnstake: boolean;
  stakeDailyLimit: bigint;
  chains: ReadonlyMap<number, ChainConfig>;
}

/** Warn while the hot wallet holds less than this many times its floor. */
export const BALANCE_WARN_FACTOR = 2n;

export function evaluate(obs: Observation, config: DecideConfig): Finding[] {
  return [
    ...publicFeeFindings(obs.publicFees, config),
    ...statsFindings(obs.stats, config),
    ...confirmationFindings(obs.lastConfirmed),
    ...obs.chains.flatMap((reading) => chainFindings(reading, config.chains.get(reading.chainId))),
    ...registryFindings(obs.registry, config),
  ];
}

/** The first finding that calls for a pause, in the order `evaluate` returns them. */
export function pauseTrigger(findings: readonly Finding[]): Finding | undefined {
  return findings.find((finding) => finding.pause !== undefined);
}

export type BalanceState = 'ok' | 'low' | 'below_minimum';

/**
 * At or below the floor the relayer already refuses every job, as `/health` does; under twice the floor there is
 * still time to top up.
 */
export function balanceState(balance: bigint, minBalance: bigint): BalanceState {
  if (balance <= minBalance) return 'below_minimum';
  if (balance < minBalance * BALANCE_WARN_FACTOR) return 'low';
  return 'ok';
}

export type StakeState = 'ok' | 'burned_down' | 'not_listed';

/**
 * Burns may take the stake of a listed relayer under `minStake`, down to `keepStake`, before the registry stops listing
 * it. After that it takes the full `minStake` to come back, so only the registry knows who is listed.
 */
export function stakeState({
  staked,
  minStake,
  active,
}: Pick<RegistryReading, 'staked' | 'minStake' | 'active'>): StakeState {
  if (!active) return 'not_listed';
  return staked < minStake ? 'burned_down' : 'ok';
}

function publicFeeFindings(fees: Observation['publicFees'], config: DecideConfig): Finding[] {
  if (fees === 'unreachable') {
    return [
      {
        key: 'public_url',
        level: 'error',
        event: 'public_url_down',
        detail: `${config.publicUrl}/fees did not answer with a fee document`,
      },
    ];
  }
  const findings: Finding[] = [];
  for (const chain of config.chains.values()) {
    const published = fees.fees[String(chain.chainId)]?.[NATIVE_FEE_KEY];
    if (!isWithin(published, chain.minFee, chain.maxFee)) {
      // Usually the tunnel or proxy points at another service, or the relayer runs an older configuration.
      findings.push({
        key: `public_fees:${chain.chainId}`,
        level: 'error',
        event: 'public_fees_mismatch',
        detail: `chain ${chain.chainId}: the public URL quotes ${String(published ?? 'nothing').slice(0, 40)}, configured ${chain.minFee} to ${chain.maxFee}`,
      });
    }
  }
  return findings;
}

function isWithin(fee: string | undefined, min: bigint, max: bigint): boolean {
  return (
    typeof fee === 'string' && /^\d{1,39}$/.test(fee) && BigInt(fee) >= min && BigInt(fee) <= max
  );
}

function statsFindings(stats: Observation['stats'], config: DecideConfig): Finding[] {
  if (stats === 'unreachable') {
    return [
      {
        key: 'relayer',
        level: 'error',
        event: 'relayer_unreachable',
        detail: 'the relayer process does not answer on its stats port',
      },
    ];
  }
  const findings: Finding[] = [];
  if (stats.relayer?.toLowerCase() !== config.relayerAddress.toLowerCase()) {
    findings.push({
      key: 'config_mismatch',
      level: 'error',
      event: 'config_mismatch',
      detail: `the relayer signs as ${stats.relayer ?? 'nothing'}, expected ${config.relayerAddress}`,
      pause: 'config_mismatch: the hot wallet key is not the one this relayer is registered with',
    });
  }
  if (stats.consecutiveFailures >= config.maxFailedSubmissions) {
    findings.push({
      key: 'failed_submissions',
      level: 'error',
      event: 'failed_submissions',
      detail: `${stats.consecutiveFailures} transactions in a row reverted or were never mined`,
      pause: `failed_submissions: ${stats.consecutiveFailures} in a row`,
      passing: true,
    });
  }
  return findings;
}

function confirmationFindings(last: Observation['lastConfirmed']): Finding[] {
  if (!last || last.onChain) return [];
  return [
    {
      key: `confirmed_tx_missing:${last.txHash}`,
      level: 'error',
      event: 'confirmed_tx_missing',
      detail: `chain ${last.chainId}: ${last.txHash} was reported confirmed but has no receipt`,
    },
  ];
}

function chainFindings(reading: ChainReading, chain: ChainConfig | undefined): Finding[] {
  if (!chain) return [];
  const id = reading.chainId;
  if (reading.balance === null || reading.gasPrice === null) {
    return [
      {
        key: `rpc:${id}`,
        level: 'warn',
        event: 'rpc_unreachable',
        detail: `chain ${id}: no RPC answered`,
      },
    ];
  }
  const findings: Finding[] = reading.rpc.flatMap((state, i): Finding[] => {
    if (state === 'ok') return [];
    // The place, not the URL, which often holds an API key.
    const place = `RPC ${i + 1} of ${reading.rpc.length}`;
    const trouble = state === 'down' ? 'does not answer' : 'is behind the chain';
    return [
      {
        key: `rpc:${id}:${i}`,
        level: 'warn',
        event: 'rpc_endpoint_failing',
        detail: `chain ${id}: ${place} ${trouble}; another one is used`,
      },
    ];
  });
  const balance = balanceState(reading.balance, chain.minBalance);
  if (balance === 'below_minimum') {
    findings.push({
      key: `balance:${id}`,
      level: 'error',
      event: 'balance_below_minimum',
      detail: `chain ${id}: hot wallet holds ${eth(reading.balance)}, floor ${eth(chain.minBalance)}; every job is refused until it is topped up`,
    });
  } else if (balance === 'low') {
    findings.push({
      key: `balance:${id}`,
      level: 'warn',
      event: 'balance_low',
      detail: `chain ${id}: hot wallet holds ${eth(reading.balance)}, under twice the floor of ${eth(chain.minBalance)}`,
    });
  }
  if (reading.gasPrice > chain.maxGasPrice) {
    findings.push({
      key: `gas:${id}`,
      level: 'warn',
      event: 'gas_above_limit',
      detail: `chain ${id}: gas is ${gwei(reading.gasPrice)}, limit ${gwei(chain.maxGasPrice)}; jobs are refused until it falls`,
    });
  }
  return findings;
}

function registryFindings(registry: Observation['registry'], config: DecideConfig): Finding[] {
  if (registry === 'not_configured') return [];
  if (registry === 'unreachable') {
    return [
      {
        key: 'registry',
        level: 'warn',
        event: 'registry_unreachable',
        detail: 'RelayerRegistry could not be read',
      },
    ];
  }
  if (!registry.registered) {
    // With a stake limit set the agent registers by itself, and says what it is waiting for.
    if (config.stakeDailyLimit > 0n && !config.allowUnstake) return [];
    return [
      {
        key: 'registry',
        level: 'warn',
        event: 'not_registered',
        detail: `${config.relayerAddress} is not registered`,
      },
    ];
  }
  const findings: Finding[] = [];
  const stake = stakeState(registry);
  if (stake === 'not_listed') {
    findings.push({
      key: 'stake',
      level: 'error',
      event: 'stake_below_minimum',
      detail: `staked ${moor(registry.staked)}, minimum ${moor(registry.minStake)}; wallets no longer list this relayer`,
    });
  } else if (stake === 'burned_down') {
    findings.push({
      key: 'stake',
      level: 'warn',
      event: 'stake_burned_down',
      detail: `staked ${moor(registry.staked)}, under the minimum of ${moor(registry.minStake)}; wallets stop listing this relayer below ${moor(registry.keepStake)}`,
    });
  }
  if (normalizeUrl(registry.url) !== config.publicUrl) {
    findings.push({
      key: 'registry_url',
      level: 'warn',
      event: 'registry_url_mismatch',
      detail: `registered URL ${registry.url}, configured ${config.publicUrl}`,
    });
  }
  if (registry.pending > 0n) {
    // Only the hot wallet's key can start an unstake, and the agent never does; one it was not told about means the
    // key may be in other hands. The registry's delay is the time left to rotate it.
    findings.push({
      key: `unstake:${registry.unlockAt}`,
      level: config.allowUnstake ? 'warn' : 'error',
      event: 'unstake_started',
      detail: `${moor(registry.pending)} pending unstake, unlocks at ${utc(Number(registry.unlockAt) * 1_000)}`,
      ...(config.allowUnstake
        ? {}
        : { pause: 'unexpected_unstake: the hot wallet key may be exposed' }),
    });
  }
  return findings;
}
