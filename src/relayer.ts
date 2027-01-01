import { randomBytes } from 'node:crypto';

import { moorPoolAbi, moorRelayAbi, moorSolanaOrdersAbi } from '@moor/contracts';
import { sentTogether } from '@moor/shielded/crossing-steps';
import { encodeFunctionData, isAddressEqual, keccak256 } from 'viem';
import type { Address, Hex } from 'viem';

import { SimulationError } from './chain';
import type { Call, ChainBackend, FeeQuote, GasFees } from './chain';
import type { ChainConfig } from './config';
import { GAS_HEADROOM, RELAY_GAS, clampFee } from './fee';
import { Lanes } from './lanes';
import type { Logger } from './log';
import { RelayError } from './relay-error';
import type { AccountRun, RelayRequest, RunRequest, WaitingRequest } from './validate';
import { WaitingSteps } from './waiting';

export { HTTP_STATUS, RelayError } from './relay-error';
export type { ErrorCode } from './relay-error';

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
 * A request that has waited behind others for this long is dropped: the wallet stops waiting for an answer after about
 * 8 s and moves on to another relayer, so sending it late would only race that relayer and pay for a revert.
 */
const MAX_QUEUE_WAIT_MS = 5_000;
/** The price of gas and the chain's time serve every check for this long. */
const PRICE_FOR_MS = 1_000;
/** Requests looked at together on one chain. A public node turns a larger crowd of questions away. */
const CHECKS_AT_ONCE = 5;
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

/** `waiting`: a signed step whose money has not arrived yet. */
export type JobStatus = 'waiting' | 'pending' | 'submitted' | 'confirmed' | 'failed';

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
  /** The key of the one-time account whose order it carries. */
  key?: Address;
  /** Whether it took money out of a pool and sent it on to another chain. */
  departs?: boolean;
  /** Whether it runs code outside the pool, which can make it revert once mined after the simulation passed. */
  exposed?: boolean;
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
  /** Where signed steps that wait for their money are kept across a restart. */
  waitingFile?: string | null;
  isPaused?: () => boolean;
  /** Whether the operator's relayer for another chain sent a swap from there. Without it no such swap is finished here. */
  departed?: (chainId: number, job: string) => Promise<boolean>;
}

/** An answer several checks can use: the one on its way, and a moment later still the one that came. */
interface Shared<T> {
  answer: Promise<T>;
  /** When it came; endless while it is on its way. */
  at: number;
}

/**
 * Checks relay requests side by side and submits them from the hot wallet, one at a time per chain so nonces never
 * race. Jobs live in memory only: a restart forgets them, and the chain stays the record.
 */
export class Relayer {
  private readonly jobs = new Map<string, Job>();
  private readonly queues = new Map<number, Promise<unknown>>();
  private readonly checks = new Map<number, Lanes>();
  private readonly prices = new Map<number, Shared<[timestamp: bigint, fees: FeeQuote]>>();
  private readonly balances = new Map<number, Shared<bigint>>();
  private readonly burns = new Map<string, Shared<bigint>>();
  /** What the transactions on their way may cost at most, per chain: the wallet's balance does not show it yet. */
  private readonly onTheWay = new Map<number, bigint>();
  private readonly counters: RelayStats = {
    submitted: 0,
    confirmed: 0,
    failed: 0,
    consecutiveFailures: 0,
    lastConfirmed: null,
    earned: 0n,
    gasPaid: 0n,
  };
  readonly waiting: WaitingSteps;
  /** Fees quoted on each chain, the current one first; the others with the time they stop being honoured. */
  private readonly quotes = new Map<number, { fee: bigint; until: number }[]>();

