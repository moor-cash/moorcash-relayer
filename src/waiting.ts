import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import { accountOf } from '@moor/shielded';
import type { Address } from 'viem';

import type { Logger } from './log';
import { RelayError } from './relay-error';
import type { ErrorCode } from './relay-error';
import { parseRelayRequest } from './validate';
import type { RunRequest, WaitingRequest } from './validate';

/** Two ends of a swap, each at a few fees, and once more when the amounts are known to the last unit. */
const MAX_PER_DEPARTURE = 12;
const MAX_WAITING = 2_000;
/** A bridge can take days to give money back. */
const KEPT_MS = 8 * 24 * 60 * 60_000;
/** How long between two looks at an account, by how long its step has waited. */
const paceFor = (waited: number) =>
  waited < 15 * 60_000 ? 1_500 : waited < 3 * 60 * 60_000 ? 20_000 : 5 * 60_000;
/** After a refusal the next try waits twice as long as the one before, up to this. */
const LONGEST_PAUSE_MS = 10 * 60_000;
/** A step signed for a higher fee may still go: that one sells more of the coin, with more room for the market. */
const NEXT_FEE: readonly ErrorCode[] = ['fee_too_low', 'simulation_failed'];
const LOOK_EVERY_MS = 1_000;

interface Waiting {
  id: string;
  /** Since when, in milliseconds. */
  at: number;
  request: WaitingRequest;
  account: Address;
  lookAt: number;
  refusals: number;
  /** The job it became. */
  job?: string;
}

/** Steps for the same coin of the same account are one step at several fees. */
const moneyOf = ({ request: { chainId, run, waitsFor } }: Waiting) =>
  `${chainId}:${run.key}:${waitsFor.token}`;

/** The lowest fee first, and of one fee the step that puts in the most. */
const byFeeThenAmount = ({ request: a }: Waiting, { request: b }: Waiting) =>
  Number(a.run.fee - b.run.fee) || Number(b.waitsFor.amount - a.waitsFor.amount);

export interface WaitingOptions {
  /** Where they are kept across a restart; null keeps them in memory only. */
  file: string | null;
  now: () => number;
  log: Logger;
  /** Sends a step like any other order of an account, or refuses it. */
  send: (request: RunRequest) => Promise<{ id: string }>;
  statusOf: (job: string) => string | undefined;
  /**
   * Whether the job is a swap to another chain that has not failed: one this relayer sent, or the operator's other one,
   * which serves the chain `from`. Rejects when that one does not answer.
   */
  isDeparture: (job: string, from?: number) => Promise<boolean>;
  held: (chainId: number, owner: Address, token: Address) => Promise<bigint>;
  isPaused: () => boolean;
}

/**
 * The last steps of swaps between chains (ADR-0072 C10): signed by the one-time accounts before their money is there, and
 * sent once it is, so nobody has to keep a page open. A step says where its money goes and what it pays, and this relayer
 * can change neither. Of the same step at several fees the lowest that pays for the gas of the moment goes.
 */
