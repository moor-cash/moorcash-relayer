import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import {
  NONCE_BYTES,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  nonceAddress,
  openNonce,
  readNonce,
} from '@moor/shielded/solana';
import type { AccountInfo, Nonce, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';

import type { Logger } from '../log';
import { RelayError } from '../relay-error';
import type { ErrorCode } from '../relay-error';
import type { Fees } from './fees';
import { nameOf } from './refusal';
import type { SolanaJob } from './relayer';
import type { Sender } from './sender';

/** What a swap may sign for ahead: money that arrives, or the two coins a bridge gives back. */
const PER_SWAP = 2;
/** The same step at several fees. */
const PER_NONCE = 4;
/** Each holds about 0.0015 SOL of the relayer's. They are made one by one, when those there are do not do. */
export const MAX_NONCES = 250;
/** As many accounts as a node looks up in one question. */
const AT_ONCE = 100;
/** For a page to sign with what it was lent. */
const LENT_MS = 3 * 60_000;
/** With none left, the swap that has waited longest gives its own up, but never before this. */
const SAFE_MS = 30 * 60_000;
/** A bridge can take days to give money back. */
const KEPT_MS = 8 * 24 * 60 * 60_000;
const ENDED_MS = 60 * 60_000;
const LOOK_EVERY_MS = 1_000;
const LONGEST_PAUSE_MS = 10 * 60_000;
/** How long between two looks at an account, by how long its step has waited. */
const paceFor = (waited: number) => {
  const [minutes, hours] = [waited / 60_000, waited / 3_600_000];
  return minutes < 3 ? 1_000 : minutes < 15 ? 3_000 : hours < 3 ? 20_000 : 5 * 60_000;
};
/** One signed for a higher fee may still go. */
const NEXT_FEE: readonly ErrorCode[] = ['fee_too_low', 'simulation_failed'];

const TOKEN_AMOUNT_AT = 64;
const TOKEN_ACCOUNT_BYTES = 165;

export interface Departure {
  /** The chain the swap left, or nothing when it left through this relayer. */
  from?: number;
  job: string;
}
export interface WaitingDeposit {
  nonce: SolanaAddress;
  transaction: Uint8Array;
  /** The key itself for SOL, or its account of a token, and what has to be there. */
  waitsFor: { account: SolanaAddress; amount: bigint };
}

interface Step {
  id: string;
  transaction: Uint8Array;
  /** What has to be there. */
  amount: bigint;
  /** What is in it for the relayer, in the coin it is paid in. */
  pays: bigint;
  /** What became of it once it was sent. */
  job?: SolanaJob;
}
/** A nonce in use: lent to a page, and then held by the transactions signed with it. */
interface Use {
  name: string;
  nonce: Nonce;
  swap: string;
  at: number;
  /** Whose transactions they are. The first one decides. */
  key?: SolanaAddress;
  /** Where the money comes to. */
  account?: SolanaAddress;
  steps: Step[];
  lookAt: number;
  refusals: number;
}

export interface WaitingOptions {
  rpc: SolanaRpc;
  sender: Sender;
  prices: Fees;
  log: Logger;
  now: () => number;
  /** Where they are kept across a restart; null keeps them in memory only. */
  file: string | null;
  requireFunds: (lamports: bigint) => Promise<unknown>;
  hasDeparted: (departure: Departure) => Promise<boolean>;
  /** Whose transaction it is, and what it pays. Throws when it could not be sent as it is. */
  check: (transaction: Uint8Array, nonce: Nonce) => { key: SolanaAddress; pays: bigint };
  send: (transaction: Uint8Array, nonce: Nonce) => Promise<SolanaJob>;
  isPaused: () => boolean;
}

const NAMES = Array.from({ length: MAX_NONCES }, (_, i) => `moor:${i}`);
const swapOf = ({ from, job }: Departure) => `${from ?? ''}:${job}`;
/** The lowest fee first, and of one fee the step that puts in the most. */
const byFeeThenAmount = (a: Step, b: Step) =>
  Number(a.pays - b.pays) || Number(b.amount - a.amount);
const sameValue = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(b);

/**
 * Deposits of swaps that end on Solana (ADR-0072 C10): signed by the one-time keys before their money is there and sent
 * once it is, so nobody has to keep a page open. An ordinary transaction is good for a minute. These name the value of a
 * nonce account instead, which is this relayer's, so only it can send them or make them void.
 */
export class WaitingDeposits {
  private readonly uses = new Map<string, Use>();
  /** Names with an account on its way. */
  private readonly opening = new Set<string>();
  /** The last value a name was used with. A node that is behind still shows it. */
  private readonly spent = new Map<string, Uint8Array>();
  private readonly ended = new Map<string, SolanaJob & { endedAt: number }>();
  /** Whether a question is on its way, and the nonces with a transaction on its way out. */
  private isAsking = false;
  private readonly trying = new Set<string>();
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

  job(id: string): SolanaJob | undefined {
    const ended = this.ended.get(id);
    if (ended) {
      const { endedAt: _, ...job } = ended;
      return job;
    }
    for (const { steps, at } of this.uses.values()) {
      const step = steps.find((s) => s.id === id);
      if (step) return step.job ? { ...step.job, id } : { id, status: 'waiting', createdAt: at };
    }
    return undefined;
  }

  /** A nonce to sign the last step of a swap with. */
  async lend(departure: Departure): Promise<Nonce> {
    const isOne = await this.options.hasDeparted(departure).catch(() => {
      throw new RelayError('unavailable', 'the relayer that sent the swap does not answer');
    });
    if (!isOne) {
      throw new RelayError('unsupported_transaction', 'no such swap has left', {
        reason: 'no_departure',
      });
    }
    const swap = swapOf(departure);
    const names = NAMES.filter((name) => this.isFree(name)).slice(0, AT_ONCE);
    const accounts = await this.accounts(names.map((name) => this.addressOf(name)));
    this.forget();
    if ([...this.uses.values()].filter((use) => use.swap === swap).length >= PER_SWAP) {
      throw new RelayError('unsupported_transaction', 'this swap has enough steps waiting', {
        reason: 'too_many',
      });
    }
    for (const [i, name] of names.entries()) {
      const value = this.valueOf(accounts[i]);
      const spent = this.spent.get(name);
      if (!this.isFree(name) || !value || (spent && sameValue(spent, value))) continue;
      return this.take(name, swap, value);
    }
    const unmade = names.find((name, i) => this.isFree(name) && !accounts[i]);
    if (unmade) return this.open(unmade, swap);
    return this.takeOldest(swap);
  }

  /** Keeps a transaction signed with a nonce that was lent, until its money is there. */
  add({ nonce, transaction, waitsFor: { account, amount } }: WaitingDeposit): { id: string } {
    const use = [...this.uses.values()].find((u) => u.nonce.nonce === nonce);
    const gone = () =>
      new RelayError('unsupported_transaction', 'this nonce is not lent to you', {
        reason: 'no_nonce',
      });
    if (!use) throw gone();
    const { key, pays } = this.options.check(transaction, use.nonce);
    if (use.key && use.key !== key) throw gone();
    const same = use.steps.find((step) => sameValue(step.transaction, transaction));
    if (same) return { id: same.id };
    if (use.account && use.account !== account)
      throw new RelayError('bad_request', 'all steps of a nonce wait for one account');
    if (use.steps.length >= PER_NONCE) {
      throw new RelayError('unsupported_transaction', 'this step is here at enough fees', {
        reason: 'too_many',
      });
    }
    const id = randomBytes(16).toString('hex');
    use.steps.push({ id, transaction, amount, pays });
    use.steps.sort(byFeeThenAmount);
    Object.assign(use, { key, account, lookAt: 0 });
    this.write();
    return { id };
  }

  /** Looks once at every account that is due, and sends what its money is there for. */
  async look(): Promise<void> {
    const now = this.options.now();
    this.forget();
    if (this.isAsking || this.options.isPaused()) return;
    const due = [...this.uses.values()].filter(
      (use) => use.account && use.lookAt <= now && !this.trying.has(use.name),
    );
    if (due.length === 0) return;
    for (const use of due) use.lookAt = now + paceFor(now - use.at);
    this.isAsking = true;
    // One question for all of them: the accounts with the money, then the nonces.
    const accounts = await this.accounts([
      ...due.map((use) => use.account!),
      ...due.map((use) => use.nonce.nonce),
    ])
      .catch(() => null)
      .finally(() => (this.isAsking = false));
    if (!accounts) return;
    await Promise.all(
      due.map((use, i) => {
        const value = this.valueOf(accounts[due.length + i]);
        const isOver = value && !sameValue(value, use.nonce.value);
        if (isOver) return this.settle(use);
        this.trying.add(use.name);
        return this.tryOne(use, heldIn(accounts[i]), now).finally(() =>
          this.trying.delete(use.name),
        );
      }),
    );
  }

  private async tryOne(use: Use, held: bigint, now: number): Promise<void> {
    // One that is on its way goes on. One that ran out of time can be sent again, for it is as good as before.
    if (use.steps.some(({ job }) => job?.status === 'sending')) return;
    let refused = false;
    for (const step of use.steps.filter(({ amount }) => held >= amount)) {
      try {
        step.job = await this.options.send(step.transaction, use.nonce);
        this.write();
        if (isOver(step.job)) this.end(use, step);
        return;
      } catch (error) {
        const code = error instanceof RelayError ? error.code : 'internal';
        this.options.log.info('waiting deposit not sent', { id: step.id, code });
        // A fee that is too low now may do in a moment, so the prices are looked at again at the usual pace.
        refused ||= code !== 'fee_too_low';
        if (!NEXT_FEE.includes(code)) break;
      }
    }
    if (!refused) return;
    use.lookAt = now + Math.min(2_000 * 2 ** use.refusals, LONGEST_PAUSE_MS);
    use.refusals += 1;
  }

  /** The nonce has moved on, so one of its transactions is on chain, and the others never will be. */
  private async settle(use: Use): Promise<void> {
    const sent = use.steps.filter((step) => step.job?.signature);
    const statuses = await this.options.rpc
      .statuses(sent.map((step) => step.job!.signature!))
      .catch(() => null);
    if (!statuses) return;
    const at = statuses.findIndex((status) => status !== null);
    const [step, status] = [sent[at], statuses[at]];
    if (step?.job && status && !isOver(step.job)) {
      step.job = {
        ...step.job,
        ...(status.err
          ? { status: 'failed', error: { code: 'simulation_failed', message: 'it failed' } }
          : { status: 'landed', slot: status.slot }),
      };
    }
    this.end(use, step);
  }

  private end(use: Use, step?: Step): void {
    if (step?.job)
      this.ended.set(step.id, { ...step.job, id: step.id, endedAt: this.options.now() });
    this.release(use);
    this.write();
  }

  private release(use: Use): void {
    if (use.steps.some((step) => step.job)) this.spent.set(use.name, use.nonce.value);
    this.uses.delete(use.name);
  }

  /** Lets go of nonces nobody signed with, and of money that never came. */
  private forget(): void {
    const now = this.options.now();
    for (const use of [...this.uses.values()]) {
      const [over] = use.steps.filter(({ job }) => job && isOver(job));
      if (over) this.end(use, over);
      else if (now - use.at > (use.account ? KEPT_MS : LENT_MS)) this.release(use);
    }
    for (const [id, { endedAt }] of this.ended) if (now - endedAt > ENDED_MS) this.ended.delete(id);
  }

  private take(name: string, swap: string, value: Uint8Array): Nonce {
    const nonce = { nonce: this.addressOf(name), value };
    const at = this.options.now();
    this.uses.set(name, { name, nonce, swap, at, steps: [], lookAt: 0, refusals: 0 });
    return nonce;
  }

  private async open(name: string, swap: string): Promise<Nonce> {
    const { sender, prices, requireFunds, log } = this.options;
    this.opening.add(name);
    try {
      const rent = await prices.rentOf(NONCE_BYTES);
      await requireFunds(rent + sender.cost);
      await sender.send(openNonce({ owner: sender.address, name, rent }));
      const [made] = await this.accounts([this.addressOf(name)]);
      const value = this.valueOf(made);
      if (!value) throw new Error('the account is not there yet');
      return this.take(name, swap, value);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      log.warn('no nonce account', { error: nameOf(error) });
      throw new RelayError('unavailable', 'no node of the network answers; try again');
    } finally {
      this.opening.delete(name);
    }
  }

  /**
   * With all of them in use, the swap that has waited longest loses its own. Bridges pay within minutes, or give the
   * money back within a quarter of an hour. Its money is safe, and its page puts it in when it is next open.
   */
  private takeOldest(swap: string): Nonce {
    const now = this.options.now();
    const [oldest] = [...this.uses.values()]
      .filter((use) => now - use.at > SAFE_MS && !use.steps.some((step) => step.job))
      .sort((a, b) => a.at - b.at);
    if (!oldest) throw new RelayError('unavailable', 'too many steps are waiting here');
    this.release(oldest);
    const nonce = this.take(oldest.name, swap, oldest.nonce.value);
    this.write();
    return nonce;
  }

  private addressOf = (name: string) => nonceAddress(this.options.sender.address, name);

  private isFree = (name: string) => !this.uses.has(name) && !this.opening.has(name);

  private async accounts(addresses: SolanaAddress[]): Promise<(AccountInfo | null)[]> {
    const parts: SolanaAddress[][] = [];
    for (let at = 0; at < addresses.length; at += AT_ONCE)
      parts.push(addresses.slice(at, at + AT_ONCE));
    return (await Promise.all(parts.map((part) => this.options.rpc.accounts(part)))).flat();
  }

  /** What a nonce account holds now. Somebody else's is none. */
  private valueOf(account: AccountInfo | null | undefined): Uint8Array | undefined {
    const nonce = account?.owner === SYSTEM_PROGRAM ? readNonce(account.data) : null;
    return nonce?.owner === this.options.sender.address ? nonce.value : undefined;
  }

  private read(): void {
    const { file, log } = this.options;
    if (!file) return;
    let kept: Kept[];
    try {
      kept = JSON.parse(readFileSync(file, 'utf8')) as Kept[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log.error('waiting deposits cannot be read', { file });
      return;
    }
    for (const { name, value, swap, at, key, account, steps } of kept) {
      this.uses.set(name, {
        ...{ name, swap, at, key, account, lookAt: 0, refusals: 0 },
        nonce: { nonce: this.addressOf(name), value: fromBase64(value) },
        steps: steps.map(({ id, transaction, amount, pays, job }) => ({
          ...{ id, transaction: fromBase64(transaction) },
          ...{ amount: BigInt(amount), pays: BigInt(pays) },
          // Nobody follows it any more. Whether it is through is read from the nonce.
          ...(job && { job: { ...job, status: 'unknown' as const } }),
        })),
      });
    }
  }

  private write(): void {
    const { file, log } = this.options;
    if (!file) return;
    const kept = [...this.uses.values()].flatMap((use): Kept[] =>
      use.key && use.account
        ? [
            {
              ...{ name: use.name, value: toBase64(use.nonce.value), swap: use.swap, at: use.at },
              ...{ key: use.key, account: use.account },
              steps: use.steps.map(({ transaction, amount, pays, ...step }) => ({
                ...{ ...step, transaction: toBase64(transaction) },
                ...{ amount: amount.toString(), pays: pays.toString() },
              })),
            },
          ]
        : [],
    );
    try {
      writeFileSync(`${file}.new`, JSON.stringify(kept), { mode: 0o600 });
      renameSync(`${file}.new`, file);
    } catch (error) {
      log.error('waiting deposits cannot be written', { error: nameOf(error) });
    }
  }
}

interface Kept {
  name: string;
  value: string;
  swap: string;
  at: number;
  key: SolanaAddress;
  account: SolanaAddress;
  steps: { id: string; transaction: string; amount: string; pays: string; job?: SolanaJob }[];
}

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

/** On chain for good, whichever way it went. One that only ran out of time may still be sent. */
const isOver = ({ status, error }: SolanaJob) =>
  status === 'landed' || (status === 'failed' && error?.code === 'simulation_failed');

/** SOL of a key, or the tokens in an account. */
function heldIn(account: AccountInfo | null | undefined): bigint {
  if (!account) return 0n;
  if (account.owner === SYSTEM_PROGRAM) return account.lamports;
  const isToken = account.owner === TOKEN_PROGRAM || account.owner === TOKEN_2022_PROGRAM;
  if (!isToken || account.data.length < TOKEN_ACCOUNT_BYTES) return 0n;
  const view = new DataView(account.data.buffer, account.data.byteOffset);
  return view.getBigUint64(TOKEN_AMOUNT_AT, true);
}
