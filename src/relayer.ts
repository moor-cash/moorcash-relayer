import { randomBytes } from 'node:crypto';

import { moorPoolAbi, moorRelayAbi } from '@moor/contracts';
import { encodeFunctionData, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';

import { SimulationError } from './chain';
import type { Call, ChainBackend, GasFees } from './chain';
import type { ChainConfig } from './config';
import { GAS_HEADROOM, RELAY_GAS, clampFee } from './fee';
import type { Logger } from './log';
import type { RelayRequest } from './validate';

/** Key of the native coin in the fee document, as the app and @moor/shielded read it. */
export const NATIVE_FEE_KEY = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/**
 * A fee once quoted is honoured this long after it rises: the wallet reads the quote, then spends up to a minute or two
 * on the proof that commits to it. The gas check still refuses any transaction it no longer covers.
 */
const QUOTE_GRACE_MS = 15 * 60_000;
/** Jobs are forgotten this long after they were created. */
const JOB_TTL_MS = 60 * 60_000;
const MAX_JOBS = 10_000;
/**
 * A request still queued behind other sends after this long is dropped: the wallet stops waiting for an answer after
 * about 8 s and moves on to another relayer, so sending it late would only race that relayer and pay for a revert.
 */
const MAX_QUEUE_WAIT_MS = 5_000;
/**
 * A transaction that reverted once mined is refused for this long when it comes back spending the same notes: the
 * revert paid this relayer nothing, and the notes are still unspent, so the same one could otherwise be replayed
 * against it at no cost. Provisional, as ADR-0030 leaves the relayer's swap handling open.
 */
const REVERT_COOLDOWN_MS = 24 * 60 * 60_000;
/**
 * The most gas this relayer puts on one transaction, about three times what the dearest relay seen uses. The caller
 * chooses the route, and a route can burn whatever it is given and then revert, so a high stated fee must not buy an
 * unbounded gas limit.
 */
const MAX_RELAY_GAS = 6_000_000n;
/**
 * How many times the stake burn expected now a relay may burn. The price it follows can move before the transaction is
 * mined, and anyone can add coin to what a relay pays, which raises the fee and the burn together.
 */
const BURN_ROOM = 2n;

export type ErrorCode =
  | 'bad_request'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'unsupported_chain'
  | 'unsupported_pool'
  | 'relayer_must_be_zero'
  | 'unsupported_transaction'
  | 'fee_too_low'
  | 'deadline_too_soon'
  | 'ciphertext_mismatch'
  | 'simulation_failed'
  | 'conflict'
  | 'rate_limited'
  | 'gas_price_too_high'
  | 'insufficient_relayer_balance'
  | 'unavailable'
  | 'paused'
  | 'not_found'
  | 'unknown_key'
  | 'unknown_relayer'
  | 'relayer_unreachable'
  | 'method_not_allowed'
  | 'internal';

export const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  unsupported_chain: 400,
  unsupported_pool: 400,
  relayer_must_be_zero: 400,
  unsupported_transaction: 400,
  fee_too_low: 400,
  deadline_too_soon: 400,
  ciphertext_mismatch: 400,
  simulation_failed: 422,
  conflict: 409,
  rate_limited: 429,
  gas_price_too_high: 503,
  insufficient_relayer_balance: 503,
  unavailable: 503,
  paused: 503,
  not_found: 404,
  unknown_key: 422,
  unknown_relayer: 404,
  relayer_unreachable: 502,
  method_not_allowed: 405,
  internal: 500,
};

export class RelayError extends Error {
  override name = 'RelayError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: { reason?: string; requiredFee?: bigint } = {},
  ) {
    super(message);
  }
}

export type JobStatus = 'pending' | 'submitted' | 'confirmed' | 'failed';

export interface Job {
  id: string;
  chainId: number;
  status: JobStatus;
  txHash?: Hex;
  blockNumber?: bigint;
  /** For `failed`: `reverted` (mined and reverted) or `dropped` (not mined in time). */
  code?: 'reverted' | 'dropped';
  reason?: string;
  createdAt: number;
  /** When a held transaction is due to be sent. */
  heldUntil?: number;
  calldataHash: Hex;
  nullifiers: readonly bigint[];
  /** What outside the pool can make it revert once mined. */
  exposure: Exposure;
  /** Settles once the transaction is sent (or refused); a repeated POST waits on it while the job is pending. */
  submission?: Promise<Hex>;
}