export class WaitingSteps {
  private readonly all = new Map<string, Waiting>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: WaitingOptions) {
    this.read();
  }

  start(): void {
    const again = () => {
      this.timer = setTimeout(() => void this.look().finally(again), LOOK_EVERY_MS);
      this.timer.unref();
    };
    again();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  async add(request: WaitingRequest): Promise<{ id: string }> {
    const { waitsFor, run } = request;
    const known = () => [...this.all.values()].find((w) => w.request.run.data === run.data);
    const ofSameSwap = () =>
      [...this.all.values()].filter(
        ({ request: { waitsFor: other } }) =>
          other.job === waitsFor.job && other.from === waitsFor.from,
      );
    if (!known() && ofSameSwap().length === 0) await this.assertDeparted(waitsFor);
    const same = known();
    if (same) return { id: same.id };
    const beside = ofSameSwap();
    if (beside.length >= MAX_PER_DEPARTURE) {
      throw new RelayError('unsupported_transaction', 'this swap has enough steps waiting', {
        reason: 'too_many',
      });
    }
    if (this.all.size >= MAX_WAITING)
      throw new RelayError('unavailable', 'too many steps are waiting here');
    const id = randomBytes(16).toString('hex');
    this.take(id, this.options.now(), request);
    this.write();
    return { id };
  }

  private async assertDeparted({ job, from }: WaitingRequest['waitsFor']): Promise<void> {
    const isOne = await this.options.isDeparture(job, from).catch(() => {
      throw new RelayError('unavailable', 'the relayer that sent the swap does not answer');
    });
    if (!isOne) {
      throw new RelayError('unsupported_transaction', 'this relayer sent no such swap', {
        reason: 'no_departure',
      });
    }
  }

  /** The job a step became, or that it still waits. */
  find(id: string): { waiting: true; chainId: number } | { job: string } | undefined {
    const one = this.all.get(id);
    if (!one) return undefined;
    return one.job ? { job: one.job } : { waiting: true, chainId: one.request.chainId };
  }

  /** Looks once at every account that is due, and sends what its money is there for. */
  async look(): Promise<void> {
    const now = this.options.now();
    this.forget(now);
    if (this.options.isPaused()) return;
    const due = [...this.all.values()].filter((w) => !w.job && w.lookAt <= now);
    const byMoney = new Map<string, Waiting[]>();
    for (const one of due) {
      one.lookAt = now + paceFor(now - one.at);
      byMoney.set(moneyOf(one), [...(byMoney.get(moneyOf(one)) ?? []), one]);
    }
    await Promise.all([...byMoney.values()].map((steps) => this.tryOne(steps, now)));
  }

  private async tryOne(steps: Waiting[], now: number): Promise<void> {
    const ready = await this.withMoney(steps);
    ready.sort(byFeeThenAmount);
    let refused = false;
    for (const step of ready) {
      const { chainId, run } = step.request;
      try {
        step.job = (await this.options.send({ chainId, run })).id;
        return;
      } catch (error) {
        const code = error instanceof RelayError ? error.code : 'internal';
        this.options.log.info('waiting step not sent', { id: step.id, chainId, code });
        // A fee that is too low now may do in a moment, so the prices are looked at again at the usual pace.
        refused ||= code !== 'fee_too_low';
        if (!NEXT_FEE.includes(code)) break;
      }
    }
    if (!refused) return;
    for (const one of steps) {
      one.lookAt = now + Math.min(2_000 * 2 ** one.refusals, LONGEST_PAUSE_MS);
      one.refusals += 1;
    }
  }

  private async withMoney(steps: Waiting[]): Promise<Waiting[]> {
    const { account, request } = steps[0]!;
    const held = await this.options
      .held(request.chainId, account, request.waitsFor.token)
      .catch(() => null);
    return held === null ? [] : steps.filter((step) => held >= step.request.waitsFor.amount);
  }

  /** Lets go of what is through, of whatever else was signed for the same money, and of what ran out of time. */
  private forget(now: number): void {
    const before = this.all.size;
    for (const one of [...this.all.values()]) {
      const status = one.job && this.options.statusOf(one.job);
      if (status === 'failed') {
        delete one.job;
        one.refusals += 1;
        one.lookAt = now + Math.min(2_000 * 2 ** one.refusals, LONGEST_PAUSE_MS);
      } else if (one.job && status === undefined) {
        this.all.delete(one.id);
      } else if (status === 'confirmed') {
        for (const other of [...this.all.values()])
          if (other !== one && moneyOf(other) === moneyOf(one)) this.all.delete(other.id);
      }
      const isLate = one.request.run.deadline * 1_000n <= BigInt(now) || now - one.at > KEPT_MS;
      if (!one.job && isLate) this.all.delete(one.id);
    }
    if (this.all.size !== before || [...this.all.values()].some((w) => w.job)) this.write();
  }

  private take(id: string, at: number, request: WaitingRequest): void {
    const account = accountOf(request.run.contract, request.run.key);
    this.all.set(id, { id, at, request, account, lookAt: 0, refusals: 0 });
  }

  private read(): void {
    const { file, log } = this.options;
    if (!file) return;
    let kept: { id: string; at: number; body: unknown }[];
    try {
      kept = JSON.parse(readFileSync(file, 'utf8')) as typeof kept;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log.error('waiting steps cannot be read', { file });
      return;
    }
    for (const { id, at, body } of kept) {
      const request = parseRelayRequest(body);
      if ('waitsFor' in request) this.take(id, at, request);
    }
  }

  private write(): void {
    const { file, log, statusOf } = this.options;
    if (!file) return;
    const kept = [...this.all.values()]
      .filter((w) => !w.job || statusOf(w.job) !== 'confirmed')
      .map(({ id, at, request: { chainId, run, waitsFor } }) => ({
        ...{ id, at },
        body: {
          chainId,
          run: { contract: run.contract, data: run.data },
          waitsFor: { ...waitsFor, amount: waitsFor.amount.toString() },
        },
      }));
    try {
      writeFileSync(`${file}.new`, JSON.stringify(kept), { mode: 0o600 });
      renameSync(`${file}.new`, file);
    } catch (error) {
      log.error('waiting steps cannot be written', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}
