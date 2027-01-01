import { getAddress, keccak256, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { Call, ChainBackend, FeeQuote, GasFees, Receipt, Simulated } from '../src/chain';
import { SimulationError } from '../src/chain';
import type { HeldAsk } from '../src/held';
import { swapDataHash } from '../src/validate';
import type { ChainConfig } from '../src/config';
import type { Relayer } from '../src/relayer';
import { Sealing } from '../src/sealing';
import type { SealingOptions } from '../src/sealing';

export const CHAIN_ID = 31337;
export const POOL = getAddress('0x00000000000000000000000000000000000000aa');
export const RELAYER = getAddress('0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc');
export const FEE = 3_000_000_000_000_000n;
export const GWEI = 1_000_000_000n;

export const chainConfig: ChainConfig = {
  chainId: CHAIN_ID,
  rpcUrls: ['http://127.0.0.1:1'],
  pools: [POOL],
  router: null,
  solanaOrders: null,
  accounts: null,
  fee: FEE,
  minFee: FEE,
  maxFee: FEE,
  maxGasPrice: 50n * GWEI,
  minBalance: 0n,
  swapMarginBps: 10,
  list: null,
};

/** Keys sealed requests are made for, published under an address of its own. */
export function testSealing(relayer: Relayer, options: Partial<SealingOptions> = {}): Sealing {
  return new Sealing({
    signer: privateKeyToAccount(generatePrivateKey()),
    fees: () => relayer.feeDocument().fees,
    forwards: false,
    ...options,
  });
}

const ciphertexts = [1, 2, 3, 4, 5].map((i) => `0x${i.toString(16).padStart(2, '0').repeat(316)}`);
export const ZERO_WORD = `0x${'00'.repeat(32)}`;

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
      commitments: ['21', '22', '23', '24', '25'],
      assocRoot: '0',
    },
    extData: {
      recipient: zeroAddress,
      relayer: zeroAddress,
      extAmount: '0',
      relayerFee: FEE.toString(),
      refund: '0',
      moorFee: '0',
      deadline: '2000000000',
      token: zeroAddress,
      ciphertextHashes: ciphertexts.map((c) => keccak256(c as Hex)),
      swapDataHash: ZERO_WORD,
      ...overrides,
    },
    ciphertexts: [...ciphertexts],
  };
}

export const TOKEN_IN = getAddress('0x00000000000000000000000000000000000000c1');
export const TOKEN_OUT = getAddress('0x00000000000000000000000000000000000000c2');

/** A well-formed relay body for a Private Swap of TOKEN_IN into TOKEN_OUT; `swapOverrides` replace swapData fields. */
export function swapRelayBody(
  swapOverrides: Record<string, unknown> = {},
  nullifiers: string[] = ['31', '32', '33'],
) {
  const surplusCiphertext: Hex = `0x${'0f'.repeat(316)}`;
  const swapData = {
    tokenOut: TOKEN_OUT,
    minOut: '1000',
    path: `0x${TOKEN_IN.slice(2)}000bb8${TOKEN_OUT.slice(2)}`.toLowerCase() as Hex,
    surplusP: '12345',
    surplusCiphertextHash: keccak256(surplusCiphertext),
    ...swapOverrides,
  };
  const hash = swapDataHash({
    tokenOut: swapData.tokenOut,
    minOut: BigInt(swapData.minOut),
    path: swapData.path,
    surplusP: BigInt(swapData.surplusP),
    surplusCiphertextHash: swapData.surplusCiphertextHash,
  });
  return {
    ...relayBody(
      { extAmount: '-998', moorFee: '2', token: TOKEN_IN, swapDataHash: hash },
      nullifiers,
    ),
    swapData,
    surplusCiphertext,
  };
}

export const ONE_TIME = getAddress('0x00000000000000000000000000000000000000d1');
export const RECIPIENT = getAddress('0x00000000000000000000000000000000000000d2');
export const ROUTER = getAddress('0x00000000000000000000000000000000000000bb');

