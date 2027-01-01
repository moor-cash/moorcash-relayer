import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { accountOf } from '@moor/shielded';
import type { Address } from 'viem';

import type { HeldAsk } from './held';
import type { Logger } from './log';
import { RelayError } from './relay-error';
import type { ErrorCode } from './relay-error';
import { parseRelayRequest } from './validate';
import type { RunRequest, WaitingRequest } from './validate';

/** Two ends of a swap, each at a few fees, and once more when the amounts are known to the last unit. */
const MAX_PER_DEPARTURE = 12;
const MAX_WAITING = 10_000;
/** With no room left, the swap that has waited longest gives its own up, but never before this. */
const SAFE_MS = 30 * 60_000;
/** A bridge can take days to give money back. */
const KEPT_MS = 8 * 24 * 60 * 60_000;
/** How long between two looks at an account, by how long its step has waited. */
const paceFor = (waited: number) => {
  const [minutes, hours] = [waited / 60_000, waited / 3_600_000];
  // Most bridges pay within seconds.
  return minutes < 3 ? 500 : minutes < 15 ? 2_000 : hours < 3 ? 20_000 : 5 * 60_000;
};
/** After a refusal the next try waits twice as long as the one before, up to this. */
const LONGEST_PAUSE_MS = 10 * 60_000;
/** A step signed for a higher fee may still go: that one sells more of the coin, with more room for the market. */
const NEXT_FEE: readonly ErrorCode[] = ['fee_too_low', 'simulation_failed'];
const LOOK_EVERY_MS = 500;
/** For the page that handed it in to hear how it ended. */
const ENDED_MS = 60 * 60_000;
/** Lines in the file that no longer count, before it is written anew. */
const SPARE_LINES = 1_000;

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
const swapOf = ({ waitsFor: { from, job } }: WaitingRequest) => `${from ?? ''}:${job}`;

/** The lowest fee first, and of one fee the step that puts in the most. */
const byFeeThenAmount = ({ request: a }: Waiting, { request: b }: Waiting) =>
  Number(a.run.fee - b.run.fee) || Number(b.waitsFor.amount - a.waitsFor.amount);

/** The file has one of these a line: a step as it was handed in, or that it is no longer waited for. */
type Line = { id: string; at: number; body: unknown } | { gone: string };
const lineOf = ({ id, at, request: { chainId, run, waitsFor } }: Waiting): Line => ({
  ...{ id, at },
  body: {
    chainId,
    run: { contract: run.contract, data: run.data },
    waitsFor: { ...waitsFor, amount: waitsFor.amount.toString() },
  },
});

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
  /** Rejects when no node answers; null for a token that does not say. */
  held: (chainId: number, asks: readonly HeldAsk[]) => Promise<(bigint | null)[]>;
  isPaused: () => boolean;
  /** How many it keeps. */
  most?: number;
}

/**
 * The last steps of swaps between chains (ADR-0072 C10): signed by the one-time accounts before their money is there, and
 * sent once it is, so nobody has to keep a page open. A step says where its money goes and what it pays, and this relayer
 * can change neither. Of the same step at several fees the lowest that pays for the gas of the moment goes.
 */
