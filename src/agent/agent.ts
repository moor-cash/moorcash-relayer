import type { Hex } from 'viem';

import { escalatePause, pauseRelayer, readPause, resumeRelayer } from '../pause';
import type { Pause } from '../pause';
import type { Alerts } from './alerts';
import type { AgentConfig } from './config';
import { evaluate } from './decide';
import type { Finding, Observation, StatsReading } from './decide';
import { eth, gwei, moor, utc } from './format';
import { advance, emptyLedger, nextReportAt, reportText } from './ledger';
import { recall, remember } from './memory';
import type { Memory } from './memory';
import {
  MAX_ATTEMPTS,
  continueTrial,
  planFees,
  planRpc,
  planStake,
  retryAt,
  shouldResume,
} from './plan';

/** Rounds in a row without an answer before a relayer that is still running is restarted. */
const HUNG_ROUNDS = 3;

const COMMANDS = [
  '/status  what the relayer is doing',
  '/fee  the fee it asks now',
  '/report  earned and spent since the last report',
  '/pause  stop taking transactions',
  '/resume  start again',
].join('\n');

export interface AgentOptions {
  config: AgentConfig;
  observe: () => Promise<Observation>;
  alerts: Alerts;
  relayer: {
    settings(fees: ReadonlyMap<number, bigint>, rpc: ReadonlyMap<number, number[]>): void;
    stake(action: 'join' | 'add', amount: bigint): Promise<Hex>;
    restart(): void;
  };
  /** Where the daily report goes. */
  report?: (text: string) => void;
  now?: () => Date;
}

/**
 * Runs the relayer the way a careful person would: every round it reads, decides, acts within the operator's limits and
 * says what changed. It never sees the key; the relayer process signs, and holds the limits itself.
 */
export class Agent {
  private readonly memory: Memory;
  private last: Observation | null = null;
  private findings: readonly Finding[] = [];
  private silentRounds = 0;
  /** Stake added since the last round, for the ledger. */
  private added = 0n;

  constructor(private readonly options: AgentOptions) {
    const now = this.now().getTime();
    const { memoryFile, reportHourUtc } = options.config;
    this.memory = recall(memoryFile, now, nextReportAt(now, reportHourUtc));
  }

  async check(): Promise<void> {
    const { config, alerts, relayer } = this.options;
    const { memory } = this;
    const obs = await this.options.observe();
    memory.trial = continueTrial(memory.trial, obs);
    const findings = evaluate(obs, {
      ...config,
      // On trial, one more failure is enough.
      maxFailedSubmissions: memory.trial ? memory.trial.forgiven + 1 : config.maxFailedSubmissions,
    });

    this.pauseFor(findings);
    this.tryAgain(findings, obs);
    const pause = readPause(config.pauseFile);
    if (pause) findings.push(pausedFinding(pause));

    this.restartIfHung(obs);
    const plan = planFees(obs, config);
    findings.push(...plan.findings);
    relayer.settings(plan.fees, planRpc(obs.chains));
    this.noteFees(obs, plan.fees);
    memory.ledger = advance(memory.ledger, this.last, obs, this.added);
    this.added = 0n;
    if (!pause) findings.push(...(await this.keepStake(obs)));

    alerts.update(findings);
    this.last = obs;
    this.findings = findings;
    this.reportIfDue();
    try {
      remember(config.memoryFile, memory);
    } catch (error) {
      alerts.note('memory_failed', (error as NodeJS.ErrnoException).code ?? 'unknown');
    }
  }

  /** The owner's commands. None of them moves money or changes a limit. */
  answer(command: string): string {
    switch (command) {
      case '/status':
        return this.statusText();
      case '/fee':
        return this.feeText();
      case '/report':
        return reportText(this.memory.ledger, this.now().getTime());
      case '/pause':
        return this.pauseForOwner();
      case '/resume':
        return this.resumeForOwner();
      default:
        return COMMANDS;
    }
  }

  private pauseFor(findings: Finding[]): void {
    const { pauseFile } = this.options.config;
    const lasting = findings.find((f) => f.pause && !f.passing);
    const trigger = lasting ?? findings.find((f) => f.pause);
    if (!trigger?.pause) return;
    try {
      const current = readPause(pauseFile);
      if (!current) {
        const attempt = trigger.passing ? { attempt: this.memory.trial?.attempt ?? 0 } : {};
        pauseRelayer(pauseFile, trigger.pause, this.now(), attempt);
      } else if (lasting && (current.attempt !== null || current.byOwner)) {
        // Neither the agent nor a chat message may lift this one.
        escalatePause(pauseFile, trigger.pause, this.now());
      }
    } catch (error) {
      findings.push({
        key: 'pause_failed',
        level: 'error',
        event: 'pause_failed',
        detail: `could not write the pause file (${(error as NodeJS.ErrnoException).code ?? 'unknown'}); stop the relayer by hand`,
      });
    }
  }

  private tryAgain(findings: readonly Finding[], obs: Observation): void {
    const { config, alerts } = this.options;
    const pause = readPause(config.pauseFile);
    if (!pause || pause.attempt === null || obs.stats === 'unreachable') return;
    if (!shouldResume(pause, findings, this.now().getTime())) return;
    this.beginTrial(pause.attempt + 1, obs.stats);
    resumeRelayer(config.pauseFile);
    alerts.event('info', 'trying_again', `attempt ${pause.attempt + 1} of ${MAX_ATTEMPTS}`);
  }

