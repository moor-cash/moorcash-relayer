import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  TransactionExpiredError,
  TransactionFailedError,
  advanceNonce,
  createTokenAccount,
  messageOf,
  readMessage,
  tokenAccountOf,
} from '@moor/shielded/solana';
import type { Nonce, ReadMessage, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { hexToBytes, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { RelayError } from '../relayer';
import { booksOf } from './books';
import type { Books } from './books';
import { ownedBy } from './envelopes';
import { Failures } from './failures';
import type { Fees } from './fees';
import { nameOf } from './refusal';
import type { SolanaJob } from './relayer';
import { SIGNATURE_LAMPORTS, keySignatureOf } from './sender';
import type { Sender } from './sender';

export interface SponsorOptions {
  rpc: SolanaRpc;
  sender: Sender;
  prices: Fees;
  log: Logger;
  now: () => number;
  /** Throws when the relayer could not pay this much and go on working. */
  requireFunds: (lamports: bigint) => Promise<unknown>;
  /** Programs a crossing calls, besides Solana's own. */
  programs: ReadonlySet<SolanaAddress>;
  /** Those of them that take money to another chain. */
  bridges: ReadonlySet<SolanaAddress>;
  /** Whether a fee in this token may stand for so many lamports. */
  risk: (mint: SolanaAddress, lamports: bigint) => boolean;
}

interface Sponsored {
  job: SolanaJob;
  digest: string;
}

const ANSWER_MS = 1_500;
const JOB_TTL_MS = 60 * 60_000;
const MAX_JOBS = 10_000;
/**
 * How much dearer than one of the relayer's own a transaction may be to send. A failed one costs that as well, and no fee
 * comes in for it.
 */
const MAX_TIMES_DEARER = 4n;
/**
 * The dearest order of a bridge takes half of this. However well it is paid, more would turn the SOL the relayer works with
 * into tokens.
 */
const MAX_COST = 30_000_000n;

/**
 * Pays the network for the transactions of one-time keys in swaps between chains (ADR-0072 C8). Such a key holds a token
 * and no SOL. It signs a transaction that names this relayer as the one who pays, and that pays the relayer back with a fee.
 */
export class Sponsor {
  private readonly jobs = new Map<string, Sponsored>();
  private readonly answers = new Map<string, Promise<SolanaJob>>();
  /** Keys with a transaction on its way: the next one is made for what the one before it leaves. */
  private readonly busy = new Set<SolanaAddress>();
  private readonly failures: Failures;
  /** Tokens it has an account of its own for. */
  private readonly ready = new Set<SolanaAddress>();

  constructor(private readonly options: SponsorOptions) {
    this.failures = new Failures(options.now);
  }

  job(id: string): SolanaJob | undefined {
    return this.jobs.get(id)?.job;
  }

  /** Signs the transaction and sends it. An error means that nothing was sent. */
  send(transaction: Uint8Array): Promise<SolanaJob> {
    const digest = digestOf(transaction);
    const known = this.answers.get(digest);
    if (known) return known;
    const answer = this.sendNew(transaction, digest);
    this.answers.set(digest, answer);
    answer.catch(() => this.answers.delete(digest));
    return answer;
  }

  /**
   * The same for one signed with a nonce this relayer keeps. Only its keeper may call this: to anybody else a transaction
   * that never runs out would be a way to have it paid for when it suits them.
   */
  sendKept(transaction: Uint8Array, nonce: Nonce): Promise<SolanaJob> {
    return this.sendNew(transaction, digestOf(transaction), nonce);
  }

  /** Whose it is and what it pays. Throws when it is none of a key's, or has the relayer sign for anything else. */
  check(transaction: Uint8Array, nonce: Nonce): { key: SolanaAddress; pays: bigint } {
    const { message, key } = this.read(transaction, nonce);
    const { paid, lent, givenBack } = booksOf(message, this.options.programs);
    const [inToken] = paid.values();
    return { key, pays: inToken?.amount ?? givenBack - lent };
  }

  private async sendNew(
    transaction: Uint8Array,
    digest: string,
    nonce?: Nonce,
  ): Promise<SolanaJob> {
    const { rpc, sender, prices, requireFunds, bridges, log } = this.options;
    const { message, key } = this.read(transaction, nonce);
    const books = booksOf(message, this.options.programs);
    if (this.busy.has(key)) {
      throw new RelayError('conflict', 'a transaction of the same key is on its way');
    }
    const retryAfter = this.failures.wait([key]);
    if (retryAfter > 0) {
      throw new RelayError('rate_limited', 'transactions of this key keep failing on chain', {
        ...{ reason: 'failed_before', retryAfter },
      });
    }
    this.busy.add(key);
    let over: Promise<void> = Promise.resolve();
    try {
      const fee = await this.checkFee(books);
      if (fee) await this.openAccount(fee.mint, fee.program);
      const made = books.accounts > 0n ? books.accounts * (await prices.tokenAccountRent()) : 0n;
      const signed = sender.cosign(transaction);
      const [{ lastValidBlockHeight }, error] = await Promise.all([
        // Of a later block than the transaction's own, so it is not given up while it can still land.
        rpc.blockhash(),
        sender.trialOf(signed),
        requireFunds(books.fees + books.lent + made),
      ]);
      if (error !== null) throw refusalOf(error);
      if (fee) this.trust(fee.mint, fee.cost);
      const { signature, landing } = sender.launchSigned(signed, lastValidBlockHeight);
      const job: SolanaJob = {
        ...{ id: randomBytes(16).toString('hex'), status: 'sending', signature },
        ...(message.instructions.some(({ program }) => bridges.has(program)) && { departs: true }),
        createdAt: this.options.now(),
      };
      this.keep({ job, digest });
      over = this.follow({ job, digest }, key, landing);
      await Promise.race([over, sleep(ANSWER_MS, undefined, { ref: false })]);
      return job;
    } catch (error) {
      if (error instanceof RelayError) throw error;
      log.warn('node trouble', { error: nameOf(error) });
      throw new RelayError('unavailable', 'no node of the network answers; try again');
    } finally {
      void over.finally(() => this.busy.delete(key));
    }
  }

  /** The transaction in words, once it is certain that the key wrote it and that this relayer is to pay. */
  private read(
    transaction: Uint8Array,
    nonce?: Nonce,
  ): { message: ReadMessage; key: SolanaAddress } {
    try {
      const bytes = messageOf(transaction);
      const message = readMessage(bytes);
      const [payer, key, ...others] = message.signers;
      const signature = keySignatureOf(transaction);
      if (payer !== this.options.sender.address || !key || others.length > 0) {
        throw new Error('it is not signed by a key and this relayer');
      }
      if (!ed25519.verify(signature, bytes, hexToBytes(key)))
        throw new Error('the key did not sign');
      return { message: nonce ? withoutNonce(message, nonce, payer) : message, key };
    } catch {
      throw new RelayError('bad_request', 'this is no transaction of a key that this relayer pays');
    }
  }

  /**
   * The fee has to cover the cost and the margin, in SOL or in one token. Answers with the token, or with nothing when the
   * SOL that comes back does it.
   */
  private async checkFee(
    books: Books,
  ): Promise<{ mint: SolanaAddress; program: SolanaAddress; cost: bigint } | undefined> {
    const { prices, sender } = this.options;
    if (books.fees > MAX_TIMES_DEARER * sender.cost + SIGNATURE_LAMPORTS) {
      throw new RelayError('unsupported_transaction', 'it pays too much for its place in a block', {
        reason: 'priority_fee',
      });
    }
    const loan = books.lent - books.givenBack;
    const rents = books.accounts * (await prices.tokenAccountRent());
    const cost = books.fees + rents + (loan > 0n ? loan : 0n);
    if (cost > MAX_COST) {
      throw new RelayError('unsupported_transaction', 'it takes more SOL than an order needs', {
        reason: 'cost',
      });
    }
    if (-loan >= (await prices.priceOf(zeroAddress, cost))!) return undefined;
    const [paid] = books.paid;
    if (!paid) throw tooLow((await prices.priceOf(zeroAddress, cost))!);
    const [mint, { amount, program }] = paid;
    const price = await prices.priceOf(mint, cost);
    if (price === undefined) throw noFeeIn();
    if (amount < price) throw tooLow(price);
    return { mint, program, cost };
  }

  /** The relayer's own account for a fee. It is the relayer's money, so no fee pays for it. */
  private async openAccount(mint: SolanaAddress, program: SolanaAddress): Promise<void> {
    if (this.ready.has(mint)) return;
    const { rpc, sender, prices } = this.options;
    const [isThere] = await ownedBy(rpc, program, [tokenAccountOf(sender.address, mint, program)]);
    if (!isThere) {
      this.trust(mint, await prices.tokenAccountRent());
      await sender.send([createTokenAccount(sender.address, sender.address, mint, program)]);
    }
    this.ready.add(mint);
  }

  private trust(mint: SolanaAddress, lamports: bigint): void {
    if (!this.options.risk(mint, lamports)) throw noFeeIn();
  }

  private async follow(
    { job, digest }: Sponsored,
    key: SolanaAddress,
    landing: Promise<{ slot: number }>,
  ): Promise<void> {
    const { log } = this.options;
    try {
      const { slot } = await landing;
      Object.assign(job, { status: 'landed', slot });
      log.info('sponsored', { job: job.id, slot });
    } catch (error) {
      const failed = error instanceof TransactionFailedError;
      if (failed) this.failures.add([key]);
      const refusal = failed ? refusalOf(error.reason) : undefined;
      Object.assign(job, {
        status: failed || error instanceof TransactionExpiredError ? 'failed' : 'unknown',
        error: refusal
          ? { code: refusal.code, message: refusal.message, reason: refusal.details.reason }
          : { code: 'unavailable', message: 'it did not land in time' },
      });
      log.warn('sponsoring failed', { job: job.id, error: nameOf(error) });
      if (job.status === 'failed') this.answers.delete(digest);
    }
  }

  private keep(sponsored: Sponsored): void {
    for (const [id, old] of this.jobs) {
      if (old.job.createdAt + JOB_TTL_MS > this.options.now() && this.jobs.size < MAX_JOBS) break;
      this.jobs.delete(id);
      this.answers.delete(old.digest);
    }
    this.jobs.set(sponsored.job.id, sponsored);
  }
}

const digestOf = (transaction: Uint8Array) =>
  createHash('sha256').update(transaction).digest('hex');

/** The message without its first instruction, once that is seen to move on this nonce and nothing else. */
function withoutNonce(
  { instructions: [first, ...instructions], ...message }: ReadMessage,
  { nonce, value }: Nonce,
  owner: SolanaAddress,
): ReadMessage {
  const wanted = advanceNonce(nonce, owner);
  const isIt =
    first?.program === wanted.program &&
    Buffer.from(first.data).equals(wanted.data) &&
    first.accounts.map((a) => a.address).join() === wanted.accounts.map((a) => a.address).join() &&
    Buffer.from(message.blockhash).equals(value);
  if (!isIt) throw new Error('it does not go by this nonce');
  return { ...message, instructions };
}

const tooLow = (requiredFee: bigint) =>
  new RelayError('fee_too_low', 'the fee does not cover what this costs', { requiredFee });
const noFeeIn = () =>
  new RelayError('unsupported_transaction', 'this relayer takes no fee in this token', {
    reason: 'fee_token',
  });

/** Names the instruction and what its program said, which whoever wrote the transaction can read. */
function refusalOf(error: unknown): RelayError {
  const [at, cause] = (error as { InstructionError?: [number, unknown] })?.InstructionError ?? [];
  const custom = (cause as { Custom?: number } | null)?.Custom;
  const said = custom ?? (typeof cause === 'string' ? cause : 'failed');
  const reason =
    at !== undefined ? `${at}:${said}` : error === 'BlockhashNotFound' ? 'blockhash' : 'failed';
  return new RelayError('simulation_failed', 'the network refuses this transaction', { reason });
}
