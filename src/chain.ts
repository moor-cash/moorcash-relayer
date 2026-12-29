import {
  feeAccountAbi,
  moorRelayFeesAbi,
  moorPoolAbi,
  moorRelayAbi,
  moorRelayersAbi,
} from '@moor/contracts';
import {
  BaseError,
  TransactionNotFoundError,
  createPublicClient,
  decodeErrorResult,
  defineChain,
  isAddressEqual,
  keccak256,
  parseEventLogs,
} from 'viem';
import type { Address, Hex, TransactionSerializableEIP1559 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ChainConfig } from './config';
import { RpcPool, isEndpointFailure, mayHaveActed } from './rpc';

export interface Call {
  to: Address;
  data: Hex;
  /** The Pool the transaction lands in: `to` itself, or the Pool behind the relay router. */
  pool: Address;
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
  waitForReceipt(hash: Hex, confirmations: number): Promise<Receipt>;
}

/**
 * How long a node may take to count a transaction it has just taken in. After that its own count is right, also when
 * the transaction was lost.
 */
const COUNTED_WITHIN_MS = 10_000;
/** A transaction this soon after another takes the next number without asking the node for it. */
const IN_A_ROW_MS = 2_000;

type Unnumbered = Omit<TransactionSerializableEIP1559, 'nonce'>;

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
  });
  const transport = rpc.transport();
  const client = createPublicClient({ chain, transport, pollingInterval: 250 });
  /** Whether the node has this transaction; one that does not say counts as a yes. */
  const isKnown = (hash: Hex) =>
    client.getTransaction({ hash }).then(
      () => true,
      (error: unknown) => !(error instanceof TransactionNotFoundError),
    );

  let last = { nonce: -1, at: -Infinity };
  /** The number of the next transaction, by the node's count. */
  async function nextNonce(): Promise<number> {
    const counted = await client.getTransactionCount({
      address: account.address,
      blockTag: 'pending',
    });
    return Date.now() - last.at < COUNTED_WITHIN_MS ? Math.max(counted, last.nonce + 1) : counted;
  }

  /** Sends `tx` as number `nonce` and returns its hash, unless it cannot be on its way. */
  async function sendAs(nonce: number, tx: Unnumbered): Promise<Hex> {
    const signed = await account.signTransaction({ ...tx, nonce });
    let hash = keccak256(signed);
    try {
      hash = await client.sendRawTransaction({ serializedTransaction: signed });
    } catch (error) {
      // A node can take a transaction in and lose the answer.
      if (!mayHaveActed(error) && !(await isKnown(hash))) throw error;
    }
    last = { nonce, at: Date.now() };
    return hash;
  }

  return {
    chainId: config.chainId,
    relayerAddress: account.address,
    async blockTimestamp() {
      return (await client.getBlock({ blockTag: 'latest' })).timestamp;
    },
    code(address) {
      return client.getCode({ address });
    },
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
        (log) => isAddressEqual(log.address, call.pool),
      );
      const relays = parseEventLogs({ abi: moorRelayAbi, eventName: 'Relayed', logs }).filter(
        (log) => isAddressEqual(log.address, call.to),
      );
      return {
        amountOut: swaps[0]?.args.amountOut,
        relayerFee: relays[0]?.args.relayerFee,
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
    /** Callers take turns: nothing else may be sent from this wallet in the meantime. */
    async send(call, gas, { maxFeePerGas, maxPriorityFeePerGas }) {
      const tx: Unnumbered = {
        type: 'eip1559',
        chainId: config.chainId,
        to: call.to,
        data: call.data,
        value: 0n,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
      };
      if (Date.now() - last.at < IN_A_ROW_MS) {
        const next = last.nonce + 1;
        try {
          return await sendAs(next, tx);
        } catch (error) {
          // Refused, and perhaps only for its number.
          const nonce = await nextNonce();
          if (nonce === next) throw error;
          return sendAs(nonce, tx);
        }
      }
      return sendAs(await nextNonce(), tx);
    },
    async waitForReceipt(hash, confirmations) {
      const receipt = await client.waitForTransactionReceipt({
        hash,
        confirmations,
        timeout: 15 * 60_000,
      });
      return {
        status: receipt.status,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        effectiveGasPrice: receipt.effectiveGasPrice,
      };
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
