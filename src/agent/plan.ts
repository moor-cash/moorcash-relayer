/**
 * What the agent does about one round of readings, as pure functions: which fee to quote, which RPC to ask first,
 * whether to add stake, and when to try again after a pause. The relayer process applies the operator's limits again.
 */
import { clampFee, neededFee, nextFee } from '../fee';
import type { Pause } from '../pause';
import type { AgentConfig } from './config';
import { STAKE_WARN_PERCENT } from './decide';
import type { ChainReading, Finding, Observation } from './decide';
import { eth, moor } from './format';
import type { Trial } from './memory';

export interface FeePlan {
  fees: Map<number, bigint>;
  findings: Finding[];
}

export function planFees(
  obs: Observation,
  config: Pick<AgentConfig, 'chains' | 'feeMarginPercent' | 'gasPerRelay'>,
): FeePlan {
  const fees = new Map<number, bigint>();
  const findings: Finding[] = [];
  if (obs.stats === 'unreachable') return { fees, findings };
  for (const { chainId, gasPrice, burnBps } of obs.chains) {
    const chain = config.chains.get(chainId);
    const current = obs.stats.fees[chainId];
    if (!chain || current === undefined || chain.minFee === chain.maxFee) continue;
    if (gasPrice === null || burnBps === null || burnBps >= 10_000) {
      // Without a reading the fee stays where it is; the relayer still checks every transaction against gas.
      fees.set(chainId, clampFee(current, chain.minFee, chain.maxFee));
      continue;
    }
    const needed = neededFee({
      gasPrice,
      gasPerRelay: BigInt(config.gasPerRelay),
      marginPercent: BigInt(config.feeMarginPercent),
      burnBps,
    });
    fees.set(chainId, nextFee(current, needed, chain.minFee, chain.maxFee));
    if (needed > chain.maxFee) {
      findings.push({
        key: `fee_ceiling:${chainId}`,
        level: 'warn',
        event: 'fee_at_ceiling',
        detail: `chain ${chainId}: gas now calls for a fee of ${eth(needed)}, above the ceiling of ${eth(chain.maxFee)}; some transactions are refused until gas falls`,
      });
    }
  }
  return { fees, findings };
}

/** The endpoints that answer first, in the operator's order; the others stay behind them as a last resort. */
export function planRpc(chains: readonly ChainReading[]): Map<number, number[]> {
  return new Map(
    chains.map(({ chainId, rpc }) => {
      const places = rpc.map((_, i) => i);
      const well = places.filter((i) => rpc[i] === 'ok');
      return [chainId, [...well, ...places.filter((i) => rpc[i] !== 'ok')]];
    }),
  );
}

export type StakePlan = { action: 'join' | 'add'; amount: bigint } | { finding: Finding } | null;

/** `null` when there is nothing to do, or when the stake is a person's business right now. */
export function planStake(
  obs: Observation,
  config: Pick<
    AgentConfig,
    'relayerAddress' | 'stakeDailyLimit' | 'stakeTargetPercent' | 'allowUnstake'
  >,
): StakePlan {
  const { registry, stats } = obs;
  if (typeof registry === 'string' || stats === 'unreachable') return null;
  // An operator who is leaving, or an unstake nobody announced: neither is a moment to add money.
  if (config.stakeDailyLimit === 0n || config.allowUnstake || registry.pending > 0n) return null;
  const { minStake, staked, held } = registry;
  const target = (minStake * BigInt(config.stakeTargetPercent)) / 100n;

  if (!registry.registered) {
    if (held >= minStake && held > 0n) return { action: 'join', amount: least(target, held) };
    return wanted(
      'warn',
      `send ${moor(target)} to ${config.relayerAddress}; it is staked from there and the relayer is listed`,
    );
  }
  if (staked * 100n >= minStake * (100n + STAKE_WARN_PERCENT)) return null;
  const left = config.stakeDailyLimit - stats.stakedToday;
  const amount = least(target - staked, held, left > 0n ? left : 0n);
  if (amount > 0n) return { action: 'add', amount };
  return wanted(
    'error',
    held === 0n
      ? `the stake is running out; send ${moor(target - staked)} to ${config.relayerAddress}`
      : `the stake is running out and today's limit of ${moor(config.stakeDailyLimit)} is used up`,
  );
}

function wanted(level: 'warn' | 'error', detail: string): StakePlan {
  return { finding: { key: `stake_wanted:${level}`, level, event: 'stake_wanted', detail } };
}

/** Times in a row the agent lifts its own pause before it leaves the relayer to its owner. */
export const MAX_ATTEMPTS = 5;
export const FIRST_WAIT_MS = 15 * 60_000;

/** 15 minutes, then twice as long after every attempt that failed. */
export function retryAt(pause: Pause): number | null {
  if (pause.attempt === null || pause.at === null || pause.attempt >= MAX_ATTEMPTS) return null;
  return pause.at + FIRST_WAIT_MS * 2 ** pause.attempt;
}

/** Whether to take jobs again: the wait is over and nothing else is wrong. */
export function shouldResume(pause: Pause, findings: readonly Finding[], now: number): boolean {
  const at = retryAt(pause);
  if (at === null || now < at) return false;
  return !findings.some((f) => f.event !== 'failed_submissions' && f.level === 'error');
}

/** Keeps a trial going until a transaction confirms after it began. */
export function continueTrial(trial: Trial | null, obs: Observation): Trial | null {
  if (!trial || obs.stats === 'unreachable') return trial;
  const last = obs.stats.lastConfirmed?.txHash ?? null;
  if (last !== null && last !== trial.lastConfirmed) return null;
  // A relayer that restarted counts its failures from zero.
  return { ...trial, forgiven: Math.min(trial.forgiven, obs.stats.consecutiveFailures) };
}

function least(...values: bigint[]): bigint {
  return values.reduce((a, b) => (a < b ? a : b));
}