  constructor(private readonly options: RelayerOptions) {
    for (const [chainId, { config }] of options.chains) {
      this.quotes.set(chainId, [{ fee: config.fee, until: Infinity }]);
      this.checks.set(chainId, new Lanes(CHECKS_AT_ONCE));
      this.onTheWay.set(chainId, 0n);
    }
    this.waiting = new WaitingSteps({
      file: options.waitingFile ?? null,
      now: () => this.now(),
      log: options.log,
      send: (request) => this.relay(request),
      statusOf: (job) => this.jobs.get(job)?.status,
      isDeparture: async (id, from) => {
        if (from !== undefined) return (await options.departed?.(from, id)) ?? false;
        const job = this.jobs.get(id);
        return job?.departs === true && job.status !== 'failed';
      },
      // A step can be older than the operator's list of chains. It is kept in case the chain comes back.
      held: async (chainId, owner, token) => {
        const chain = options.chains.get(chainId);
        if (!chain) throw new RelayError('unavailable', 'this relayer does not serve that chain');
        return chain.backend.held(owner, token);
      },
      isPaused: options.isPaused ?? (() => false),
    });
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

  job(
    id: string,
  ):
    | Pick<Job, 'id' | 'status' | 'txHash' | 'blockNumber' | 'departs' | 'code' | 'reason'>
    | undefined {
    this.sweep();
    const step = this.waiting.find(id);
    if (!step) return this.jobs.get(id);
    const job = 'job' in step ? this.jobs.get(step.job) : undefined;
    return job ? { ...job, id } : { id, status: 'waiting' };
  }

  /**
   * `holdMs` keeps the transaction here that long before it is sent, so whoever carried the request cannot match its
   * arrival with a transaction seconds later (ADR-0050 D8). It is checked in full both when it arrives and when it is
   * due. The job is returned at once, without a hash.
   */
  async relay(
    request: AnyRequest | WaitingRequest,
    holdMs = 0,
  ): Promise<Pick<Job, 'id' | 'status' | 'txHash' | 'heldUntil'>> {
    const chain = this.options.chains.get(request.chainId);
    if (!chain)
      throw new RelayError('unsupported_chain', `chain ${request.chainId} is not served here`);
    const { config } = chain;
    if ('pool' in request) this.assertServed(request, config);
    if (request.run) this.assertPaid(request.run, chain);
    if ('waitsFor' in request) return { ...(await this.waiting.add(request)), status: 'waiting' };

    // The transaction itself, without the limits this relayer adds: they follow prices and would tell a retry apart.
    const calldataHash = keccak256(
      carriesRun(request)
        ? runCall(request).data
        : request.solanaOrder
          ? solanaOrderCalldata(request, 0n)
          : config.router
            ? routerCalldata(request, 0n, 0n)
            : calldata(request),
    );
    // Before anything that changes with prices or the node: a refusal tells the sender that it was never sent.
    const known = this.jobOf(calldataHash);
    if (known) {
      await known.submission;
      return known;
    }
    const lowestFee = this.lowestFee(request.chainId);
    // An order of an account pays for the gas it takes, which the check finds out.
    if (!request.run && !feeInRoute(request, config) && statedFee(request) < lowestFee) {
      throw new RelayError('fee_too_low', "the relayer fee is below this relayer's quote", {
        requiredFee: this.fee(request.chainId),
      });
    }
    const minFee = max(lowestFee, statedFee(request));
    // Read before the jobs are looked through: from there to the queue nothing may wait, or a retry would slip in.
    const call = await this.callFor(chain, request, minFee);
    this.sweep();
    // Looked up again, since the same transaction may have come in twice while the call was made.
    const twin = this.jobOf(calldataHash);
    if (twin) {
      await twin.submission;
      return twin;
    }
    const nullifiers: readonly bigint[] = 'pool' in request ? request.transaction.nullifiers : [];
    const key = request.run?.key;
    for (const job of this.jobs.values()) {
      if (job.status === 'failed') continue;
      if (job.nullifiers.some((n) => nullifiers.includes(n))) {
        throw new RelayError(
          'conflict',
          'another transaction spending the same notes is in flight',
        );
      }
      // The next order of a key is made for what the one before it left.
      if (key && job.key === key && job.status !== 'confirmed') {
        throw new RelayError('conflict', 'another order of the same account is in flight');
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
      nullifiers,
      ...(key && { key }),
      ...(key && 'pool' in request && { departs: true }),
    };
    this.jobs.set(job.id, job);
    try {
      if (holdMs > 0) {
        await this.checks
          .get(job.chainId)!
          .run(() => this.check(chain, call, request, lowestFee, holdMs));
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

  /** Refuses what this relayer does not do, and what does not hold together, of a transaction of the Pool. */
  private assertServed(request: RelayRequest, config: ChainConfig): void {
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
    if (request.solanaOrder && request.solanaOrder.contract !== config.solanaOrders) {
      throw new RelayError(
        'unsupported_transaction',
        'orders for Solana are not served here through this contract',
        { reason: 'solana_orders_required' },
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
  }

  /** An order names whom it pays. Only one that names this relayer pays for the gas. */
  private assertPaid(
    { contract, fee, feeTo }: AccountRun,
    { config, backend }: ChainRuntime,
  ): void {
    if (contract !== config.accounts) {
      throw new RelayError(
        'unsupported_transaction',
        'orders of one-time accounts are not served here through this contract',
        { reason: 'accounts_required' },
      );
    }
    if (fee === 0n || !isAddressEqual(feeTo, backend.relayerAddress)) {
      throw new RelayError('unsupported_transaction', 'the order does not pay this relayer', {
        reason: 'fee_to_another',
      });
    }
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
    request: AnyRequest,
    minFee: bigint,
  ): Promise<Call> {
    if (carriesRun(request)) return runCall(request);
    const { pool, solanaOrder } = request;
    if (solanaOrder) {
      return { to: solanaOrder.contract, data: solanaOrderCalldata(request, minFee), pool };
    }
    if (!config.router) return { to: pool, data: calldata(request), pool };
    try {
      const { router, chainId } = config;
      const burn = await this.shared(this.burns, `${chainId}:${minFee}`, 0, () =>
        backend.burnOf(router, minFee),
      );
      const maxBurn = burn * BURN_ROOM;
      return { to: router, data: routerCalldata(request, minFee, maxBurn), pool };
    } catch (error) {
      throw this.asRelayError(error, config, request);
    }
  }

  private async send(
    chain: ChainRuntime,
    call: Call,
    request: AnyRequest,
    job: Job,
    lowestFee: bigint,
  ): Promise<void> {
    const sent = this.submit(chain, call, request, job, lowestFee);
    job.submission = sent.then(({ hash }) => hash);
    // Often nobody waits for it; a refusal reaches the caller through `sent`.
    job.submission.catch(() => undefined);
    const { hash, fee, cost } = await sent;
    job.txHash = hash;
    job.status = 'submitted';
    this.counters.submitted += 1;
    this.options.log.info('submitted', { id: job.id, chainId: job.chainId, txHash: job.txHash });
    void this.watch(chain.backend, job, fee).finally(() => this.reserve(job.chainId, -cost));
  }

  private async sendHeld(
    chain: ChainRuntime,
    call: Call,
    request: AnyRequest,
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
    request: AnyRequest,
    job: Job,
    lowestFee: bigint,
  ): Promise<{ hash: Hex; fee: bigint; cost: bigint }> {
    const { config, backend } = chain;
    const { chainId } = job;
    // Only the waiting counts. A slow node takes long over a check too, and the wallet may still be there after it.
    let waitingSince = this.now();
    let waited = 0;
    const myTurn = () => {
      waited += this.now() - waitingSince;
      if (waited > MAX_QUEUE_WAIT_MS) {
        throw new RelayError('unavailable', 'too busy to send this transaction in time');
      }
    };
    const { checked, gas, gasFees, fee, exposed, balance } = await this.checks
      .get(chainId)!
      .run(async () => {
        myTurn();
        return this.check(chain, call, request, lowestFee);
      });
    job.exposed = exposed;
    waitingSince = this.now();
    return this.exclusive(chainId, async () => {
      myTurn();
      const cost = gas * gasFees.maxFeePerGas;
      // Others may have gone out since the check.
      if (this.spare(chainId, balance) < cost + config.minBalance) throw this.walletTooLow(config);
      try {
        const hash = await backend.send(checked, gas, gasFees);
        this.reserve(chainId, cost);
        return { hash, fee, cost };
      } catch (error) {
        throw this.asRelayError(error, config, request);
      }
    });
  }

  /** What is left of `balance` once everything on its way is paid for. */
  private spare(chainId: number, balance: bigint): bigint {
    return balance - this.onTheWay.get(chainId)!;
  }

  private reserve(chainId: number, cost: bigint): void {
    this.onTheWay.set(chainId, this.onTheWay.get(chainId)! + cost);
  }

  /**
   * Everything that must hold for this relayer to send `call` now; `holdMs` is how much later it means to. `checked` is
   * the call to send: `call`, or the same one insisting on a higher fee.
   */
  private async check(
    chain: ChainRuntime,
    call: Call,
    request: AnyRequest,
    lowestFee: bigint,
    holdMs = 0,
  ): Promise<{
    checked: Call;
    gas: bigint;
    gasFees: GasFees;
    fee: bigint;
    exposed: boolean;
    balance: bigint;
  }> {
    const { config, backend } = chain;
    try {
      const { chainId } = config;
      const [[now, fees], balance] = await Promise.all([
        this.shared(this.prices, chainId, PRICE_FOR_MS, () =>
          Promise.all([backend.blockTimestamp(), backend.fees()]),
        ),
        // Never one from before: what was on its way then may have been paid for since.
        this.shared(this.balances, chainId, 0, () => backend.balance()),
      ]);
      const ahead = this.options.minDeadlineSeconds + Math.ceil(holdMs / 1000);
      if (deadlineOf(request) < now + BigInt(ahead)) {
        throw new RelayError('deadline_too_soon', `the deadline must be at least ${ahead} s ahead`);
      }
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
      if (this.spare(chainId, balance) < RELAY_GAS * maxFeePerGas + config.minBalance)
        throw this.walletTooLow(config);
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
      if (!request.run && fee < lowestFee) {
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
      // Counted as the published fee is (`neededFee`), so that whatever pays that fee is taken: the whole gas limit at
      // today's price, against the fee the call itself enforces. The limit is a fifth above what the transaction needs,
      // so a price up to a fifth higher is covered too. Beyond that the wallet pays the rest itself, up to `maxFeePerGas`:
      // a transaction left waiting would hold up everyone behind it.
      const cost = gas * fees.gasPrice;
      let checked = call;
      if (request.run) {
        if (fee < max(cost, feeFor(gas, lowestFee))) {
          throw new RelayError('fee_too_low', 'the order does not pay for the gas it takes', {
            requiredFee: max(cost, feeFor(gas, this.fee(chainId))),
          });
        }
      } else if (cost > max(lowestFee, statedFee(request))) {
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
      const exposed = await runsForeignCode(backend, request);
      return { checked, gas, gasFees, fee, exposed, balance };
    } catch (error) {
      throw this.asRelayError(error, config, request);
    }
  }

  /** What `ask` answers, asked once for all checks that begin together or within `forMs` of the answer. */
  private shared<K, T>(
    answers: Map<K, Shared<T>>,
    key: K,
    forMs: number,
    ask: () => Promise<T>,
  ): Promise<T> {
    const known = answers.get(key);
    if (known && this.now() - known.at < forMs) return known.answer;
    const asked: Shared<T> = { answer: ask(), at: Infinity };
    answers.set(key, asked);
    const forget = () => void answers.delete(key);
    asked.answer.then(() => (forMs > 0 ? void (asked.at = this.now()) : forget()), forget);
    return asked.answer;
  }

  private walletTooLow({ chainId }: ChainConfig): RelayError {
    this.options.log.warn('hot wallet balance too low', { chainId });
    return new RelayError(
      'insufficient_relayer_balance',
      'this relayer cannot pay for gas right now',
    );
  }

  private asRelayError(error: unknown, config: ChainConfig, request: AnyRequest): RelayError {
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
    request: AnyRequest,
    gasFees: GasFees,
    { swapMarginBps: marginBps }: ChainConfig,
    lowestFee: bigint,
    simulationGas: bigint,
  ): Promise<bigint> {
    const stated = statedFee(request);
    const minimum = max(lowestFee, stated);
    // An order of an account pays its fee to the wei or fails.
    if (carriesRun(request) || !trades(request)) {
      await backend.simulate(call, gasFees, simulationGas);
      return stated;
    }
    const { amountOut, relayerFee } = await backend.simulateTrade(call, gasFees, simulationGas);
    if (request.solanaOrder) {
      const { terms } = request.solanaOrder;
      if (amountOut === undefined || relayerFee === undefined) {
        throw new SimulationError('Placed missing');
      }
      // Only where something is sold can a price move before inclusion fall short of what the terms ask for.
      if (terms.stablePath !== '0x') {
        checkMargin(amountOut, terms.minStable, marginBps, 'the sale', 'the least it must bring');
      }
      if (terms.soldForNative > 0n) {
        checkMargin(relayerFee, stated, marginBps, 'the sale for the fee', 'the fee it must raise');
      }
      return relayerFee;
    }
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
        // A market, a token or the recipient's own code can do this whenever it likes. That is no sign of trouble
        // here, and three in a row would pause the relayer for everyone.
        if (job.exposed) this.counters.failed += 1;
        else this.countFailure();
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
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

type AnyRequest = RelayRequest | RunRequest;
type WithRun = RunRequest | (RelayRequest & { run: AccountRun });
const carriesRun = (request: AnyRequest): request is WithRun => request.run !== undefined;

/** The order as it was signed, in one transaction with the withdrawal it is for when there is one. */
function runCall(request: WithRun): Call {
  const { contract: to, data } = request.run;
  if (!('pool' in request)) return { to, data };
  const { pool } = request;
  return {
    ...sentTogether([
      { to: pool, data: calldata(request) },
      { to, data },
    ]),
    pool,
  };
}

/** The share of the quoted fee, which is for RELAY_GAS and the room above it, that a transaction of this gas limit pays. */
function feeFor(gas: bigint, quoted: bigint): bigint {
  const whole = RELAY_GAS * GAS_HEADROOM;
  return (quoted * gas * 100n + whole - 1n) / whole;
}

const deadlineOf = (request: AnyRequest): bigint => {
  const order = request.run?.deadline;
  if (!('pool' in request)) return request.run.deadline;
  const { deadline } = request.extData;
  return order === undefined ? deadline : min(order, deadline);
};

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

/** The withdrawal and the order it pays for, in one call of MoorSolanaOrders. It goes around the relay router. */
export function solanaOrderCalldata(request: RelayRequest, minFee: bigint): Hex {
  const { txnArg, extArg, ciphertextArgs } = callArgs(request);
  return encodeFunctionData({
    abi: moorSolanaOrdersAbi,
    functionName: 'relay',
    args: [txnArg, extArg, ciphertextArgs, request.solanaOrder!.terms, minFee],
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
function statedFee(request: AnyRequest): bigint {
  if (carriesRun(request)) return request.run.fee;
  return (
    request.extData.relayerFee + (request.terms?.fee ?? 0n) + (request.solanaOrder?.terms.fee ?? 0n)
  );
}

/** A swap's route may pay the router a fee of its own, which only the simulation shows. */
function feeInRoute(request: AnyRequest, config: ChainConfig): boolean {
  return 'swap' in request && request.swap !== undefined && config.router !== null;
}

/**
 * Whether code outside the pool runs in the transaction: a market, the token paid out, or the recipient's own code (a
 * contract, or a wallet delegated under EIP-7702) when it is sent native coin. A withdrawal with terms pays the
 * recipient its terms name, and one that names none is a private send.
 */
async function runsForeignCode(backend: ChainBackend, request: AnyRequest): Promise<boolean> {
  if (carriesRun(request)) return true;
  const { extData, terms } = request;
  const withdraws = extData.extAmount < 0n;
  if (trades(request) || (withdraws && BigInt(extData.token) !== 0n)) return true;
  if (!withdraws && extData.refund === 0n) return false;
  return ((await backend.code(terms?.recipient ?? extData.recipient)) ?? '0x') !== '0x';
}

/** Whether the call goes through a market, so that a price move before inclusion can revert it. */
function trades(request: RelayRequest): boolean {
  return (
    request.swap !== undefined ||
    request.solanaOrder !== undefined ||
    (request.terms?.sold ?? 0n) > 0n
  );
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

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
