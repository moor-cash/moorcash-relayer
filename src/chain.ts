import { poolAbi, relayRouterAbi, relayerRegistryAbi } from '@moor/contracts';
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  http,
  isAddressEqual,
  parseEventLogs,
  webSocket,
} from 'viem';
import type { Account, Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ChainConfig } from './config';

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
   * `tx.gasprice` sees what it will see once mined; throws SimulationError when it reverts.
   */
  simulate(call: Call, gasFees: GasFees): Promise<void>;
  /**
   * `simulate` for a Pool.swap call, through eth_simulateV1 so the logs come back: returns the `amountOut` of the
   * pool's SwapExecuted event, which tells how far above `minOut` the swap runs right now.
   */
  simulateSwap(call: Call, gasFees: GasFees): Promise<bigint>;
  estimateGas(call: Call, gasFees: GasFees): Promise<bigint>;
  fees(): Promise<FeeQuote>;
  balance(): Promise<bigint>;
  send(call: Call, gas: bigint, fees: GasFees): Promise<Hex>;
  waitForReceipt(hash: Hex, confirmations: number): Promise<Receipt>;
}

export function viemBackend(config: ChainConfig, privateKey: Hex): ChainBackend {
  const account: Account = privateKeyToAccount(privateKey);
  const chain = defineChain({
    id: config.chainId,
    name: `chain-${config.chainId}`,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = config.rpcUrl.startsWith('ws')
    ? webSocket(config.rpcUrl)
    : http(config.rpcUrl, { timeout: 15_000 });
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 });
  const wallet = createWalletClient({ account, chain, transport });

  return {
    chainId: config.chainId,
    relayerAddress: account.address,
    async blockTimestamp() {
      return (await client.getBlock({ blockTag: 'latest' })).timestamp;
    },
    code(address) {
      return client.getCode({ address });
    },
    async simulate(call, gasFees) {
      try {
        await client.call({ account: account.address, to: call.to, data: call.data, ...gasFees });
      } catch (error) {
        throw new SimulationError(revertReason(error));
      }
    },
    async simulateSwap(call, gasFees) {
      const [block] = await client.simulateBlocks({
        blocks: [
          { calls: [{ account: account.address, to: call.to, data: call.data, ...gasFees }] },
        ],
      });
      const result = block?.calls[0];
      if (!result) throw new Error('eth_simulateV1 returned no call result');
      if (result.status !== 'success') throw new SimulationError(decodeRevert(result.data));
      const executed = parseEventLogs({
        abi: poolAbi,
        eventName: 'SwapExecuted',
        logs: result.logs ?? [],
      }).filter((log) => isAddressEqual(log.address, call.pool));
      if (executed.length !== 1) throw new SimulationError('SwapExecuted missing');
      return executed[0]!.args.amountOut;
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
        throw new SimulationError(revertReason(error));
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
    send(call, gas, fees) {
      return wallet.sendTransaction({
        to: call.to,
        data: call.data,
        value: 0n,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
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

/** The Pool's custom error name from a failed call, when the node returned revert data. */
export function revertReason(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const found = error.walk((e) => typeof (e as { data?: unknown }).data === 'string');
  return decodeRevert((found as { data?: Hex } | null)?.data);
}

function decodeRevert(data: Hex | undefined): string | undefined {
  if (!data || data === '0x') return undefined;
  try {
    // The Pool's own errors, or the router's and the registry's when the stake burn fails first.
    return decodeErrorResult({ abi: [...poolAbi, ...relayRouterAbi, ...relayerRegistryAbi], data })
      .errorName;
  } catch {
    return undefined;
  }
}
