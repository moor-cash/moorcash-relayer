import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  KIND,
  PoolAccounts,
  QUEUE_LENGTH,
  RECENT_ROOTS,
  SolanaNodeError,
  TOKEN_PROGRAM,
  TREE_HEAD_BYTES,
  TransactionFailedError,
  advance,
  createTokenAccount,
  decodePayload,
  isOnCurve,
  readTree,
  swapAccounts,
  toBase58,
  tokenAccountOf,
  transact,
  transactAccounts,
  transactEnvelope,
} from '@moor/shielded/solana';
import type {
  AccountMeta,
  DecodedPayload,
  Instruction,
  RouteAccount,
  SolanaAddress,
  SolanaRpc,
  TreeState,
} from '@moor/shielded/solana';
import { numberToBytes, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { RelayError } from '../relayer';
import type { ErrorCode } from '../relayer';
import { ENVELOPE_HEADER, Envelopes, ownedBy } from './envelopes';
import type { EnvelopeRequest, PreparedEnvelope } from './envelopes';
import { Failures } from './failures';
import { Fees, totalOf } from './fees';
import type { SolanaFees, TokenPrice } from './fees';
import { outcomeOf } from './outcome';
import type { ProofCheck } from './proof';
import { lacksMoney, nameOf, refusalOf, transactionError } from './refusal';
import { Sender } from './sender';
import type { Blockhash } from './sender';

export interface SolanaRelayerOptions {
  rpc: SolanaRpc;
  pool: PoolAccounts;
  /** The 32 secret bytes of the relayer's own account, which pays for everything it sends. */
  secret: Uint8Array;
  /** Undefined for a token this relayer takes no fee in. */
  price: (mint: SolanaAddress) => Promise<TokenPrice | undefined>;
  /** What it asks above its cost, in basis points. */
  marginBps: bigint;
  /** What it pays for a place in the block, per transaction. */
  priorityFee: bigint;
  /** Below this many lamports it takes nothing on: what is left is for the tree's work. */
  minBalance: bigint;
  /** For a swap that has to be written down before the network can try it. */
  checkProof: ProofCheck;
  log: Logger;
  now?: () => number;
  /** The pause before asking a node again that refused while notes wait for their root. */
  retryMs?: number;
}

export interface SolanaRelayRequest {
  payload: Uint8Array;
  /** The accounts of a swap's route, which its payload only counts. */
  accounts: readonly Pick<RouteAccount, 'address' | 'writable'>[];
  tokenProgram?: SolanaAddress;
  tokenProgramOut?: SolanaAddress;
}

export interface SolanaJob {
  id: string;
  /**
   * `unknown`: no node could tell yet whether it is on chain. The relayer keeps asking, so it becomes `landed` or
   * `failed` later.
   */
  status: 'sending' | 'landed' | 'failed' | 'unknown';
  /** Of the relayer's own transaction, or of whoever else sent the same payment. */
  signature?: string;
  slot?: number;
  error?: { code: string; message: string; reason?: string };
  createdAt: number;
}

/** Without the numbers while no node answers. */
export interface SolanaHealth {
  /** Whether it could pay for another payment now. */
  ready: boolean;
  address: string;
  lamports?: bigint;
  /** Notes that are not under a root yet. */
  waiting?: bigint;
}

/** One request, with what the relayer tells about it. */
interface Payment {
  job: SolanaJob;
  /** The hash of the request. */
  digest: string;
  payload: DecodedPayload;
}

/** A payment as it is about to be sent. */
interface Prepared {
  instructions: Instruction[];
  /** Where the pool's own instruction stands among them. */
  position: number;
  envelope: PreparedEnvelope | undefined;
}

export interface DepositRequest {
  /** Who will sign it. Without this the relayer cannot tell whether they have the money. */
  depositor?: SolanaAddress;
  tokenProgram?: SolanaAddress;
}

const HASHES_PER_ADVANCE = 6;
const ADVANCE_TRIES = 5;
/** A new root alone takes six of them, during which nothing else about the tree changes. */
const ADVANCES_IN_VAIN = 8;
const REST_MS = 30_000;
const LONGEST_REST_MS = 10 * 60_000;
const HEALTH_FOR_MS = 15_000;
/** How often it looks at its own balance when nobody asks. */
const BALANCE_EVERY_MS = 60_000;
/** Deposits nobody has finished yet hold one part in so many of its SOL at most. */
const DEPOSITS_SHARE = 5n;
const JOB_TTL_MS = 60 * 60_000;
/** The answer waits this long for the payment to land, so most callers never have to ask again. */
const ANSWER_MS = 1_500;
/** Payments without a known end that one round asks about. */
const SETTLED_AT_ONCE = 20;
const MAX_JOBS = 10_000;
const LEAST_DEADLINE_SECONDS = 15;
const ROOT_BYTES = 32;
/** What the pool answers to these, for a swap that has to be right before it is written down. */
const UNKNOWN_ROOT = '55';
const INVALID_PROOF = '66';
const ALREADY_SPENT = '67';
/** Refusals that say nothing about the payment, which may be on chain all the same. */
const NOT_ABOUT_IT: ReadonlySet<ErrorCode> = new Set([
  'unavailable',
  'insufficient_relayer_balance',
]);
/** Refusals of a request that never was a payment to look for. */
const NO_PAYMENT: ReadonlySet<ErrorCode> = new Set(['bad_request', 'unsupported_transaction']);

/**
 * Sends proved transactions to a Moor Pool on Solana from its own account: the only signer the network sees. It cannot
 * change a transaction, since the proof covers all of it, and it is paid by the pool in the same transaction.
 *
 * It also does the hashing the pool leaves for later, so the money that moved can move on within seconds, and writes
 * deposits into envelopes, for wallets that cannot sign a transaction with a proof in it.
 */
export class SolanaRelayer {
  readonly address: SolanaAddress;
  private readonly jobs = new Map<string, Payment>();
  /** The answer to each request by its hash, so one that is posted again gets the same job. */
  private readonly answers = new Map<string, Promise<SolanaJob>>();
  /** Payments whose end no node could tell, with what to say if they turn out to have failed. */
  private readonly unsettled = new Map<Payment, RelayError>();
  private readonly spending = new Set<string>();
  /** Tokens of payments that landed, so they are real ones. */
  private readonly tokens = new Set<SolanaAddress>([zeroAddress]);
  private readonly failures: Failures;
  private readonly sender: Sender;
  private readonly envelopes: Envelopes;
  private readonly now: () => number;
  private advancing: Promise<void> | undefined;
  private settling: Promise<void> | undefined;
  private readonly prices: Fees;
  /** Where the tree stood when hashing for it stopped helping. */
  private stuck: { tree: string; rest: number; until: number } | undefined;
  private lastHealth: { at: number; health: SolanaHealth } | undefined;
  private askingHealth: Promise<SolanaHealth> | undefined;
  private wasReady = true;

  constructor(private readonly options: SolanaRelayerOptions) {
    const { rpc, pool, log } = options;
    this.now = options.now ?? Date.now;
    this.failures = new Failures(this.now);
    this.sender = new Sender(rpc, options.secret, options.priorityFee);
    this.address = this.sender.address;
    this.prices = new Fees({ ...options, sending: this.sender.cost, now: this.now });
    this.envelopes = new Envelopes({ rpc, pool, log, sender: this.sender, now: this.now });
  }

  /** What it asks now in `mint`, or undefined when it takes no fee in it. */
  fees(mint: SolanaAddress): Promise<SolanaFees | undefined> {
    return this.prices.in(mint);
  }

  job(id: string): SolanaJob | undefined {
    return this.jobs.get(id)?.job;
  }

  /**
   * Tries a payment on the node and sends it. An error means that nothing was sent and the payment is not on chain. Once
   * it may be, the answer is a job, and `job` tells the rest. The same request has one job, however often it comes.
   */
  relay(request: SolanaRelayRequest, client = ''): Promise<SolanaJob> {
    const digest = digestOf(request);
    const known = this.answers.get(digest);
    if (known) return known;
    const answer = this.pay(request, digest, client);
    this.answers.set(digest, answer);
    answer.catch(() => this.answers.delete(digest));
    return answer;
  }

  private async pay(
    request: SolanaRelayRequest,
    digest: string,
    client: string,
  ): Promise<SolanaJob> {
    const payload = this.read(request.payload);
    if (payload.kind === KIND.deposit) {
      throw new RelayError(
        'unsupported_transaction',
        'a deposit is sent by the wallet that pays it',
      );
    }
    const notes = payload.nullifiers.map(String);
    if (notes.some((n) => this.spending.has(n))) {
      throw new RelayError('conflict', 'a transaction that spends the same notes is on its way');
    }
    notes.forEach((n) => this.spending.add(n));
    const job: SolanaJob = {
      id: randomBytes(16).toString('hex'),
      status: 'sending',
      createdAt: this.now(),
    };
    const payment = { job, digest, payload };
    let envelope: PreparedEnvelope | undefined;
    let over: Promise<void> = Promise.resolve();
    try {
      this.checkFailures(notes);
      const prepared = await this.prepare(request, payload, client);
      envelope = prepared.envelope;
      const blockhash = await this.tryOut(prepared);
      const { signature, landing } = this.sender.launch(prepared.instructions, blockhash);
      job.signature = signature;
      this.keep(payment);
      over = this.follow(payment, landing, prepared);
      await Promise.race([over, sleep(ANSWER_MS, undefined, { ref: false })]);
    } catch (error) {
      const refusal = this.refusal(error, 0);
      if (envelope) {
        // Whoever saw what was written down can still run it, so this is no plain refusal.
        this.keep(payment);
        this.envelopes.giveUp(envelope);
        this.failures.add(notes);
        await this.settle(payment, refusal);
        return job;
      }
      if (NO_PAYMENT.has(refusal.code)) throw refusal;
      // Somebody else may have sent it, or this relayer before it was restarted.
      const final = await this.settle(payment, refusal);
      if (final) throw final;
      if (job.status === 'unknown' && NOT_ABOUT_IT.has(refusal.code)) {
        this.unsettled.delete(payment);
        throw refusal;
      }
      this.keep(payment);
    } finally {
      void over.finally(() => notes.forEach((n) => this.spending.delete(n)));
    }
    return job;
  }

  private checkFailures(notes: readonly string[]): void {
    const retryAfter = this.failures.wait(notes);
    if (retryAfter === 0) return;
    throw new RelayError(
      'rate_limited',
      'this payment has failed on chain several times; try it again later',
      { reason: 'failed_before', retryAfter },
    );
  }

  /** Checks a payment as far as it can without trying it, and puts it in the words of the program. */
  private async prepare(
    request: SolanaRelayRequest,
    payload: DecodedPayload,
    client: string,
  ): Promise<Prepared> {
    const pool = this.poolFor(payload);
    this.checkDeadline(payload);
    const { tokenProgram = TOKEN_PROGRAM, tokenProgramOut = TOKEN_PROGRAM } = request;
    const { before, paidByUser } = await this.tokenAccounts(payload, tokenProgram);
    await this.checkFee(payload, paidByUser);
    const accounts = this.accountsOf(pool, request, payload, tokenProgram, tokenProgramOut);
    const position = before.length;
    const isSwap = payload.swap !== undefined;
    const whole = transact(pool, accounts, request.payload, isSwap);
    if (this.sender.fits([...before, whole])) {
      return { instructions: [...before, whole], position, envelope: undefined };
    }
    // A long route leaves no room for the payload, so that is written down first.
    const envelope = await this.writeSwap(request, payload, client);
    const pointing = { ...envelope, payload: request.payload };
    const short = transactEnvelope(pool, accounts, pointing, isSwap);
    return { instructions: [...before, short], position, envelope };
  }

  /** The last moment to refuse: a payment that would fail, or that the relayer cannot pay for, is not sent. */
  private async tryOut({ instructions, position }: Prepared): Promise<Blockhash> {
    const [blockhash, error] = await Promise.all([
      this.options.rpc.blockhash(),
      this.sender.trial(instructions),
      this.requireFunds(await this.prices.cost()),
    ]);
    if (error !== null) throw refusalOf(error, position);
    return blockhash;
  }

  /** Waits for a payment that was sent to land, or for the network to be through with it. */
  private async follow(
    payment: Payment,
    landing: Promise<{ slot: number }>,
    { position, envelope }: Prepared,
  ): Promise<void> {
    try {
      const { slot } = await landing;
      if (envelope) this.envelopes.used(envelope);
      const { mint, swap } = payment.payload;
      this.tokens.add(mint).add(swap?.mintOut ?? mint);
      this.landed(payment.job, { slot });
    } catch (error) {
      if (envelope) this.envelopes.giveUp(envelope);
      if (error instanceof TransactionFailedError) {
        this.failures.add(payment.payload.nullifiers.map(String));
      }
      await this.settle(payment, this.refusal(error, position));
    }
    void this.finish();
  }

  /**
   * Ends a job whose own transaction did not do it, once the chain has been asked about the payment itself: somebody else
   * may have sent it. Answers with what it failed for, or with nothing while it may yet be on chain.
   */
  private async settle(payment: Payment, refusal: RelayError): Promise<RelayError | undefined> {
    const { rpc, pool, log } = this.options;
    const { job, digest, payload } = payment;
    try {
      const outcome = await outcomeOf(rpc, pool, payload);
      if (outcome.status === 'landed') {
        this.landed(job, outcome);
        return undefined;
      }
      if (outcome.status === 'unspent' && refusal.details.reason === ALREADY_SPENT) {
        throw new SolanaNodeError(
          'one node says that the notes are spent, another that they are not',
        );
      }
      const final =
        outcome.status === 'spent'
          ? new RelayError('simulation_failed', 'its notes went into another transaction', {
              reason: ALREADY_SPENT,
            })
          : refusal;
      Object.assign(job, { status: 'failed', error: shownError(final) });
      // Failed for good, so the next request like it is a new one.
      this.answers.delete(digest);
      if (this.jobs.has(job.id)) log.warn('relay failed', { job: job.id, code: final.code });
      return final;
    } catch (error) {
      log.warn('node trouble', { error: nameOf(error) });
      Object.assign(job, {
        status: 'unknown',
        error: { code: 'unavailable', message: 'the network does not say yet whether it landed' },
      });
      this.unsettled.set(payment, refusal);
      return undefined;
    }
  }

  private landed(job: SolanaJob, where: { slot: number; signature?: string }): void {
    const { signature = job.signature, slot } = where;
    Object.assign(job, { status: 'landed', signature, slot });
    delete job.error;
    this.options.log.info('relayed', { job: job.id, slot });
  }

  /** Asks again about payments whose end no node could tell. Like `finish`, it never fails. */
  settleUnknown(): Promise<void> {
    return (this.settling ??= this.settleSome().finally(() => (this.settling = undefined)));
  }

  private async settleSome(): Promise<void> {
    for (const [payment, refusal] of [...this.unsettled].slice(0, SETTLED_AT_ONCE)) {
      // One that stays unknown goes to the end, so all get their turn.
      this.unsettled.delete(payment);
      if (this.jobs.has(payment.job.id)) await this.settle(payment, refusal);
    }
  }

  /**
   * Writes a deposit's payload where the depositor's own small transaction can point at it. The relayer pays for that
   * and nobody pays the relayer, so the deposit is tried as a whole first.
   */
  async prepareDeposit(
    bytes: Uint8Array,
    request: DepositRequest = {},
    client = '',
  ): Promise<PreparedEnvelope> {
    const payload = this.read(bytes);
    if (payload.kind !== KIND.deposit) {
      throw new RelayError('unsupported_transaction', 'only a deposit is prepared');
    }
    this.checkDeadline(payload);
    return this.writeDown({ kind: 'deposit', bytes, client }, () =>
      this.tryDeposit(bytes, payload, request),
    );
  }

  /** Asks the pool what it would say to a deposit nobody has signed yet. */
  private async tryDeposit(
    bytes: Uint8Array,
    payload: DecodedPayload,
    { depositor, tokenProgram }: DepositRequest,
  ): Promise<void> {
    const pool = this.poolFor(payload);
    const payer = depositor ?? this.address;
    // The relayer stands in for a depositor nobody has named, and may never have had this token.
    const before =
      depositor || payload.mint === zeroAddress
        ? []
        : [createTokenAccount(payer, payer, payload.mint, tokenProgram)];
    const accounts = transactAccounts(pool, payer, payload, tokenProgram);
    const error = await this.sender.trial([...before, transact(pool, accounts, bytes)], payer);
    if (error === null) return;
    if (!lacksMoney(error, before.length)) throw refusalOf(error, before.length);
    // The pool looks at the money last, so everything else about this deposit is right.
    if (!depositor) return;
    throw new RelayError('simulation_failed', 'the depositor does not have this much', {
      reason: 'balance',
    });
  }

  /** The payload of a swap that no transaction has room for, once everything is checked that can be without it. */
  private writeSwap(
    { payload: bytes, accounts }: SolanaRelayRequest,
    payload: DecodedPayload,
    client: string,
  ): Promise<PreparedEnvelope> {
    const { checkProof } = this.options;
    return this.writeDown({ kind: 'swap', bytes, client }, async () => {
      const [knowsRoot, spent, holds] = await Promise.all([
        this.knowsRoot(payload.root),
        this.spentOf(payload),
        checkProof(payload, accounts),
      ]);
      const reason = !knowsRoot
        ? UNKNOWN_ROOT
        : spent.includes(true)
          ? ALREADY_SPENT
          : !holds
            ? INVALID_PROOF
            : undefined;
      if (reason === undefined) return;
      throw new RelayError('simulation_failed', 'the pool refuses this transaction', { reason });
    });
  }

  /** Writes an envelope unless `check` throws, and only from what the relayer can spare. */
  private async writeDown(
    request: EnvelopeRequest,
    check: () => Promise<void>,
  ): Promise<PreparedEnvelope> {
    try {
      return await this.envelopes.open(request, async () => {
        const [blockhash] = await Promise.all([
          this.options.rpc.blockhash(),
          this.requireRent(request),
          check(),
        ]);
        return blockhash;
      });
    } catch (error) {
      throw this.refusal(error, 0);
    }
  }

  private async knowsRoot(root: bigint): Promise<boolean> {
    const { rpc, pool } = this.options;
    const ring = { offset: TREE_HEAD_BYTES, length: RECENT_ROOTS * ROOT_BYTES };
    const account = await rpc.account(pool.ref.tree, ring);
    if (!account || root === 0n) return false;
    const roots = Buffer.from(account.data);
    const wanted = numberToBytes(root, { size: ROOT_BYTES });
    for (let at = roots.indexOf(wanted); at >= 0; at = roots.indexOf(wanted, at + 1)) {
      if (at % ROOT_BYTES === 0) return true;
    }
    return false;
  }

  private spentOf({ nullifiers }: DecodedPayload): Promise<boolean[]> {
    const { rpc, pool } = this.options;
    return ownedBy(
      rpc,
      pool.ref.program,
      nullifiers.map((n) => pool.spent(n)),
    );
  }

  /** Throws when it could not pay `lamports` and still do the tree's work for what it has already taken on. */
  private async requireFunds(lamports: bigint): Promise<bigint> {
    const balance = await this.options.rpc.balance(this.address);
    if (balance - lamports < this.options.minBalance) {
      throw new RelayError('insufficient_relayer_balance', 'the relayer is short of SOL');
    }
    return balance;
  }

  private async requireRent({ kind, bytes }: EnvelopeRequest): Promise<void> {
    const rent = await this.prices.rentOf(ENVELOPE_HEADER + bytes.length);
    // Those being written have yet to leave the balance, this one included.
    const leaving = rent * BigInt(this.envelopes.unwritten) + this.sender.cost;
    const balance = await this.requireFunds(leaving);
    if (kind !== 'deposit') return;
    const { open, written } = this.envelopes.deposits;
    // What the written ones hold is still the relayer's, and comes back.
    if (rent * BigInt(open) * DEPOSITS_SHARE > balance + rent * BigInt(written)) {
      throw new RelayError('unavailable', 'too many transactions are being prepared; try again');
    }
  }

  /**
   * Hashes until every waiting note is under a root. Safe to call at any time; calls made meanwhile share one run. It
   * never fails: what a node keeps it from doing is left to the next call.
   */
  finish(): Promise<void> {
    return (this.advancing ??= this.advanceAll().finally(() => (this.advancing = undefined)));
  }

  /** Whether a wallet is about to send a deposit, whose notes someone then waits for. */
  expectsDeposit(): boolean {
    return this.envelopes.expectsDeposit();
  }

  /** Envelopes that were never used are closed, and their rent comes back. */
  closeOld(): Promise<void> {
    return this.envelopes.closeOld();
  }

  private async advanceAll(): Promise<void> {
    const { pool, log } = this.options;
    let failures = 0;
    let inVain = 0;
    let last = '';
    // Enough for a full queue.
    for (let sent = 0; sent < QUEUE_LENGTH; sent++) {
      try {
        const tree = await this.tree();
        if (tree.rootLeaves === tree.queued) return;
        const stand = standOf(tree);
        if (stand === this.stuck?.tree && this.now() < this.stuck.until) return;
        inVain = stand === last ? inVain + 1 : 0;
        last = stand;
        if (inVain === ADVANCES_IN_VAIN) return this.rest(stand);
        await this.sender.send([advance(pool, HASHES_PER_ADVANCE)]);
      } catch (error) {
        log.warn('advance failed', { error: nameOf(error) });
        // Someone is waiting for this money, so not only when the next round comes.
        if (++failures === ADVANCE_TRIES) return;
        // Longer each time: a node that is asked again at once keeps refusing.
        await sleep((this.options.retryMs ?? 1_000) * 2 ** (failures - 1));
      }
    }
  }

  /** A node that is behind, or lies, would have it pay for ever for a tree that seems to stand still. */
  private rest(tree: string): void {
    const before = this.stuck?.tree === tree ? this.stuck.rest : REST_MS / 2;
    const rest = Math.min(before * 2, LONGEST_REST_MS);
    this.stuck = { tree, rest, until: this.now() + rest };
    this.options.log.warn('the tree does not move', { restMs: rest });
  }

  private async tree(): Promise<TreeState> {
    const { rpc, pool } = this.options;
    const account = await rpc.account(pool.ref.tree, { offset: 0, length: TREE_HEAD_BYTES });
    if (!account) throw new RelayError('unavailable', 'the pool is not on this chain');
    return readTree(account.data);
  }

  private read(bytes: Uint8Array): DecodedPayload {
    try {
      return decodePayload(bytes);
    } catch {
      throw new RelayError('bad_request', 'the payload is not one of a Moor Pool');
    }
  }

  private checkDeadline({ deadline }: DecodedPayload): void {
    if (Number(deadline) < this.now() / 1000 + LEAST_DEADLINE_SECONDS) {
      throw new RelayError('deadline_too_soon', 'the transaction would expire before it lands');
    }
  }

  /**
   * The library keeps the addresses of every token it is asked about. Anybody can make up tokens, so one that no payment
   * has landed in gets accounts that are thrown away.
   */
  private poolFor({ mint, swap }: DecodedPayload): PoolAccounts {
    const { pool } = this.options;
    const known = this.tokens.has(mint) && (!swap || this.tokens.has(swap.mintOut));
    return known ? pool : new PoolAccounts(pool.ref);
  }

  /** The fee has to cover the cost, wherever the transaction takes it from. */
  private async checkFee(payload: DecodedPayload, withAccount: boolean): Promise<void> {
    const [inSol, inToken] = await Promise.all([
      this.fees(zeroAddress),
      payload.feeFromAmount > 0n ? this.fees(payload.mint) : undefined,
    ]);
    if (payload.feeFromAmount > 0n && !inToken) {
      // Taking even one unit of it would need an account of its own, which no fee pays for.
      throw new RelayError('unsupported_transaction', 'this relayer takes no fee in this token', {
        reason: 'fee_token',
      });
    }
    // Refunds go to the recipient out of what the relayer is not paid, so they do not count.
    if (payload.relayerFee >= this.prices.least(zeroAddress, withAccount)) return;
    if (inToken && payload.feeFromAmount >= this.prices.least(payload.mint, withAccount)) return;
    throw new RelayError('fee_too_low', 'the fee does not cover what this costs', {
      requiredFee: totalOf((inToken ?? inSol)!, withAccount),
    });
  }

  /**
   * Token accounts that have to be there first: the recipient's, and the relayer's own for its fee.
   *
   * The recipient's is asked for in front of every withdrawal, also when it is there. The pool pays an address and does
   * not see whose account that is, and people have been tricked into giving theirs away: this instruction then fails, and
   * the withdrawal with it. The user pays for a new account only when it was missing. Whoever closes theirs in between
   * has the relayer pay for it, and has paid more than that in fees by then.
   */
  private async tokenAccounts(payload: DecodedPayload, tokenProgram: SolanaAddress) {
    const { mint, recipient } = payload;
    const paysOut = payload.kind === KIND.withdraw && recipient !== zeroAddress;
    const takesFee = payload.feeFromAmount > 0n;
    if (mint === zeroAddress || !(paysOut || takesFee)) return { before: [], paidByUser: false };
    if (paysOut && !isOnCurve(recipient)) {
      throw new RelayError('unsupported_transaction', 'the recipient is no wallet');
    }
    const [theirs, own] = await ownedBy(this.options.rpc, tokenProgram, [
      tokenAccountOf(recipient, mint, tokenProgram),
      tokenAccountOf(this.address, mint, tokenProgram),
    ]);
    const owners = [...(paysOut ? [recipient] : []), ...(takesFee && !own ? [this.address] : [])];
    return {
      before: owners.map((owner) => createTokenAccount(this.address, owner, mint, tokenProgram)),
      paidByUser: paysOut && !theirs,
    };
  }

  private accountsOf(
    pool: PoolAccounts,
    { accounts }: SolanaRelayRequest,
    payload: DecodedPayload,
    tokenProgram: SolanaAddress,
    tokenProgramOut: SolanaAddress,
  ): AccountMeta[] {
    const { swap } = payload;
    if (!swap) return transactAccounts(pool, this.address, payload, tokenProgram);
    const { program, flags } = swap.route;
    if (flags.length !== accounts.length) {
      throw new RelayError('bad_request', "the route's accounts are not those of the payload");
    }
    // Its signature is on the whole transaction, so a route must have no way to spend with it.
    if (accounts.some((a) => a.address === this.address)) {
      throw new RelayError('unsupported_transaction', 'the route touches the relayer');
    }
    const route = {
      mintOut: swap.mintOut,
      program,
      accounts: accounts.map((a, i) => ({ ...a, ...flags[i]! })),
    };
    return swapAccounts(pool, this.address, payload, route, {
      in: tokenProgram,
      out: tokenProgramOut,
    });
  }

  /** What the API says about anything that was thrown. `position` is where the pool's own instruction stands. */
  private refusal(error: unknown, position: number): RelayError {
    if (error instanceof RelayError) return error;
    const reason = transactionError(error);
    if (reason === undefined) this.options.log.warn('node trouble', { error: nameOf(error) });
    return refusalOf(reason, position);
  }

  private keep(payment: Payment): void {
    for (const [id, old] of this.jobs) {
      if (old.job.createdAt + JOB_TTL_MS > this.now() && this.jobs.size < MAX_JOBS) break;
      this.jobs.delete(id);
      this.answers.delete(old.digest);
    }
    this.jobs.set(payment.job.id, payment);
  }

  /** For the operator. The numbers are up to `maxAgeMs` old. */
  health(maxAgeMs = HEALTH_FOR_MS): Promise<SolanaHealth> {
    if (this.lastHealth && this.now() - this.lastHealth.at < maxAgeMs) {
      return Promise.resolve(this.lastHealth.health);
    }
    return (this.askingHealth ??= this.askHealth().finally(() => (this.askingHealth = undefined)));
  }

  private async askHealth(): Promise<SolanaHealth> {
    const { rpc, minBalance, log } = this.options;
    const address = toBase58(this.address);
    let health: SolanaHealth;
    try {
      const [lamports, tree, cost] = await Promise.all([
        rpc.balance(this.address),
        this.tree(),
        this.prices.cost(),
      ]);
      const ready = lamports - cost >= minBalance;
      if (ready !== this.wasReady) {
        if (ready) log.info('it has enough SOL again');
        else log.warn('it is short of SOL and takes nothing on');
        this.wasReady = ready;
      }
      health = { ready, address, lamports, waiting: tree.queued - tree.rootLeaves };
    } catch (error) {
      log.warn('node trouble', { error: nameOf(error) });
      health = { ready: false, address };
    }
    this.lastHealth = { at: this.now(), health };
    return health;
  }

  /**
   * What has to be done whether anybody asks for it or not. Call it often: each part shares one run with whoever else
   * wants it, none waits for another, and none ever fails.
   */
  tick(): void {
    void this.finish();
    void this.closeOld();
    void this.settleUnknown();
    void this.prices.refresh();
    void this.health(BALANCE_EVERY_MS);
  }
}

/** Everything about the tree that hashing changes. Notes that join the queue meanwhile do not count. */
const standOf = ({ inserted, rootLeaves, rootCount }: TreeState): string =>
  [inserted, rootLeaves, rootCount].join();

const shownError = ({ code, message, details: { reason } }: RelayError) => ({
  code,
  message,
  ...(reason !== undefined && { reason }),
});

/** The same for the same request only: a proof also covers where a swap goes. */
const digestOf = (request: SolanaRelayRequest): string =>
  createHash('sha256')
    .update(request.payload)
    .update(JSON.stringify(shortened(request)))
    .digest('hex');

const shortened = ({ accounts, tokenProgram, tokenProgramOut }: SolanaRelayRequest) => [
  accounts.map(({ address, writable }) => [address, writable]),
  tokenProgram,
  tokenProgramOut,
];
