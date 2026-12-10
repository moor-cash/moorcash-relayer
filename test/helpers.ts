import { getAddress, keccak256, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';

import type { Call, ChainBackend, FeeQuote, GasFees, Receipt } from '../src/chain';
import { SimulationError } from '../src/chain';
import type { ChainConfig } from '../src/config';

export const CHAIN_ID = 31337;
export const POOL = getAddress('0x00000000000000000000000000000000000000aa');
export const RELAYER = getAddress('0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc');
export const FEE = 3_000_000_000_000_000n;
export const GWEI = 1_000_000_000n;

export const chainConfig: ChainConfig = {
  chainId: CHAIN_ID,
  rpcUrl: 'http://127.0.0.1:1',
  pools: [POOL],
  fee: FEE,
  maxGasPrice: 50n * GWEI,
  minBalance: 0n,
};

const ciphertexts = [
  '0x' + '01'.repeat(316),
  '0x' + '02'.repeat(316),
  '0x' + '03'.repeat(316),
] as const;

/** A well-formed relay body for a private send; `overrides` replace extData fields. */
export function relayBody(
  overrides: Record<string, unknown> = {},
  nullifiers: string[] = ['11', '12', '13'],
) {
  return {
    chainId: CHAIN_ID,
    pool: POOL,
    transaction: {
      proof: '0x' + 'ab'.repeat(512),
      root: '42',
      nullifiers,
      commitments: ['21', '22', '23'],
    },
    extData: {
      recipient: zeroAddress,
      relayer: zeroAddress,
      extAmount: '0',
      relayerFee: FEE.toString(),
      refund: '0',
      moorFee: '0',
      feeLaneMoorFee: '3000000000000',
      deadline: '2000000000',
      token: zeroAddress,
      ciphertextHashes: ciphertexts.map((c) => keccak256(c as Hex)),
      ...overrides,
    },
    ciphertexts: [...ciphertexts],
  };
}

/** A chain that answers from fields the test sets. */
export class FakeChain implements ChainBackend {
  readonly chainId = CHAIN_ID;
  readonly relayerAddress: Address = RELAYER;
  timestamp = 1_900_000_000n;
  revert: string | undefined | null = null;
  gas = 600_000n;
  feeQuote: FeeQuote = { gasPrice: 2n * GWEI, maxFeePerGas: 4n * GWEI, maxPriorityFeePerGas: GWEI };
  wallet = 10n ** 18n;
  receipt: Receipt | Error = {
    status: 'success',
    blockNumber: 7n,
    gasUsed: 500_000n,
    effectiveGasPrice: 2n * GWEI,
  };
  /** Deployed code by lowercase address; anything not listed is a plain account. */
  codes = new Map<string, Hex>();
  /** The gas fees each simulation and estimate ran with. */
  simulatedWith: GasFees[] = [];
  sent: { call: Call; gas: bigint; maxFeePerGas: bigint }[] = [];
  /** Resolved by the test to let the receipt arrive. */
  private release: (() => void) | undefined;
  private receiptGate = new Promise<void>((resolve) => (this.release = resolve));

  blockTimestamp() {
    return Promise.resolve(this.timestamp);
  }
  code(address: Address) {
    return Promise.resolve(this.codes.get(address.toLowerCase()));
  }
  simulate(_call: Call, gasFees: GasFees) {
    this.simulatedWith.push(gasFees);
    return this.revert === null
      ? Promise.resolve()
      : Promise.reject(new SimulationError(this.revert));
  }
  estimateGas(_call: Call, gasFees: GasFees) {
    this.simulatedWith.push(gasFees);
    return Promise.resolve(this.gas);
  }
  fees() {
    return Promise.resolve(this.feeQuote);
  }
  balance() {
    return Promise.resolve(this.wallet);
  }
  send(call: Call, gas: bigint, fees: { maxFeePerGas: bigint }): Promise<Hex> {
    this.sent.push({ call, gas, maxFeePerGas: fees.maxFeePerGas });
    const hash: Hex = `0x${this.sent.length.toString(16).padStart(64, '0')}`;
    return Promise.resolve(hash);
  }
  async waitForReceipt() {
    await this.receiptGate;
    if (this.receipt instanceof Error) throw this.receipt;
    return this.receipt;
  }
  mine() {
    this.release?.();
  }
}