export class WaitingSteps {
  private readonly all = new Map<string, Waiting>();
  private readonly ended = new Map<string, { job: string; at: number }>();
  /** Chains with a question on its way, and money with a step on its way out. */
  private readonly asking = new Set<number>();
  private readonly trying = new Set<string>();
  private lines = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: WaitingOptions) {
    this.read();
  }

  start(): void {
    this.timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async add(request: WaitingRequest): Promise<{ id: string }> {
    const { waitsFor, run } = request;
    const known = () => [...this.all.values()].find((w) => w.request.run.data === run.data);
    const ofSameSwap = () =>
      [...this.all.values()].filter((other) => swapOf(other.request) === swapOf(request));
    if (!known() && ofSameSwap().length === 0) await this.assertDeparted(waitsFor);
    const same = known();
    if (same) return { id: same.id };
    const beside = ofSameSwap();
    if (beside.length >= MAX_PER_DEPARTURE) {
      throw new RelayError('unsupported_transaction', 'this swap has enough steps waiting', {
        reason: 'too_many',
      });
    }
    if (this.all.size >= (this.options.most ?? MAX_WAITING)) this.dropOldest();
    const id = randomBytes(16).toString('hex');
    this.take(id, this.options.now(), request);
    this.note(lineOf(this.all.get(id)!));
    return { id };
  }

  /**
   * Bridges pay within minutes, or give the money back within a quarter of an hour. What waits longer is most likely for
   * money that never comes, and if it does, the page puts it in when it is next open.
   */
  private dropOldest(): void {
    const late = this.options.now() - SAFE_MS;
    const [oldest] = [...this.all.values()]
      .filter(({ at, job }) => at < late && !job)
      .sort((a, b) => a.at - b.at);
    if (!oldest) throw new RelayError('unavailable', 'too many steps are waiting here');
    const swap = swapOf(oldest.request);
    for (const one of [...this.all.values()])
      if (!one.job && swapOf(one.request) === swap) this.drop(one);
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
    const ended = this.ended.get(id);
    if (ended) return { job: ended.job };
    const one = this.all.get(id);
    if (!one) return undefined;
    return one.job ? { job: one.job } : { waiting: true, chainId: one.request.chainId };
  }

  /** Looks once at every account that is due, and sends what its money is there for. */
  async look(): Promise<void> {
    const now = this.options.now();
    this.forget(now);
    if (this.options.isPaused()) return;
    const due = new Map<number, Map<string, Waiting[]>>();
    for (const one of this.all.values()) {
      const { chainId } = one.request;
      const money = moneyOf(one);
      if (one.job || one.lookAt > now || this.asking.has(chainId) || this.trying.has(money))
        continue;
      one.lookAt = now + paceFor(now - one.at);
      const onChain = due.get(chainId) ?? new Map<string, Waiting[]>();
      due.set(chainId, onChain.set(money, [...(onChain.get(money) ?? []), one]));
    }
    // Each chain on its own: a slow node holds up nobody elsewhere.
    await Promise.all([...due].map(([chainId, money]) => this.lookOn(chainId, money, now)));
  }

  private async lookOn(chainId: number, due: Map<string, Waiting[]>, now: number): Promise<void> {
    this.asking.add(chainId);
    const asks = [...due.values()].map((steps) => {
      const { account, request } = steps[0]!;
      return { owner: account, token: request.waitsFor.token };
    });
    const held = await this.options
      .held(chainId, asks)
      .catch(() => null)
      .finally(() => this.asking.delete(chainId));
    if (!held) return;
    await Promise.all(
      [...due].map(async ([money, steps], i) => {
        this.trying.add(money);
        await this.tryOne(steps, held[i] ?? null, now).finally(() => this.trying.delete(money));
      }),
    );
  }

  private async tryOne(steps: Waiting[], held: bigint | null, now: number): Promise<void> {
    if (held === null) return this.pause(steps, now);
    const ready = steps.filter((step) => held >= step.request.waitsFor.amount);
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
    if (refused) this.pause(steps, now);
  }

  private pause(steps: Waiting[], now: number): void {
    for (const one of steps) {
      one.lookAt = now + Math.min(2_000 * 2 ** one.refusals, LONGEST_PAUSE_MS);
      one.refusals += 1;
    }
  }

  /** Lets go of what is through, of whatever else was signed for the same swap, and of what ran out of time. */
  private forget(now: number): void {
    for (const [id, { at }] of this.ended) if (now - at > ENDED_MS) this.ended.delete(id);
    for (const one of [...this.all.values()]) {
      const status = one.job && this.options.statusOf(one.job);
      if (status === 'failed') {
        delete one.job;
        this.pause([one], now);
      } else if (one.job && status === undefined) {
        this.drop(one);
      } else if (one.job && status === 'confirmed') {
        this.ended.set(one.id, { job: one.job, at: now });
        this.end(one);
      }
      const isLate = one.request.run.deadline * 1_000n <= BigInt(now) || now - one.at > KEPT_MS;
      if (!one.job && isLate) this.drop(one);
    }
  }

  /**
   * A bridge either pays on the other chain or gives the money back, so with one end through nothing comes at the other.
   * On the same chain a second coin may still be on its way.
   */
  private end(through: Waiting): void {
    const [swap, money] = [swapOf(through.request), moneyOf(through)];
    for (const one of [...this.all.values()]) {
      const isElsewhere = one.request.chainId !== through.request.chainId;
      const isOver = moneyOf(one) === money || (isElsewhere && swapOf(one.request) === swap);
      if (one === through || (isOver && !one.job)) this.drop(one);
    }
  }

  private drop(one: Waiting): void {
    if (this.all.delete(one.id)) this.note({ gone: one.id });
  }

  private take(id: string, at: number, request: WaitingRequest): void {
    const account = accountOf(request.run.contract, request.run.key);
    this.all.set(id, { id, at, request, account, lookAt: 0, refusals: 0 });
  }

  private read(): void {
    const { file, log } = this.options;
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log.error('waiting steps cannot be read', { file });
      return;
    }
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        const kept = JSON.parse(line) as Line;
        if ('gone' in kept) {
          this.all.delete(kept.gone);
          continue;
        }
        const request = parseRelayRequest(kept.body);
        if ('waitsFor' in request) this.take(kept.id, kept.at, request);
      } catch {
        // The machine went down in the middle of it.
        log.warn('a waiting step cannot be read', { file });
      }
    }
    this.rewrite();
  }

  /** Adds a line to the file. Writing all of it for every step would take longer the more people swap. */
  private note(line: Line): void {
    const { file } = this.options;
    if (!file) return;
    this.lines += 1;
    if (this.lines > 2 * this.all.size + SPARE_LINES) return this.rewrite();
    this.attempt(() => appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 }));
  }

  private rewrite(): void {
    const { file } = this.options;
    if (!file) return;
    const lines = [...this.all.values()].map((one) => `${JSON.stringify(lineOf(one))}\n`);
    this.lines = lines.length;
    this.attempt(() => {
      writeFileSync(`${file}.new`, lines.join(''), { mode: 0o600 });
      renameSync(`${file}.new`, file);
    });
  }

  private attempt(write: () => void): void {
    try {
      write();
    } catch (error) {
      this.options.log.error('waiting steps cannot be written', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}
