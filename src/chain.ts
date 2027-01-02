import {
  feeAccountAbi,
  moorRelayFeesAbi,
  moorPoolAbi,
  moorRelayAbi,
  moorSolanaOrdersAbi,
  moorRelayersAbi,
} from '@moor/contracts';
import {
  BaseError,
  createPublicClient,
  decodeErrorResult,
  defineChain,
  isAddressEqual,
  parseEventLogs,
} from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ChainConfig } from './config';
import { askedTogether, heldBy } from './held';
import type { HeldAsk } from './held';
import { Outbox } from './outbox';
import { RpcPool, isEndpointFailure } from './rpc';

export interface Call {
  to: Address;
  data: Hex;
  /** The Pool the transaction lands in: `to` itself, or the Pool behind the relay router. */
  pool?: Address;
}

export interface FeeQuote {
  /** What a transaction pays per gas now (base fee plus tip), the figure compared with the relayer fee. */
  gasPrice: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface GasFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface Receipt {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

/** What a simulated relay would do, read from the events it emits. */
export interface Simulated {
  /** `amountOut` of the pool's SwapExecuted; undefined when nothing was swapped. */
  amountOut: bigint | undefined;
  /** Native coin the relay router would pay this relayer; undefined when the call does not go through the router. */
  relayerFee: bigint | undefined;
}

/** A failed eth_call, with the Pool's custom error name when the revert data decodes against the Pool ABI. */
export class SimulationError extends Error {
  override name = 'SimulationError';
  constructor(readonly reason: string | undefined) {
    super(reason ? `the pool would revert with ${reason}` : 'the pool would revert');
  }
}

/** What the relayer needs from one chain. The service uses `viemBackend`; tests use a fake. */
export interface ChainBackend {
  readonly chainId: number;
  readonly relayerAddress: Address;
  blockTimestamp(): Promise<bigint>;
  /** Deployed code at `address`, `undefined` or `0x` for a plain account. */
  code(address: Address): Promise<Hex | undefined>;
  /** What accounts have, null for a token that does not say. Rejects when no node answers. */
  held(asks: readonly HeldAsk[]): Promise<(bigint | null)[]>;
  /**
   * eth_call from the hot wallet at the gas price the transaction will pay, so a contract that checks
   * `tx.gasprice` sees what it will see once mined; throws SimulationError when it reverts. `gas` is always named: some
   * nodes otherwise assume the whole block's limit, which on Robinhood Chain is more than any wallet could pay for.
   */
  simulate(call: Call, gasFees: GasFees, gas: bigint): Promise<void>;
  /**
   * `simulate` for a call that trades, through eth_simulateV1 so the events come back: they tell how far above its
   * minimums the trade runs right now.
   */
  simulateTrade(call: Call, gasFees: GasFees, gas: bigint): Promise<Simulated>;
  estimateGas(call: Call, gasFees: GasFees): Promise<bigint>;
  fees(): Promise<FeeQuote>;
  balance(): Promise<bigint>;
  /** What a relay paying `fee` through `router` burns of the stake right now; zero for a router that burns nothing. */
  burnOf(router: Address, fee: bigint): Promise<bigint>;
  /** The share of a fee whose worth in stake `router` burns, in basis points. */
  burnShare(router: Address): Promise<number>;
  send(call: Call, gas: bigint, fees: GasFees): Promise<Hex>;
  /** How many questions the node has turned away so far because it had too many. */
  turnedAway?(): number;
  waitForReceipt(hash: Hex, confirmations: number): Promise<Receipt>;
}

const RECEIPT_TIMEOUT_MS = 15 * 60_000;
const RECEIPT_RETRY_MS = 1_000;
/** A receipt is asked for after this long even if the node does not count its transaction. */
const COUNTED_BY_MS = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How far the base fee may rise before a transaction is mined. One that offers less than the block asks waits, and holds
 * up all that the wallet sends after it. On Ethereum the fee can rise by an eighth with every block; what is paid is the
 * block's price, never this ceiling.
 */
const BASE_FEE_ROOM = 2;

export function viemBackend(
  config: ChainConfig,
  privateKey: Hex,
  rpc = new RpcPool(config.rpcUrls),
): ChainBackend {
  const account = privateKeyToAccount(privateKey);
  const chain = defineChain({
    id: config.chainId,
    name: `chain-${config.chainId}`,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrls[0]!] } },
    fees: { baseFeeMultiplier: BASE_FEE_ROOM },
  });
  const transport = rpc.transport();
  const client = createPublicClient({ chain, transport, pollingInterval: 250 });
  const outbox = new Outbox(client, account);

  return {
    chainId: config.chainId,
    relayerAddress: account.address,
    async blockTimestamp() {
      return (await client.getBlock({ blockTag: 'latest' })).timestamp;
    },
    code(address) {
      return client.getCode({ address });
    },
    held: (asks) => heldBy(askedTogether(client), asks),
    async simulate(call, gasFees, gas) {
      try {
        await client.call({
          account: account.address,
          to: call.to,
          data: call.data,
          gas,
          ...gasFees,
        });
      } catch (error) {
        throw simulationFailure(error);
      }
    },
    async simulateTrade(call, gasFees, gas) {
      const [block] = await client.simulateBlocks({
        blocks: [
          {
            calls: [
              {
                account: account.address,
                to: call.to,
                data: call.data,
                gas,
                ...gasFees,
              },
            ],
          },
        ],
      });
      const result = block?.calls[0];
      if (!result) throw new Error('eth_simulateV1 returned no call result');
      if (result.status !== 'success') throw new SimulationError(decodeRevert(result.data));
      // Only the pool's and the router's own events count: a route can pass through contracts that copy them.
      const logs = result.logs ?? [];
      const swaps = parseEventLogs({ abi: moorPoolAbi, eventName: 'SwapExecuted', logs }).filter(
        (log) => call.pool !== undefined && isAddressEqual(log.address, call.pool),
      );
      const relays = parseEventLogs({ abi: moorRelayAbi, eventName: 'Relayed', logs }).filter(
        (log) => isAddressEqual(log.address, call.to),
      );
      const orders = parseEventLogs({
        abi: moorSolanaOrdersAbi,
        eventName: ['Placed', 'Relayed'],
        logs,
      }).filter((log) => isAddressEqual(log.address, call.to));
      const placed = orders.find((log) => log.eventName === 'Placed');
      const paid = orders.find((log) => log.eventName === 'Relayed');
      return {
        amountOut: swaps[0]?.args.amountOut ?? placed?.args.give,
        relayerFee: relays[0]?.args.relayerFee ?? paid?.args.fee,
      };
    },
    async estimateGas(call, gasFees) {
      try {
        return await client.estimateGas({
          account: account.address,
          to: call.to,
          data: call.data,
          ...gasFees,
        });
      } catch (error) {
        throw simulationFailure(error);
      }
    },
    async fees() {
      const [gasPrice, estimate] = await Promise.all([
        client.getGasPrice(),
        client.estimateFeesPerGas(),
      ]);
      return {
        gasPrice,
        maxFeePerGas: estimate.maxFeePerGas,
        maxPriorityFeePerGas: estimate.maxPriorityFeePerGas,
      };
    },
    balance() {
      return client.getBalance({ address: account.address });
    },
    burnOf(router, fee) {
      return client.readContract({
        address: router,
        abi: moorRelayAbi,
        functionName: 'burnAmount',
        args: [fee],
      });
    },
    burnShare(router) {
      return client.readContract({ address: router, abi: moorRelayAbi, functionName: 'burnBps' });
    },
    turnedAway: () => rpc.turnedAway,
    /** Calls may overlap, and go out in their order. Nothing else may be sent from this wallet in the meantime. */
    send(call, gas, { maxFeePerGas, maxPriorityFeePerGas }) {
      return outbox.send({
        type: 'eip1559',
        chainId: config.chainId,
        to: call.to,
        data: call.data,
        value: 0n,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
    },
    async waitForReceipt(hash, confirmations) {
      const until = Date.now() + RECEIPT_TIMEOUT_MS;
      const receiptOf = async () => {
        for (;;) {
          try {
            const timeout = Math.max(until - Date.now(), 1);
            return await client.waitForTransactionReceipt({ hash, confirmations, timeout });
          } catch (error) {
            // Whatever a node says instead of a receipt, only time tells that there will be none.
            if (Date.now() >= until) throw error;
            await new Promise((resolve) => setTimeout(resolve, RECEIPT_RETRY_MS));
          }
        }
      };
      const { stop, givenUp } = outbox.follow(hash);
      // A node that counts wrongly must not keep a receipt from being seen.
      const isDue = Promise.race([outbox.passed(hash), sleep(COUNTED_BY_MS)]);
      let mined = false;
      try {
        const receipt = await Promise.race([isDue.then(receiptOf), givenUp]);
        if (receipt.transactionHash !== hash) throw new Error('replaced by another transaction');
        mined = true;
        const { status, blockNumber, gasUsed, effectiveGasPrice } = receipt;
        return { status, blockNumber, gasUsed, effectiveGasPrice };
      } finally {
        stop(mined);
      }
    },
  };
}

/** A node that did not answer says nothing about the call, so only its own refusal counts as one. */
export function simulationFailure(error: unknown): unknown {
  return isEndpointFailure(error) ? error : new SimulationError(revertReason(error));
}

/** The Pool's custom error name from a failed call, when the node returned revert data. */
export function revertReason(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const found = error.walk((e) => typeof (e as { data?: unknown }).data === 'string');
  return decodeRevert((found as { data?: Hex } | null)?.data);
}

function decodeRevert(data: Hex | undefined): string | undefined {
  if (!data || data === '0x') return undefined;
  try {
    // The Pool's own errors, or those of the contracts a relay passes through on its way there and back.
    return decodeErrorResult({
      abi: [
        ...moorPoolAbi,
        ...moorRelayAbi,
        ...moorRelayFeesAbi,
        ...feeAccountAbi,
        ...moorRelayersAbi,
      ],
      data,
    }).errorName;
  } catch {
    return undefined;
  }
}