/**
 * Outcomes of the transactions this process sent, for the agent (ADR-0048 D2). Counted from start; a restart begins
 * again at zero, like the jobs themselves.
 */
export interface RelayStats {
  submitted: number;
  confirmed: number;
  /** Sent, then reverted once mined or not mined in time: the cases that cost gas and earned no fee. */
  failed: number;
  /** Failed transactions since the last confirmed one. */
  consecutiveFailures: number;
  lastConfirmed: { chainId: number; txHash: Hex } | null;
  /** Wei of native coin: fees of the confirmed transactions, and gas paid for every mined one, reverted or not. */
  earned: bigint;
  gasPaid: bigint;
}

export interface ChainRuntime {
  config: ChainConfig;
  backend: ChainBackend;
}

export interface RelayerOptions {
  chains: ReadonlyMap<number, ChainRuntime>;
  minDeadlineSeconds: number;
  confirmations: number;
  log: Logger;
  now?: () => number;
}

/**
 * Takes checked relay requests and submits them from the hot wallet, one at a time per chain so nonces and the
 * balance check never race. Jobs live in memory only: a restart forgets them, and the chain stays the record.
 */
export class Relayer {
  private readonly jobs = new Map<string, Job>();
  private readonly queues = new Map<number, Promise<unknown>>();
  /** Notes of transactions that reverted on chain, by chain and nullifier, with the time the refusal ends. */
  private readonly revertedNotes = new Map<string, { exposure: Exposure; until: number }>();
  private readonly counters: RelayStats = {
    submitted: 0,
    confirmed: 0,
    failed: 0,
    consecutiveFailures: 0,
    lastConfirmed: null,
    earned: 0n,
    gasPaid: 0n,
  };
  /** Fees quoted on each chain, the current one first; the others with the time they stop being honoured. */
  private readonly quotes = new Map<number, { fee: bigint; until: number }[]>();

  constructor(private readonly options: RelayerOptions) {
    for (const [chainId, { config }] of options.chains) {
      this.quotes.set(chainId, [{ fee: config.fee, until: Infinity }]);
    }
  }

  /** Quotes `fee` from now on, kept within the operator's range whatever is asked for. */
  setFee(chainId: number, fee: bigint): void {
    const chain = this.options.chains.get(chainId);
    if (!chain) return;
    const next = clampFee(fee, chain.config.minFee, chain.config.maxFee);
    const [current, ...older] = this.quotes.get(chainId)!;
    if (current!.fee === next) return;
    const now = this.now();
    this.quotes.set(chainId, [
      { fee: next, until: Infinity },
      { fee: current!.fee, until: now + QUOTE_GRACE_MS },
      ...older.filter((q) => q.until > now),
    ]);
  }

  /** The fee quoted now. */
  fee(chainId: number): bigint {
    return this.quotes.get(chainId)![0]!.fee;
  }

  /** The lowest fee still honoured. */
  private lowestFee(chainId: number): bigint {
    const now = this.now();
    return this.quotes
      .get(chainId)!
      .filter((q) => q.until > now)
      .reduce((lowest, { fee }) => min(lowest, fee), this.fee(chainId));
  }

  feeDocument() {
    const fees: Record<string, Record<string, string>> = {};
    for (const chainId of this.options.chains.keys()) {
      fees[String(chainId)] = { [NATIVE_FEE_KEY]: this.fee(chainId).toString() };
    }
    return { version: 1, fees };
  }

  stats(): RelayStats {
    return { ...this.counters };
  }

  job(id: string): Job | undefined {
    this.sweep();
    return this.jobs.get(id);
  }

