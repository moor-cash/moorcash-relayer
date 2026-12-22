import { randomBytes } from 'node:crypto';

import { poolAbi } from '@moor/contracts';
import { encodeFunctionData, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';

import { SimulationError } from './chain';
import type { Call, ChainBackend, GasFees } from './chain';
import type { ChainConfig } from './config';
import type { Logger } from './log';
import { relayRouterAbi } from './router';
import type { RelayRequest } from './validate';

/** Key of the native coin in the fee document, as the app and @moor/shielded read it. */
export const NATIVE_FEE_KEY = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/** Gas limit headroom over the node's estimate, in percent. */
const GAS_HEADROOM = 120n;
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
  };

  constructor(private readonly options: RelayerOptions) {}

  feeDocument() {
    const fees: Record<string, Record<string, string>> = {};
    for (const [chainId, { config }] of this.options.chains) {
      fees[String(chainId)] = { [NATIVE_FEE_KEY]: config.fee.toString() };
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

  async relay(request: RelayRequest): Promise<Job> {
    const chain = this.options.chains.get(request.chainId);
    if (!chain)
      throw new RelayError('unsupported_chain', `chain ${request.chainId} is not served here`);
    const { config, backend } = chain;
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
    // A swap's route may pay the router a fee of its own, which only the simulation shows.
    const feeInRoute = request.swap !== undefined && config.router !== null;
    if (!feeInRoute && statedFee(request) < config.fee) {
      throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
        requiredFee: config.fee,
      });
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

    const router = config.router;
    const call = router
      ? {
          to: router,
          data: routerCalldata(request, max(config.fee, statedFee(request))),
          pool: request.pool,
        }
      : { to: request.pool, data: calldata(request), pool: request.pool };
    const calldataHash = keccak256(call.data);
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
    for (const job of this.jobs.values()) {
      if (job.status === 'failed') continue;
      // The same transaction again (a client retrying after a lost answer) gets the same job back, once it is sent.
      if (job.calldataHash === calldataHash) {
        await job.submission;
        return job;
      }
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
    const queuedAt = this.now();
    job.submission = this.serial(request.chainId, () =>
      this.submit(chain, call, request, queuedAt),
    );
    try {
      job.txHash = await job.submission;
    } catch (error) {
      this.jobs.delete(job.id);
      throw error;
    }
    job.status = 'submitted';
    this.counters.submitted += 1;
    this.options.log.info('submitted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
    void this.watch(backend, job);
    return job;
  }

  private async submit(
    { config, backend }: ChainRuntime,
    call: Call,
    request: RelayRequest,
    queuedAt: number,
  ): Promise<Hex> {
    const { extData } = request;
    if (this.now() - queuedAt > MAX_QUEUE_WAIT_MS) {
      throw new RelayError('unavailable', 'too busy to send this transaction in time');
    }
    try {
      const now = await backend.blockTimestamp();
      if (extData.deadline < now + BigInt(this.options.minDeadlineSeconds)) {
        throw new RelayError(
          'deadline_too_soon',
          `the deadline must be at least ${this.options.minDeadlineSeconds} s ahead`,
        );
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
      const fee = await this.simulatedFee(backend, call, request, gasFees, config);
      if (fee < config.fee) {
        throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
          requiredFee: config.fee,
        });
      }
      const gas = ((await backend.estimateGas(call, gasFees)) * GAS_HEADROOM) / 100n;
      if (gas > MAX_RELAY_GAS) {
        throw new RelayError('simulation_failed', 'this transaction needs too much gas to relay', {
          reason: 'too_much_gas',
        });
      }
      // The worst case: every unit of the gas limit at the highest price the transaction may pay, against the fee the
      // call itself enforces. What the simulation paid can be more, but the route decides that again once mined.
      if (gas * maxFeePerGas > max(config.fee, statedFee(request))) {
        throw new RelayError('fee_too_low', 'the relayer fee does not cover the gas right now', {
          requiredFee: gas * maxFeePerGas,
        });
      }
      const balance = await backend.balance();
      if (balance < gas * maxFeePerGas + config.minBalance) {
        this.options.log.warn('hot wallet balance too low', { chainId: config.chainId });
        throw new RelayError(
          'insufficient_relayer_balance',
          'this relayer cannot pay for gas right now',
        );
      }
      return await backend.send(call, gas, gasFees);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      if (error instanceof SimulationError && error.reason === 'FeeBelowMinimum') {
        throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
          requiredFee: max(config.fee, statedFee(request)),
        });
      }
      if (error instanceof SimulationError) {
        throw new RelayError(
          'simulation_failed',
          error.message,
          error.reason ? { reason: error.reason } : {},
        );
      }
      this.options.log.error('chain call failed', {
        chainId: config.chainId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      throw new RelayError('unavailable', 'the chain cannot be reached right now');
    }
  }

  /** Runs the call without sending it, and returns the fee it would pay this relayer. */
  private async simulatedFee(
    backend: ChainBackend,
    call: Call,
    request: RelayRequest,
    gasFees: GasFees,
    { fee: quote, swapMarginBps: marginBps }: ChainConfig,
  ): Promise<bigint> {
    const stated = statedFee(request);
    const minimum = max(quote, stated);
    if (!trades(request)) {
      await backend.simulate(call, gasFees);
      return stated;
    }
    const { amountOut, relayerFee } = await backend.simulateTrade(call, gasFees);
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

  private async watch(backend: ChainBackend, job: Job): Promise<void> {
    try {
      const receipt = await backend.waitForReceipt(job.txHash!, this.options.confirmations);
      job.blockNumber = receipt.blockNumber;
      if (receipt.status === 'success') {
        job.status = 'confirmed';
        this.counters.confirmed += 1;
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

  /** Runs `task` after every earlier task of the same chain has settled. */
  private serial<T>(chainId: number, task: () => Promise<T>): Promise<T> {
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
      abi: poolAbi,
      functionName: 'swap',
      args: [txnArg, extArg, swap.data, ciphertextArgs, swap.surplusCiphertext],
    });
  }
  return encodeFunctionData({
    abi: poolAbi,
    functionName: 'transact',
    args: [txnArg, extArg, ciphertextArgs],
  });
}

/**
 * The same transaction through the relay router, which burns part of this relayer's stake (ADR-0043 F3) and passes on
 * the fee. It reverts when less than `minFee` arrives.
 */
export function routerCalldata(request: RelayRequest, minFee: bigint): Hex {
  const { txnArg, extArg, ciphertextArgs } = callArgs(request);
  const { swap, terms, pool } = request;
  if (swap) {
    return encodeFunctionData({
      abi: relayRouterAbi,
      functionName: 'swap',
      args: [pool, txnArg, extArg, swap.data, ciphertextArgs, swap.surplusCiphertext, minFee],
    });
  }
  if (terms) {
    return encodeFunctionData({
      abi: relayRouterAbi,
      functionName: 'withdraw',
      args: [pool, txnArg, extArg, ciphertextArgs, terms, minFee],
    });
  }
  return encodeFunctionData({
    abi: relayRouterAbi,
    functionName: 'transact',
    args: [pool, txnArg, extArg, ciphertextArgs, minFee],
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
  if (result * 10_000n < minimum * (10_000n + BigInt(marginBps))) {
    throw new RelayError(
      'simulation_failed',
      `${what} runs less than ${marginBps / 100}% above ${above}; widen the price protection or send it yourself`,
      { reason: 'slippage_too_tight' },
    );
  }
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