  private beginTrial(attempt: number, stats: StatsReading): void {
    this.memory.trial = {
      attempt,
      forgiven: stats.consecutiveFailures,
      lastConfirmed: stats.lastConfirmed?.txHash ?? null,
    };
  }

  private restartIfHung(obs: Observation): void {
    this.silentRounds = obs.stats === 'unreachable' ? this.silentRounds + 1 : 0;
    if (this.silentRounds < HUNG_ROUNDS) return;
    this.silentRounds = 0;
    this.options.alerts.event('warn', 'relayer_restarted', 'it stopped answering');
    this.options.relayer.restart();
  }

  private noteFees({ stats }: Observation, fees: ReadonlyMap<number, bigint>): void {
    if (stats === 'unreachable') return;
    for (const [chainId, fee] of fees) {
      const before = stats.fees[chainId];
      if (before === undefined || before === fee) continue;
      this.options.alerts.note('fee_changed', `chain ${chainId}: ${eth(before)} to ${eth(fee)}`);
    }
  }

  private async keepStake(obs: Observation): Promise<Finding[]> {
    const plan = planStake(obs, this.options.config);
    if (!plan) return [];
    if ('finding' in plan) return [plan.finding];
    const { action, amount } = plan;
    try {
      const txHash = await this.options.relayer.stake(action, amount);
      this.added += amount;
      const event = action === 'join' ? 'registered' : 'stake_added';
      this.options.alerts.event('info', event, `${moor(amount)} staked in ${txHash}`);
      return [];
    } catch (error) {
      return [
        {
          key: 'stake_failed',
          level: 'error',
          event: 'stake_failed',
          detail: `could not stake ${moor(amount)}: ${(error as Error).message}`,
        },
      ];
    }
  }

  private reportIfDue(): void {
    const { memory } = this;
    const now = this.now().getTime();
    if (now < memory.reportAt) return;
    this.options.report?.(reportText(memory.ledger, now));
    memory.ledger = emptyLedger(now);
    memory.reportAt = nextReportAt(now, this.options.config.reportHourUtc);
  }

  private pauseForOwner(): string {
    const { pauseFile } = this.options.config;
    const pause = readPause(pauseFile);
    if (pause && pause.attempt === null) return 'Already paused. /status says why.';
    const reason = 'paused by the owner';
    // Takes over from a pause the agent would lift by itself.
    if (pause) escalatePause(pauseFile, reason, this.now(), { byOwner: true });
    else pauseRelayer(pauseFile, reason, this.now(), { byOwner: true });
    return 'Paused. New transactions go to other relayers. /resume starts again.';
  }

  private resumeForOwner(): string {
    const { pauseFile, maxFailedSubmissions } = this.options.config;
    const pause = readPause(pauseFile);
    if (!pause) return 'It is not paused.';
    if (!pause.byOwner && pause.attempt === null) {
      return `This pause can only be lifted on the server: ${pause.reason}`;
    }
    resumeRelayer(pauseFile);
    // The failures so far are forgiven, or the next round would pause again for them.
    const stats = this.last?.stats;
    if (stats && stats !== 'unreachable' && stats.consecutiveFailures >= maxFailedSubmissions) {
      this.beginTrial(0, stats);
    }
    return 'Taking transactions again.';
  }

  private statusText(): string {
    const obs = this.last;
    if (!obs) return 'Just started; the first check is not done yet.';
    const pause = readPause(this.options.config.pauseFile);
    const running = obs.stats === 'unreachable' ? 'Not answering' : 'Relaying';
    const { registry } = obs;
    return [
      pause ? `Paused: ${pause.reason}` : running,
      ...obs.chains.map(({ balance, gasPrice }) =>
        balance === null || gasPrice === null
          ? 'Chain: no answer'
          : `Gas wallet: ${eth(balance)}, gas ${gwei(gasPrice)}`,
      ),
      ...(typeof registry === 'object'
        ? [`Stake: ${moor(registry.staked)}, minimum ${moor(registry.minStake)}`]
        : []),
      ...this.findings.filter((f) => f.event !== 'paused').map((f) => `! ${f.detail}`),
    ].join('\n');
  }

  private feeText(): string {
    const stats = this.last?.stats;
    if (!stats || stats === 'unreachable') return 'The relayer has not answered yet.';
    return [...this.options.config.chains.values()]
      .map(({ chainId, minFee, maxFee }) => {
        const range =
          minFee === maxFee ? 'fixed' : `follows gas from ${eth(minFee)} to ${eth(maxFee)}`;
        return `Chain ${chainId}: ${eth(stats.fees[chainId] ?? 0n)}, ${range}`;
      })
      .join('\n');
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function pausedFinding(pause: Pause): Finding {
  const at = retryAt(pause);
  const next =
    at !== null
      ? `tries again after ${utc(at)}`
      : pause.byOwner || pause.attempt !== null
        ? '/resume starts again'
        : 'delete the pause file once this is dealt with';
  return {
    // Keyed by reason as well, so a pause that turns serious is announced again.
    key: `paused:${pause.reason}`,
    level: 'error',
    event: 'paused',
    detail: `new relay requests are refused (${pause.reason}); ${next}`,
  };
}
