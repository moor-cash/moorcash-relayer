import { randomBytes } from 'node:crypto';

import {
  KIND,
  LARGE_TRANSACTION_BYTES,
  QUEUE_LENGTH,
  TOKEN_ACCOUNT_BYTES,
  TOKEN_PROGRAM,
  TREE_HEAD_BYTES,
  TransactionExpiredError,
  advance,
  closeEnvelope,
  createTokenAccount,
  decodePayload,
  isOnCurve,
  largeMessage,
  programError,
  readTree,
  sendAndConfirm,
  signedTransaction,
  swapAccounts,
  toBase58,
  tokenAccountOf,
  transact,
  transactAccounts,
  transactEnvelope,
  transactionBytes,
  writeEnvelope,
} from '@moor/shielded/solana';
import type {
  AccountMeta,
  DecodedPayload,
  Instruction,
  RouteAccount,
  SolanaAddress,
  SolanaRpc,
  TreeState,
  PoolAccounts,
} from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, zeroAddress } from 'viem';

import type { Logger } from '../log';
import { RelayError } from '../relayer';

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

export interface PreparedEnvelope {
  address: SolanaAddress;
  writer: SolanaAddress;
  nonce: bigint;
}

const SIGNATURE_LAMPORTS = 5_000n;
/** `advance` transactions a swap needs until its notes are under a root, one hash being about 190,000 units. */
const ADVANCES = 6n;
const HASHES_PER_ADVANCE = 6;
const ADVANCE_TRIES = 5;
const MAX_UNITS = 1_400_000;
const LOADED_BYTES = 8 << 20;
/** An envelope nobody used in this time is closed, and its rent comes back. */
const ENVELOPE_TTL_MS = 5 * 60_000;
/** How long a wallet may take to send the deposit written down for it before nobody waits for it any more. */
const DEPOSIT_EXPECTED_MS = 90_000;
const MAX_ENVELOPES = 50;
const JOB_TTL_MS = 60 * 60_000;
const MAX_JOBS = 10_000;
const LEAST_DEADLINE_SECONDS = 15;
const SPENT_BYTES = 0;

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
  private readonly envelopes = new Map<bigint, { at: number }>();
  private readonly now: () => number;
  private advancing: Promise<void> | undefined;
  private signed = 0;
  private rents: Promise<{ spent: bigint; tokenAccount: bigint }> | undefined;

  constructor(private readonly options: SolanaRelayerOptions) {
    this.address = bytesToHex(ed25519.getPublicKey(options.secret));
    this.now = options.now ?? Date.now;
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
    const { priorityFee, marginBps, price } = this.options;
    const worth = mint === zeroAddress ? { lamports: 1n, units: 1n } : await price(mint);
    if (!worth) return undefined;
    const { spent, tokenAccount } = await this.rent();
    const perTransaction = SIGNATURE_LAMPORTS + priorityFee;
    const transaction = 3n * spent + perTransaction * (1n + ADVANCES);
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

  job(id: string): SolanaJob | undefined {
    return this.jobs.get(id);
  }

  /**
   * Checks a transaction as far as it can without the network's help, tries it on the node, and sends it. The answer
   * comes once it is on its way; `job` tells the rest.
   */
  async relay(request: SolanaRelayRequest): Promise<SolanaJob> {
    const payload = this.read(request.payload);
    const { rpc } = this.options;
    if (payload.kind === KIND.deposit) {
      throw new RelayError(
        'unsupported_transaction',
        'a deposit is sent by the wallet that pays it',
      );
    }
    if (Number(payload.deadline) < this.now() / 1000 + LEAST_DEADLINE_SECONDS) {
      throw new RelayError('deadline_too_soon', 'the transaction would expire before it lands');
    }
    const { tokenProgram = TOKEN_PROGRAM, tokenProgramOut = TOKEN_PROGRAM } = request;
    const missing = await this.missingAccounts(payload, tokenProgram);
    await this.checkFee(payload, missing.recipient);

    const held = payload.nullifiers.map(String);
    if (held.some((n) => this.spending.has(n))) {
      throw new RelayError('conflict', 'a transaction that spends the same notes is on its way');
    }
    const accounts = this.accountsOf(request, payload, tokenProgram, tokenProgramOut);
    held.forEach((n) => this.spending.add(n));
    try {
      const instructions = [
        ...missing.instructions,
        await this.instruction(request.payload, accounts, payload, missing.instructions),
      ];
      const { blockhash, lastValidBlockHeight } = await rpc.blockhash();
      const transaction = this.sign(instructions, blockhash);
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
      if (refused) throw this.refusal(refused);
      this.keep(job);
      void landed
        .then(
          ({ signature, slot }) => {
            Object.assign(job, { status: 'landed', signature, slot });
            this.options.log.info('relayed', { job: job.id, slot, kind: payload.kind });
            return this.finish();
          },
          (error: unknown) => {
            const { code, message } = this.refusal(error);
            Object.assign(job, { status: 'failed', error: { code, message } });
            this.options.log.warn('relay failed', { job: job.id, code });
          },
        )
        .finally(() => held.forEach((n) => this.spending.delete(n)));
      return job;
    } catch (error) {
      held.forEach((n) => this.spending.delete(n));
      throw this.refusal(error);
    }
  }

  /** Writes a deposit's payload where the depositor's own small transaction can point at it. */
  async prepareDeposit(bytes: Uint8Array): Promise<PreparedEnvelope> {
    if (this.read(bytes).kind !== KIND.deposit) {
      throw new RelayError('unsupported_transaction', 'only a deposit is prepared');
    }
    return this.writeEnvelope(bytes);
  }

  private async writeEnvelope(bytes: Uint8Array): Promise<PreparedEnvelope> {
    await this.closeOld();
    if (this.envelopes.size >= MAX_ENVELOPES) {
      throw new RelayError('unavailable', 'too many transactions are being prepared; try again');
    }
    const { pool } = this.options;
    const nonce = randomBytes(8).readBigUInt64LE();
    this.envelopes.set(nonce, { at: this.now() });
    try {
      await this.send([
        writeEnvelope(pool, {
          writer: this.address,
          nonce,
          totalLength: bytes.length,
          offset: 0,
          bytes,
        }),
      ]);
    } catch (error) {
      this.envelopes.delete(nonce);
      throw this.refusal(error);
    }
    return { address: pool.envelope(this.address, nonce), writer: this.address, nonce };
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
    return [...this.envelopes.values()].some(({ at }) => at + DEPOSIT_EXPECTED_MS > this.now());
  }

  /** Envelopes that were never used are closed, and their rent comes back. */
  async closeOld(): Promise<void> {
    const { pool, rpc } = this.options;
    for (const [nonce, { at }] of this.envelopes) {
      if (at + ENVELOPE_TTL_MS > this.now()) continue;
      this.envelopes.delete(nonce);
      // A deposit that went through has closed its envelope already.
      const left = await rpc.account(pool.envelope(this.address, nonce)).catch(() => null);
      if (left) await this.send([closeEnvelope(pool, this.address, nonce)]).catch(() => undefined);
    }
  }

  private async advanceAll(): Promise<void> {
    const { pool, log } = this.options;
    let failures = 0;
    // Enough for a full queue; a tree that does not move on is no reason to pay for ever.
    for (let sent = 0; sent < QUEUE_LENGTH; sent++) {
      try {
        const tree = await this.tree();
        if (tree.rootLeaves === tree.queued) return;
        await this.send([advance(pool, HASHES_PER_ADVANCE)]);
      } catch (error) {
        log.warn('advance failed', {
          error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
        });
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

  /** The payload inside the transaction, or in an envelope written first when a long route leaves no room for it. */
  private async instruction(
    bytes: Uint8Array,
    accounts: readonly AccountMeta[],
    payload: DecodedPayload,
    before: readonly Instruction[],
  ): Promise<Instruction> {
    const { pool } = this.options;
    const isSwap = payload.swap !== undefined;
    const whole = transact(pool, accounts, bytes, isSwap);
    if (this.fits([...before, whole])) return whole;
    const envelope = await this.writeEnvelope(bytes);
    return transactEnvelope(pool, accounts, { ...envelope, payload: bytes }, isSwap);
  }

  private message(instructions: readonly Instruction[], blockhash: Uint8Array): Uint8Array {
    return largeMessage({
      payer: this.address,
      instructions,
      blockhash,
      limits: {
        // Two transactions alike within one block count as one, and `advance` is sent several times in a row.
        units: MAX_UNITS - (this.signed % 1_000),
        priorityFee: this.options.priorityFee,
        loadedBytes: LOADED_BYTES,
      },
    });
  }

  private fits(instructions: readonly Instruction[]): boolean {
    return (
      transactionBytes(this.message(instructions, new Uint8Array(32))) <= LARGE_TRANSACTION_BYTES
    );
  }

  private sign(instructions: readonly Instruction[], blockhash: Uint8Array): Uint8Array {
    this.signed += 1;
    const message = this.message(instructions, blockhash);
    return signedTransaction(message, [ed25519.sign(message, this.options.secret)]);
  }

  /** Sends one of its own, again when the network was too busy to take it in time. */
  private async send(instructions: readonly Instruction[]): Promise<string> {
    const { rpc } = this.options;
    for (let attempt = 1; ; attempt++) {
      const { blockhash, lastValidBlockHeight } = await rpc.blockhash();
      const transaction = this.sign(instructions, blockhash);
      try {
        return (await sendAndConfirm(rpc, transaction, lastValidBlockHeight)).signature;
      } catch (error) {
        if (!(error instanceof TransactionExpiredError) || attempt === 3) throw error;
      }
    }
  }

  private refusal(error: unknown): RelayError {
    if (error instanceof RelayError) return error;
    const code = programError(error);
    if (code !== undefined) {
      return new RelayError('simulation_failed', 'the pool refuses this transaction', {
        reason: String(code),
      });
    }
    this.options.log.warn('node trouble', {
      error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
    });
    return new RelayError('unavailable', 'the network did not take the transaction; try again');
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
