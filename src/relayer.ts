import { randomBytes } from 'node:crypto';

import { poolAbi } from '@moor/contracts';
import { encodeFunctionData, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';

import { SimulationError } from './chain';
import type { ChainBackend } from './chain';
import type { ChainConfig } from './config';
import type { Logger } from './log';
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
  /** Settles once the transaction is sent (or refused); a repeated POST waits on it while the job is pending. */
  submission?: Promise<Hex>;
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

  constructor(private readonly options: RelayerOptions) {}

  feeDocument() {
    const fees: Record<string, Record<string, string>> = {};
    for (const [chainId, { config }] of this.options.chains) {
      fees[String(chainId)] = { [NATIVE_FEE_KEY]: config.fee.toString() };
    }
    return { version: 1, fees };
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
    if (extData.relayerFee < config.fee) {
      throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
        requiredFee: config.fee,
      });
    }
    ciphertexts.forEach((ciphertext, i) => {
      if (keccak256(ciphertext) !== extData.ciphertextHashes[i]) {
        throw new RelayError('ciphertext_mismatch', `ciphertexts[${i}] does not match its hash`);
      }
    });

    const call = { to: request.pool, data: calldata(request) };
    const calldataHash = keccak256(call.data);
    this.sweep();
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
    };
    this.jobs.set(job.id, job);
    const queuedAt = this.now();
    job.submission = this.serial(request.chainId, () =>
      this.submit(chain, call, extData, queuedAt),
    );
    try {
      job.txHash = await job.submission;
    } catch (error) {
      this.jobs.delete(job.id);
      throw error;
    }
    job.status = 'submitted';
    this.options.log.info('submitted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
    void this.watch(backend, job);
    return job;
  }

  private async submit(
    { config, backend }: ChainRuntime,
    call: { to: Address; data: Hex },
    extData: RelayRequest['extData'],
    queuedAt: number,
  ): Promise<Hex> {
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
      if (paysNative(extData) && ((await backend.code(extData.recipient)) ?? '0x') !== '0x') {
        // The pool forwards the coins with a plain call, so a contract recipient (or an EIP-7702 delegated account)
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
      await backend.simulate(call, gasFees);
      const gas = ((await backend.estimateGas(call, gasFees)) * GAS_HEADROOM) / 100n;
      // The worst case: every unit of the gas limit at the highest price the transaction may pay.
      if (gas * maxFeePerGas > extData.relayerFee) {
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

  private async watch(backend: ChainBackend, job: Job): Promise<void> {
    try {
      const receipt = await backend.waitForReceipt(job.txHash!, this.options.confirmations);
      job.blockNumber = receipt.blockNumber;
      if (receipt.status === 'success') {
        job.status = 'confirmed';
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
        this.options.log.warn('reverted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
      }
    } catch (error) {
      job.status = 'failed';
      job.code = 'dropped';
      job.reason = 'not mined in time';
      this.options.log.warn('no receipt', {
        id: job.id,
        chainId: job.chainId,
        txHash: job.txHash,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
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
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

export function calldata(request: RelayRequest): Hex {
  const { transaction: txn, extData: ext, ciphertexts } = request;
  return encodeFunctionData({
    abi: poolAbi,
    functionName: 'transact',
    args: [
      {
        proof: txn.proof,
        root: txn.root,
        nullifiers: [...txn.nullifiers] as [bigint, bigint, bigint],
        commitments: [...txn.commitments] as [bigint, bigint, bigint],
      },
      { ...ext, ciphertextHashes: [...ext.ciphertextHashes] as [Hex, Hex, Hex] },
      [...ciphertexts] as [Hex, Hex, Hex],
    ],
  });
}

/** A native-coin withdrawal, or a refund: the pool sends native coin to `recipient`. */
function paysNative(extData: RelayRequest['extData']): boolean {
  return (extData.extAmount < 0n && BigInt(extData.token) === 0n) || extData.refund > 0n;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