  /**
   * `holdMs` keeps the transaction here that long before it is sent, so whoever carried the request cannot match its
   * arrival with a transaction seconds later (ADR-0050 D8). It is checked in full both when it arrives and when it is
   * due. The job is returned at once, without a hash.
   */
  async relay(request: RelayRequest, holdMs = 0): Promise<Job> {
    const chain = this.options.chains.get(request.chainId);
    if (!chain)
      throw new RelayError('unsupported_chain', `chain ${request.chainId} is not served here`);
    const { config } = chain;
    if (!config.pools.includes(request.pool)) {
      throw new RelayError('unsupported_pool', 'this pool is not served here');
    }
    const { extData, ciphertexts } = request;
    if (BigInt(extData.relayer) !== 0n) {
      throw new RelayError('relayer_must_be_zero', 'extData.relayer must be the zero address');
    }
    if (extData.extAmount > 0n) {
      throw new RelayError(
        'unsupported_transaction',
        "deposits are sent from the depositor's own wallet, not through a relayer",
      );
    }
    if (request.terms && !config.router) {
      throw new RelayError(
        'unsupported_transaction',
        'a fee paid out of the amount needs the relay router, which this relayer does not use',
        { reason: 'router_required' },
      );
    }
    ciphertexts.forEach((ciphertext, i) => {
      if (keccak256(ciphertext) !== extData.ciphertextHashes[i]) {
        throw new RelayError('ciphertext_mismatch', `ciphertexts[${i}] does not match its hash`);
      }
    });
    if (
      request.swap &&
      keccak256(request.swap.surplusCiphertext) !== request.swap.data.surplusCiphertextHash
    ) {
      throw new RelayError('ciphertext_mismatch', 'surplusCiphertext does not match its hash');
    }

    // The transaction itself, without the limits this relayer adds: they follow prices and would tell a retry apart.
    const calldataHash = keccak256(
      config.router ? routerCalldata(request, 0n, 0n) : calldata(request),
    );
    // Before anything that changes with prices or the node: a refusal tells the sender that it was never sent.
    const known = this.jobOf(calldataHash);
    if (known) {
      await known.submission;
      return known;
    }
    const lowestFee = this.lowestFee(request.chainId);
    if (!feeInRoute(request, config) && statedFee(request) < lowestFee) {
      throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
        requiredFee: this.fee(request.chainId),
      });
    }
    const minFee = max(lowestFee, statedFee(request));
    // Read before the jobs are looked through: from there to the queue nothing may wait, or a retry would slip in.
    const call = await this.callFor(chain, request, minFee);
    this.sweep();
    const exposure = exposureOf(request);
    if (
      request.transaction.nullifiers.some((n) => {
        const reverted = this.revertedNotes.get(revertKey(request.chainId, n));
        return reverted !== undefined && repeats(reverted.exposure, exposure);
      })
    ) {
      throw new RelayError(
        'unsupported_transaction',
        'a transaction spending these notes reverted here recently; send it from your own wallet or try later',
        { reason: 'swap_reverted' },
      );
    }
    // Looked up again, since the same transaction may have come in twice while the call was made.
    const twin = this.jobOf(calldataHash);
    if (twin) {
      await twin.submission;
      return twin;
    }
    for (const job of this.jobs.values()) {
      if (job.status === 'failed') continue;
      if (job.nullifiers.some((n) => request.transaction.nullifiers.includes(n))) {
        throw new RelayError(
          'conflict',
          'another transaction spending the same notes is in flight',
        );
      }
    }
    if (this.jobs.size >= MAX_JOBS)
      throw new RelayError('unavailable', 'too many transactions in flight');

    const job: Job = {
      id: randomBytes(16).toString('hex'),
      chainId: request.chainId,
      status: 'pending',
      createdAt: this.now(),
      calldataHash,
      nullifiers: request.transaction.nullifiers,
      exposure,
    };
    this.jobs.set(job.id, job);
    try {
      if (holdMs > 0) {
        await this.check(chain, call, request, lowestFee, holdMs);
        job.heldUntil = this.now() + holdMs;
        setTimeout(() => void this.sendHeld(chain, call, request, job, lowestFee), holdMs);
      } else {
        await this.send(chain, call, request, job, lowestFee);
      }
    } catch (error) {
      this.jobs.delete(job.id);
      throw error;
    }
    return job;
  }

  /** The job of this very transaction: a client that lost the answer sends it again, and gets the same one back. */
  private jobOf(calldataHash: Hex): Job | undefined {
    for (const job of this.jobs.values()) {
      if (job.status !== 'failed' && job.calldataHash === calldataHash) return job;
    }
    return undefined;
  }

  /** The call this relayer sends for `request`: through the relay router where the chain has one. */
  private async callFor(
    { config, backend }: ChainRuntime,
    request: RelayRequest,
    minFee: bigint,
  ): Promise<Call> {
    const { pool } = request;
    if (!config.router) return { to: pool, data: calldata(request), pool };
    try {
      const maxBurn = (await backend.burnOf(config.router, minFee)) * BURN_ROOM;
      return { to: config.router, data: routerCalldata(request, minFee, maxBurn), pool };
    } catch (error) {
      throw this.asRelayError(error, config, request);
    }
  }

  private async send(
    chain: ChainRuntime,
    call: Call,
    request: RelayRequest,
    job: Job,
    lowestFee: bigint,
  ): Promise<void> {
    const queuedAt = this.now();
    const sent = this.exclusive(job.chainId, () =>
      this.submit(chain, call, request, lowestFee, queuedAt),
    );
    job.submission = sent.then(({ hash }) => hash);
    // Often nobody waits for it; a refusal reaches the caller through `sent`.
    job.submission.catch(() => undefined);
    const { hash, fee } = await sent;
    job.txHash = hash;
    job.status = 'submitted';
    this.counters.submitted += 1;
    this.options.log.info('submitted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
    void this.watch(chain.backend, job, fee);
  }

  private async sendHeld(
    chain: ChainRuntime,
    call: Call,
    request: RelayRequest,
    job: Job,
    lowestFee: bigint,
  ): Promise<void> {
    try {
      await this.send(chain, call, request, job, lowestFee);
    } catch (error) {
      job.status = 'failed';
      job.code = 'dropped';
      job.reason = error instanceof RelayError ? error.code : 'internal';
      this.options.log.info('held transaction not sent', {
        id: job.id,
        chainId: job.chainId,
        code: job.reason,
      });
    }
  }

  private async submit(
    chain: ChainRuntime,
    call: Call,
    request: RelayRequest,
    lowestFee: bigint,
    queuedAt: number,
  ): Promise<{ hash: Hex; fee: bigint }> {
    if (this.now() - queuedAt > MAX_QUEUE_WAIT_MS) {
      throw new RelayError('unavailable', 'too busy to send this transaction in time');
    }
    const { checked, gas, gasFees, fee } = await this.check(chain, call, request, lowestFee);
    try {
      return { hash: await chain.backend.send(checked, gas, gasFees), fee };
    } catch (error) {
      throw this.asRelayError(error, chain.config, request);
    }
  }

  /**
   * Everything that must hold for this relayer to send `call` now; `holdMs` is how much later it means to. `checked` is
   * the call to send: `call`, or the same one insisting on a higher fee.
   */
  private async check(
    chain: ChainRuntime,
    call: Call,
    request: RelayRequest,
    lowestFee: bigint,
    holdMs = 0,
  ): Promise<{ checked: Call; gas: bigint; gasFees: GasFees; fee: bigint }> {
    const { config, backend } = chain;
    const { extData } = request;
    try {
      const now = await backend.blockTimestamp();
      const ahead = this.options.minDeadlineSeconds + Math.ceil(holdMs / 1000);
      if (extData.deadline < now + BigInt(ahead)) {
        throw new RelayError('deadline_too_soon', `the deadline must be at least ${ahead} s ahead`);
      }
      const payee = await this.nativePayee(backend, request);
      if (payee && ((await backend.code(payee)) ?? '0x') !== '0x') {
        // The coins are forwarded with a plain call, so a contract recipient (or an EIP-7702 delegated account)
        // can pass the simulation and revert once mined, leaving the gas with this relayer.
        throw new RelayError(
          'unsupported_transaction',
          'native-coin payouts to a contract or delegated account are sent by the user, not relayed',
          { reason: 'contract_recipient' },
        );
      }
      const fees = await backend.fees();
      if (fees.gasPrice > config.maxGasPrice) {
        throw new RelayError('gas_price_too_high', "gas is above this relayer's limit right now");
      }
      const maxFeePerGas = min(fees.maxFeePerGas, config.maxGasPrice);
      const gasFees = {
        maxFeePerGas,
        maxPriorityFeePerGas: min(fees.maxPriorityFeePerGas, maxFeePerGas),
      };
      // Looked at first: a node also refuses to run what the wallet could not pay for, and that would read as a fault of
      // the transaction.
      const balance = await backend.balance();
      if (balance < RELAY_GAS * maxFeePerGas + config.minBalance) throw this.walletTooLow(config);
      const simulationGas =
        maxFeePerGas > 0n ? min(MAX_RELAY_GAS, balance / maxFeePerGas) : MAX_RELAY_GAS;
      const fee = await this.simulatedFee(
        backend,
        call,
        request,
        gasFees,
        config,
        lowestFee,
        simulationGas,
      );
      if (fee < lowestFee) {
        throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
          requiredFee: this.fee(config.chainId),
        });
      }
      const gas = ((await backend.estimateGas(call, gasFees)) * GAS_HEADROOM) / 100n;
      if (gas > MAX_RELAY_GAS) {
        throw new RelayError('simulation_failed', 'this transaction needs too much gas to relay', {
          reason: 'too_much_gas',
        });
      }
      // The worst case: every unit of the gas limit at the highest price the transaction may pay, against the fee the
      // call itself enforces.
      const cost = gas * maxFeePerGas;
      let checked = call;
      if (cost > max(lowestFee, statedFee(request))) {
        // A swap names no fee, so its call insists on the lowest quote still honoured, which after a rise is the old one.
        // Where the route pays enough, the call insists on the gas instead: the route decides the fee again once mined.
        const required = withMargin(cost, config.swapMarginBps);
        if (!feeInRoute(request, config) || fee < required) {
          throw new RelayError('fee_too_low', 'the relayer fee does not cover the gas right now', {
            requiredFee: feeInRoute(request, config) ? required : cost,
          });
        }
        checked = await this.callFor(chain, request, cost);
      }
      if (balance < cost + config.minBalance) throw this.walletTooLow(config);
      return { checked, gas, gasFees, fee };
    } catch (error) {
      throw this.asRelayError(error, config, request);
    }
  }

  private walletTooLow({ chainId }: ChainConfig): RelayError {
    this.options.log.warn('hot wallet balance too low', { chainId });
    return new RelayError(
      'insufficient_relayer_balance',
      'this relayer cannot pay for gas right now',
    );
  }

  private asRelayError(error: unknown, config: ChainConfig, request: RelayRequest): RelayError {
    if (error instanceof RelayError) return error;
    if (error instanceof SimulationError && error.reason === 'FeeBelowMinimum') {
      return new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
        requiredFee: max(this.fee(config.chainId), statedFee(request)),
      });
    }
    if (error instanceof SimulationError) {
      return new RelayError(
        'simulation_failed',
        error.message,
        error.reason ? { reason: error.reason } : {},
      );
    }
    this.options.log.error('chain call failed', {
      chainId: config.chainId,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return new RelayError('unavailable', 'the chain cannot be reached right now');
  }

  /** Runs the call without sending it, and returns the fee it would pay this relayer. */
  private async simulatedFee(
    backend: ChainBackend,
    call: Call,
    request: RelayRequest,
    gasFees: GasFees,
    { swapMarginBps: marginBps }: ChainConfig,
    lowestFee: bigint,
    simulationGas: bigint,
  ): Promise<bigint> {
    const stated = statedFee(request);
    const minimum = max(lowestFee, stated);
    if (!trades(request)) {
      await backend.simulate(call, gasFees, simulationGas);
      return stated;
    }
    const { amountOut, relayerFee } = await backend.simulateTrade(call, gasFees, simulationGas);
    if (request.swap) {
      if (amountOut === undefined) throw new SimulationError('SwapExecuted missing');
      checkMargin(amountOut, request.swap.data.minOut, marginBps, "the swap's output", 'minOut');
      // A route that pays a fixed fee pays exactly the minimum. One that sells for it can fall short by inclusion.
      if (relayerFee !== undefined && relayerFee > minimum) {
        checkMargin(
          relayerFee,
          minimum,
          marginBps,
          'the sale for the fee',
          'the fee it must raise',
        );
      }
      return relayerFee ?? stated;
    }
    if (relayerFee === undefined) throw new SimulationError('Relayed missing');
    checkMargin(relayerFee, stated, marginBps, 'the sale for the fee', 'the fee it must raise');
    return relayerFee;
  }

  private async watch(backend: ChainBackend, job: Job, fee: bigint): Promise<void> {
    try {
      const receipt = await backend.waitForReceipt(job.txHash!, this.options.confirmations);
      job.blockNumber = receipt.blockNumber;
      this.counters.gasPaid += receipt.gasUsed * receipt.effectiveGasPrice;
      if (receipt.status === 'success') {
        job.status = 'confirmed';
        this.counters.confirmed += 1;
        this.counters.earned += fee;
        this.counters.consecutiveFailures = 0;
        this.counters.lastConfirmed = { chainId: job.chainId, txHash: job.txHash! };
        this.options.log.info('confirmed', {
          id: job.id,
          chainId: job.chainId,
          txHash: job.txHash,
          gasUsed: receipt.gasUsed,
          gasCost: receipt.gasUsed * receipt.effectiveGasPrice,
        });
      } else {
        job.status = 'failed';
        job.code = 'reverted';
        this.countFailure();
        const until = this.now() + REVERT_COOLDOWN_MS;
        if (job.exposure !== 'none') {
          for (const n of job.nullifiers) {
            const key = revertKey(job.chainId, n);
            const earlier = this.revertedNotes.get(key)?.exposure;
            const kept = earlier === 'payout' ? earlier : job.exposure;
            this.revertedNotes.set(key, { exposure: kept, until });
          }
        }
        this.options.log.warn('reverted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
      }
    } catch (error) {
      job.status = 'failed';
      job.code = 'dropped';
      job.reason = 'not mined in time';
      this.countFailure();
      this.options.log.warn('no receipt', {
        id: job.id,
        chainId: job.chainId,
        txHash: job.txHash,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * The account outside the pool that is sent native coin: the recipient of a withdrawal or of a refund. A swap pays
   * nobody outside the pool (its output comes back as notes). A withdrawal with terms goes through its one-time
   * address, which takes coin from anyone and passes all it holds to the recipient its terms name, so coin already
   * waiting there counts too, whatever the token withdrawn.
   */
  private async nativePayee(
    backend: ChainBackend,
    { extData, swap, terms }: RelayRequest,
  ): Promise<Address | undefined> {
    if (swap) return undefined;
    const pays = (extData.extAmount < 0n && BigInt(extData.token) === 0n) || extData.refund > 0n;
    if (!terms) return pays ? extData.recipient : undefined;
    if (BigInt(terms.recipient) === 0n) return undefined;
    return pays || (await backend.balanceOf(extData.recipient)) > 0n ? terms.recipient : undefined;
  }

  private countFailure(): void {
    this.counters.failed += 1;
    this.counters.consecutiveFailures += 1;
  }

  /** Runs `task` once everything else this wallet is sending on the chain has gone out, so nonces never clash. */
  exclusive<T>(chainId: number, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(chainId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.queues.set(
      chainId,
      next.catch(() => undefined),
    );
    return next;
  }

  private sweep(): void {
    const cutoff = this.now() - JOB_TTL_MS;
    for (const [id, job] of this.jobs) {
      if (job.createdAt < cutoff && job.status !== 'pending') this.jobs.delete(id);
    }
    const now = this.now();
    for (const [key, { until }] of this.revertedNotes) {
      if (until <= now) this.revertedNotes.delete(key);
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Pool.transact, or Pool.swap when the request carries swap data. */
export function calldata(request: RelayRequest): Hex {
  const { txnArg, extArg, ciphertextArgs } = callArgs(request);
  const { swap } = request;
  if (swap) {
    return encodeFunctionData({
      abi: moorPoolAbi,
      functionName: 'swap',
      args: [txnArg, extArg, swap.data, ciphertextArgs, swap.surplusCiphertext],
    });
  }
  return encodeFunctionData({
    abi: moorPoolAbi,
    functionName: 'transact',
    args: [txnArg, extArg, ciphertextArgs],
  });
}

/**
 * The same transaction through the relay router, which burns part of this relayer's stake (ADR-0043 F3) and passes on
 * the fee. It reverts when less than `minFee` arrives or more than `maxBurn` of the stake would burn.
 */
export function routerCalldata(request: RelayRequest, minFee: bigint, maxBurn: bigint): Hex {
  const { txnArg, extArg, ciphertextArgs } = callArgs(request);
  const { swap, terms } = request;
  if (swap) {
    return encodeFunctionData({
      abi: moorRelayAbi,
      functionName: 'swap',
      args: [txnArg, extArg, swap.data, ciphertextArgs, swap.surplusCiphertext, minFee, maxBurn],
    });
  }
  if (terms) {
    return encodeFunctionData({
      abi: moorRelayAbi,
      functionName: 'withdraw',
      args: [txnArg, extArg, ciphertextArgs, terms, minFee, maxBurn],
    });
  }
  return encodeFunctionData({
    abi: moorRelayAbi,
    functionName: 'transact',
    args: [txnArg, extArg, ciphertextArgs, minFee, maxBurn],
  });
}

function callArgs(request: RelayRequest) {
  const { transaction: txn, extData: ext, ciphertexts } = request;
  type Five<T> = [T, T, T, T, T];
  const txnArg = {
    proof: txn.proof,
    root: txn.root,
    nullifiers: [...txn.nullifiers] as [bigint, bigint, bigint],
    commitments: [...txn.commitments] as Five<bigint>,
    assocRoot: txn.assocRoot,
  };
  const extArg = { ...ext, ciphertextHashes: [...ext.ciphertextHashes] as Five<Hex> };
  const ciphertextArgs = [...ciphertexts] as Five<Hex>;
  return { txnArg, extArg, ciphertextArgs };
}

/** The fee the request itself names: from the fee lane, out of the amount withdrawn, or both. */
function statedFee(request: RelayRequest): bigint {
  return request.extData.relayerFee + (request.terms?.fee ?? 0n);
}

/** A swap's route may pay the router a fee of its own, which only the simulation shows. */
function feeInRoute(request: RelayRequest, config: ChainConfig): boolean {
  return request.swap !== undefined && config.router !== null;
}

/**
 * The code outside the pool a transaction runs, which can make it revert once mined after the simulation passed: a
 * market it trades in, or the token and recipient of a payout. A private send runs none.
 */
type Exposure = 'none' | 'payout' | 'trade';

function exposureOf(request: RelayRequest): Exposure {
  if (trades(request)) return 'trade';
  const { extAmount, refund } = request.extData;
  return extAmount < 0n || refund > 0n ? 'payout' : 'none';
}

/**
 * Whether a request could revert the way an earlier one of the same notes did. A price move says nothing about a plain
 * withdrawal, so a reverted trade stops only trades. A payout that reverted had a token or a recipient that turned on
 * this relayer, which a trade runs into as well.
 */
function repeats(reverted: Exposure, next: Exposure): boolean {
  return next === 'trade' || (next === 'payout' && reverted === 'payout');
}

/** Whether the call goes through a market, so that a price move before inclusion can revert it. */
function trades(request: RelayRequest): boolean {
  return request.swap !== undefined || (request.terms?.sold ?? 0n) > 0n;
}

/**
 * Refuses a trade whose simulated result runs less than `marginBps` above its minimum: any price move before inclusion
 * would revert it, and a reverted transaction pays the relayer nothing for its gas.
 */
function checkMargin(
  result: bigint,
  minimum: bigint,
  marginBps: number,
  what: string,
  above: string,
): void {
  if (result < withMargin(minimum, marginBps)) {
    throw new RelayError(
      'simulation_failed',
      `${what} runs less than ${marginBps / 100}% above ${above}; widen the price protection or send it yourself`,
      { reason: 'slippage_too_tight' },
    );
  }
}

/** `marginBps` above `amount`, rounded up. */
function withMargin(amount: bigint, marginBps: number): bigint {
  return (amount * (10_000n + BigInt(marginBps)) + 9_999n) / 10_000n;
}

function revertKey(chainId: number, nullifier: bigint): string {
  return `${chainId}:${nullifier}`;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
