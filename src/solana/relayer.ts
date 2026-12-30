import { randomBytes } from 'node:crypto';

import {
  KIND,
  QUEUE_LENGTH,
  RECENT_ROOTS,
  TOKEN_ACCOUNT_BYTES,
  TOKEN_PROGRAM,
  TREE_HEAD_BYTES,
  advance,
  createTokenAccount,
  decodePayload,
  isOnCurve,
  readTree,
  sendAndConfirm,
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
  RouteAccount,
  SolanaAddress,
  SolanaRpc,
  TreeState,
  PoolAccounts,
} from '@moor/shielded/solana';
import { numberToBytes, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { RelayError } from '../relayer';
import { ENVELOPE_HEADER, Envelopes, ownedBy } from './envelopes';
import type { EnvelopeRequest, PreparedEnvelope } from './envelopes';
import type { ProofCheck } from './proof';
import { lacksMoney, nameOf, refusalOf, transactionError } from './refusal';
import { Sender } from './sender';

/** What one token is worth in lamports, for fees taken in that token: `lamports` for `units` of it. */
export interface TokenPrice {
  lamports: bigint;
  units: bigint;
}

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

/** What a transaction costs the user, in the units of the token it is paid in. */
export interface SolanaFees {
  /** One price for a payment and a swap, so the fee does not say which it was. */
  transaction: bigint;
  /** On top, when the recipient has no account for the token yet. */
  tokenAccount: bigint;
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
  status: 'sending' | 'landed' | 'failed';
  signature?: string;
  slot?: number;
  error?: { code: string; message: string };
  createdAt: number;
}

export interface DepositRequest {
  /** Who will sign it. Without this the relayer cannot tell whether they have the money. */
  depositor?: SolanaAddress;
  tokenProgram?: SolanaAddress;
}

/** `advance` transactions a swap needs until its notes are under a root, one hash being about 190,000 units. */
const ADVANCES = 6n;
const HASHES_PER_ADVANCE = 6;
const ADVANCE_TRIES = 5;
/** Deposits nobody has finished yet hold one part in so many of its SOL at most. */
const DEPOSITS_SHARE = 5n;
const JOB_TTL_MS = 60 * 60_000;
const MAX_JOBS = 10_000;
const LEAST_DEADLINE_SECONDS = 15;
const SPENT_BYTES = 0;
const ROOT_BYTES = 32;
/** What the pool answers to these, for a swap that has to be right before it is written down. */
const UNKNOWN_ROOT = '55';
const INVALID_PROOF = '66';
const ALREADY_SPENT = '67';

/**
 * Sends proved transactions to a Moor Pool on Solana from its own account: the only signer the network sees. It cannot
 * change a transaction, since the proof covers all of it, and it is paid by the pool in the same transaction.
 *
 * It also does the hashing the pool leaves for later, so the money that moved can move on within seconds, and writes
 * deposits into envelopes, for wallets that cannot sign a transaction with a proof in it.
 */
export class SolanaRelayer {
  readonly address: SolanaAddress;
  private readonly jobs = new Map<string, SolanaJob>();
  private readonly spending = new Set<string>();
  private readonly sender: Sender;
  private readonly envelopes: Envelopes;
  private readonly now: () => number;
  private advancing: Promise<void> | undefined;
  private rents: Promise<{ spent: bigint; tokenAccount: bigint }> | undefined;

  constructor(private readonly options: SolanaRelayerOptions) {
    const { rpc, pool, log } = options;
    this.now = options.now ?? Date.now;
    this.sender = new Sender(rpc, options.secret, options.priorityFee);
    this.address = this.sender.address;
    this.envelopes = new Envelopes({ rpc, pool, log, sender: this.sender, now: this.now });
  }

  /** The rents never change while the relayer runs; a failed read is not kept. */
  private rent() {
    const { rpc } = this.options;
    this.rents ??= Promise.all([rpc.rent(SPENT_BYTES), rpc.rent(TOKEN_ACCOUNT_BYTES)]).then(
      ([spent, tokenAccount]) => ({ spent, tokenAccount }),
    );
    this.rents.catch(() => (this.rents = undefined));
    return this.rents;
  }

  /** What it asks now in `mint`, or undefined when it takes no fee in it. */
  async fees(mint: SolanaAddress): Promise<SolanaFees | undefined> {
    const { marginBps, price } = this.options;
    const worth = mint === zeroAddress ? { lamports: 1n, units: 1n } : await price(mint);
    if (!worth) return undefined;
    const { tokenAccount } = await this.rent();
    const transaction = await this.cost();
    const inToken = (lamports: bigint) => {
      const asked = lamports * (10_000n + marginBps) * worth.units;
      const per = 10_000n * worth.lamports;
      return (asked + per - 1n) / per;
    };
    return {
      transaction: inToken(transaction),
      tokenAccount: inToken(tokenAccount),
    };
  }

  /** What one payment costs it: three records of spent notes, sending it, and the tree's work after it. */
  private async cost(): Promise<bigint> {
    const { spent } = await this.rent();
    return 3n * spent + this.sender.cost * (1n + ADVANCES);
  }

  job(id: string): SolanaJob | undefined {
    return this.jobs.get(id);
  }

  /**
   * Checks a transaction as far as it can without the network's help, tries it on the node, and sends it. The answer
   * comes once it is on its way; `job` tells the rest.
   */
  async relay(request: SolanaRelayRequest, client = ''): Promise<SolanaJob> {
    const payload = this.read(request.payload);
    const { rpc, pool } = this.options;
    if (payload.kind === KIND.deposit) {
      throw new RelayError(
        'unsupported_transaction',
        'a deposit is sent by the wallet that pays it',
      );
    }
    this.checkDeadline(payload);
    const { tokenProgram = TOKEN_PROGRAM, tokenProgramOut = TOKEN_PROGRAM } = request;
    const missing = await this.missingAccounts(payload, tokenProgram);
    await this.checkFee(payload, missing.recipient);

    const held = payload.nullifiers.map(String);
    if (held.some((n) => this.spending.has(n))) {
      throw new RelayError('conflict', 'a transaction that spends the same notes is on its way');
    }
    const accounts = this.accountsOf(request, payload, tokenProgram, tokenProgramOut);
    held.forEach((n) => this.spending.add(n));
    let envelope: PreparedEnvelope | undefined;
    const position = missing.instructions.length;
    try {
      const isSwap = payload.swap !== undefined;
      let own = transact(pool, accounts, request.payload, isSwap);
      if (!this.sender.fits([...missing.instructions, own])) {
        envelope = await this.writeSwap(request, payload, client);
        own = transactEnvelope(pool, accounts, { ...envelope, payload: request.payload }, isSwap);
      }
      const instructions = [...missing.instructions, own];
      const [{ blockhash, lastValidBlockHeight }] = await Promise.all([
        rpc.blockhash(),
        this.requireFunds(await this.cost()),
      ]);
      const transaction = this.sender.sign(instructions, blockhash);
      const job: SolanaJob = {
        id: randomBytes(16).toString('hex'),
        status: 'sending',
        createdAt: this.now(),
      };
      // The node tries a transaction before it takes it, so a refusal comes back here and costs nothing.
      const landed = sendAndConfirm(rpc, transaction, lastValidBlockHeight);
      const refused = await Promise.race([
        landed.then(
          () => undefined,
          (error: unknown) => error,
        ),
        new Promise<undefined>((done) => setTimeout(done, 1_500)),
      ]);
      if (refused) throw this.refusal(refused, position);
      this.keep(job);
      void landed
        .then(
          ({ signature, slot }) => {
            Object.assign(job, { status: 'landed', signature, slot });
            this.options.log.info('relayed', { job: job.id, slot });
            if (envelope) this.envelopes.used(envelope);
            return this.finish();
          },
          (error: unknown) => {
            if (envelope) this.envelopes.giveUp(envelope);
            const { code, message } = this.refusal(error, position);
            Object.assign(job, { status: 'failed', error: { code, message } });
            this.options.log.warn('relay failed', { job: job.id, code });
          },
        )
        .finally(() => held.forEach((n) => this.spending.delete(n)));
      return job;
    } catch (error) {
      held.forEach((n) => this.spending.delete(n));
      if (envelope) this.envelopes.giveUp(envelope);
      throw this.refusal(error, position);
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
    const { pool } = this.options;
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
    const { spent, tokenAccount } = await this.rent();
    const perByte = (tokenAccount - spent) / BigInt(TOKEN_ACCOUNT_BYTES);
    const rent = spent + perByte * BigInt(ENVELOPE_HEADER + bytes.length);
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
    // Enough for a full queue; a tree that does not move on is no reason to pay for ever.
    for (let sent = 0; sent < QUEUE_LENGTH; sent++) {
      try {
        const tree = await this.tree();
        if (tree.rootLeaves === tree.queued) return;
        await this.sender.send([advance(pool, HASHES_PER_ADVANCE)]);
      } catch (error) {
        log.warn('advance failed', { error: nameOf(error) });
        // Someone is waiting for this money, so not only when the next round comes.
        if (++failures === ADVANCE_TRIES) return;
        // Longer each time: a node that is asked again at once keeps refusing.
        const pause = (this.options.retryMs ?? 1_000) * 2 ** (failures - 1);
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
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

  /** The fee has to cover the cost, wherever the transaction takes it from. */
  private async checkFee(payload: DecodedPayload, makesAccount: boolean): Promise<void> {
    const [inSol, inToken] = await Promise.all([
      this.fees(zeroAddress),
      payload.feeFromAmount > 0n ? this.fees(payload.mint) : undefined,
    ]);
    const asked = (fees: SolanaFees) => fees.transaction + (makesAccount ? fees.tokenAccount : 0n);
    // Refunds go to the recipient out of what the relayer is not paid, so they do not count.
    if (payload.relayerFee >= asked(inSol!)) return;
    if (inToken && payload.feeFromAmount >= asked(inToken)) return;
    throw new RelayError('fee_too_low', 'the fee does not cover what this costs', {
      requiredFee: payload.feeFromAmount > 0n && inToken ? asked(inToken) : asked(inSol!),
    });
  }

  /** Token accounts that have to be made first: the recipient's, and the relayer's own for its fee. */
  private async missingAccounts(payload: DecodedPayload, tokenProgram: SolanaAddress) {
    const { mint, recipient } = payload;
    if (mint === zeroAddress) return { recipient: false, instructions: [] };
    const owners = [
      ...(payload.kind === KIND.withdraw && recipient !== zeroAddress ? [recipient] : []),
      ...(payload.feeFromAmount > 0n ? [this.address] : []),
    ];
    if (owners[0] === recipient && !isOnCurve(recipient)) {
      throw new RelayError('unsupported_transaction', 'the recipient is no wallet');
    }
    const found = await this.options.rpc.accounts(
      owners.map((owner) => tokenAccountOf(owner, mint, tokenProgram)),
    );
    const missing = owners.filter((_, i) => !found[i]);
    return {
      recipient: missing.includes(recipient),
      instructions: missing.map((owner) =>
        createTokenAccount(this.address, owner, mint, tokenProgram),
      ),
    };
  }

  private accountsOf(
    { accounts }: SolanaRelayRequest,
    payload: DecodedPayload,
    tokenProgram: SolanaAddress,
    tokenProgramOut: SolanaAddress,
  ): AccountMeta[] {
    const { pool } = this.options;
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

  private keep(job: SolanaJob): void {
    for (const [id, { createdAt }] of this.jobs) {
      if (createdAt + JOB_TTL_MS > this.now() && this.jobs.size < MAX_JOBS) break;
      this.jobs.delete(id);
    }
    this.jobs.set(job.id, job);
  }

  /** Its own balance, in base58 for a log or a health page. */
  async status(): Promise<{ address: string; lamports: bigint; waiting: bigint }> {
    const [lamports, tree] = await Promise.all([
      this.options.rpc.balance(this.address),
      this.tree(),
    ]);
    return { address: toBase58(this.address), lamports, waiting: tree.queued - tree.rootLeaves };
  }
}