/** A withdrawal of TOKEN_IN to a one-time address, which sells 40 of it for the relayer's fee; no fee-lane fee. */
export function termsRelayBody(
  terms: Record<string, unknown> = {},
  extData: Record<string, unknown> = {},
  nullifiers: string[] = ['61', '62', '63'],
) {
  return {
    ...relayBody(
      {
        extAmount: '-1000',
        relayerFee: '0',
        recipient: ONE_TIME,
        token: TOKEN_IN,
        ...extData,
      },
      nullifiers,
    ),
    terms: {
      recipient: RECIPIENT,
      token: TOKEN_IN,
      fee: FEE.toString(),
      sold: '40',
      path: `0x${TOKEN_IN.slice(2)}000bb8${TOKEN_OUT.slice(2)}`.toLowerCase(),
      salt: `0x${'5a'.repeat(32)}`,
      ...terms,
    },
  };
}

export const ORDERS = getAddress('0x00000000000000000000000000000000000000bc');

/** A withdrawal of TOKEN_IN that becomes an order for a token on Solana, 40 of it sold for both fees. */
export function solanaOrderBody(
  terms: Record<string, unknown> = {},
  nullifiers: string[] = ['71', '72', '73'],
) {
  const { terms: _terms, ...body } = termsRelayBody({}, {}, nullifiers);
  const word = (byte: string) => `0x${byte.repeat(32)}`;
  return {
    ...body,
    solanaOrder: {
      contract: ORDERS,
      terms: {
        token: TOKEN_IN,
        fee: FEE.toString(),
        maxBridgeFee: '1000',
        maxBridgeBps: '4',
        soldForNative: '40',
        nativePath: `0x${TOKEN_IN.slice(2)}000bb8${TOKEN_OUT.slice(2)}`.toLowerCase(),
        stablePath: `0x${TOKEN_IN.slice(2)}0001f4${RECIPIENT.slice(2)}`.toLowerCase(),
        minStable: '1000',
        takeToken: word('00'),
        minTake: '5000',
        receiver: word('5b'),
        orderKey: word('5c'),
        refundKey: RECIPIENT,
        deadline: '1900000600',
        salt: word('5d'),
        ...terms,
      },
    },
  };
}

/** A chain that answers from fields the test sets. */
export class FakeChain implements ChainBackend {
  readonly chainId = CHAIN_ID;
  readonly relayerAddress: Address = RELAYER;
  timestamp = 1_900_000_000n;
  revert: string | undefined | null = null;
  gas = 600_000n;
  /** The swap output a simulation reports; swapRelayBody's minOut is 1000. */
  swapOut: bigint | undefined = 1_100n;
  /** The fee a simulation reports the relay router would pay. */
  routerFee: bigint | undefined;
  /** The stake a relay burns for its fee, in basis points of it. */
  burnBps = 0n;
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
  private readonly holdings = new Map<string, bigint>();
  /** The calls a simulation does not let pass. */
  refuses: (call: Call) => boolean = () => false;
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
  holds(owner: Address, token: Address, amount: bigint) {
    this.holdings.set(`${owner}:${token}`, amount);
  }
  /** How many accounts each question was about. */
  readonly heldAsked: number[] = [];
  /** Tokens that never say who has what. */
  readonly mute = new Set<Address>();
  /** What a question waits for, when its node is slow. */
  slow: Promise<void> | undefined;
  async held(asks: readonly HeldAsk[]) {
    this.heldAsked.push(asks.length);
    await this.slow;
    return asks.map(({ owner, token }) =>
      this.mute.has(token) ? null : (this.holdings.get(`${owner}:${token}`) ?? 0n),
    );
  }
  simulate(call: Call, gasFees: GasFees) {
    this.simulatedWith.push(gasFees);
    const why = this.refuses(call) ? 'BelowMinimum' : this.revert;
    return why === null ? Promise.resolve() : Promise.reject(new SimulationError(why));
  }
  async simulateTrade(call: Call, gasFees: GasFees): Promise<Simulated> {
    await this.simulate(call, gasFees);
    return { amountOut: this.swapOut, relayerFee: this.routerFee };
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
  burnOf(_router: Address, fee: bigint) {
    return Promise.resolve((fee * this.burnBps) / 10_000n);
  }
  burnShare() {
    return Promise.resolve(Number(this.burnBps));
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
