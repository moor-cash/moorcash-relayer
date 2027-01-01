import { moorAccountsAbi } from '@moor/contracts';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
} from 'viem';
import type { Address, Hex } from 'viem';

/** Limits of docs/api.md. A real request is about 6 KB, a swap a little more. */
export const MAX_BODY_BYTES = 32 * 1024;
export const PROOF_BYTES = 512;
export const MAX_CIPHERTEXT_BYTES = 1024;
/** A swap route: a plain v3 path is tens of bytes, a route of encoded calls a few kilobytes. The chain checks it. */
export const MAX_PATH_BYTES = 8 * 1024;
/** A signed order of a one-time account: the calls of a bridge are a few kilobytes at most. */
export const MAX_RUN_BYTES = 12 * 1024;
/** Outputs of a proof: four main outputs and the fee output (ADR-0030 P3). */
export const OUTPUTS = 5;
const ZERO_WORD = `0x${'00'.repeat(32)}` as const;

const UINT256_MAX = (1n << 256n) - 1n;
const INT256_MIN = -(1n << 255n);
const INT256_MAX = (1n << 255n) - 1n;

/** Pool.Transaction */
export interface PoolTransaction {
  proof: Hex;
  root: bigint;
  nullifiers: readonly [bigint, bigint, bigint];
  commitments: Five<bigint>;
  /** Root of the association set the proof used, 0 for none (ADR-0034). The relayer never judges it. */
  assocRoot: bigint;
}

type Five<T> = readonly [T, T, T, T, T];

/** Pool.ExtData */
export interface ExtData {
  recipient: Address;
  relayer: Address;
  extAmount: bigint;
  relayerFee: bigint;
  refund: bigint;
  moorFee: bigint;
  deadline: bigint;
  token: Address;
  ciphertextHashes: Five<Hex>;
  /** keccak256(abi.encode(SwapData)) on a swap, zero otherwise. */
  swapDataHash: Hex;
}

/** Pool.SwapData */
export interface SwapData {
  tokenOut: Address;
  minOut: bigint;
  path: Hex;
  surplusP: bigint;
  surplusCiphertextHash: Hex;
}

/** FeeForwarder.Terms: who gets a withdrawal and what its relayer is paid out of it (ADR-0049). */
export interface FeeTerms {
  /** The zero address when everything withdrawn is the fee. */
  recipient: Address;
  token: Address;
  /** The least native coin the forwarder pays the relayer, in wei. */
  fee: bigint;
  /** How much of `token` is sold for the fee; 0 for the native and the wrapped native coin. */
  sold: bigint;
  path: Hex;
  salt: Hex;
}

/** MoorSolanaOrders.Terms: a withdrawal that ends as a token in a Solana wallet (ADR-0058). */
export interface SolanaOrderTerms {
  token: Address;
  /** The least native coin the contract pays the relayer, in wei. */
  fee: bigint;
  maxBridgeFee: bigint;
  /** The most the bridge may keep of the amount, in hundredths of a per cent. */
  maxBridgeBps: bigint;
  /** How much of `token` is sold for both fees; 0 for the native and the wrapped native coin. */
  soldForNative: bigint;
  nativePath: Hex;
  stablePath: Hex;
  minStable: bigint;
  takeToken: Hex;
  minTake: bigint;
  receiver: Hex;
  orderKey: Hex;
  refundKey: Address;
  deadline: bigint;
  salt: Hex;
}

/**
 * The body of POST /v1/relay once checked: the chain, the pool, and the arguments of Pool.transact, or of Pool.swap
 * when `swap` is present. `terms` comes with a transaction that pays its relayer out of the amount it withdraws.
 */
export interface RelayRequest {
  chainId: number;
  pool: Address;
  transaction: PoolTransaction;
  extData: ExtData;
  ciphertexts: Five<Hex>;
  swap?: { data: SwapData; surplusCiphertext: Hex };
  terms?: FeeTerms;
  /** Comes with a withdrawal that `contract` turns into an order for a token on Solana. */
  solanaOrder?: { contract: Address; terms: SolanaOrderTerms };
  /** Comes with a withdrawal into a one-time account: the order that sends the money on, in the same transaction. */
  run?: AccountRun;
}

/** A call of MoorAccounts.run (ADR-0072), with what this relayer looks at of the order in it. */
export interface AccountRun {
  contract: Address;
  data: Hex;
  key: Address;
  /** Native coin the account pays `feeTo` once everything else has worked. */
  fee: bigint;
  feeTo: Address;
  deadline: bigint;
}

/** An order of a one-time account on its own: its money is there already. */
export interface RunRequest {
  chainId: number;
  run: AccountRun;
}

/** The same for money that is still on its way: it goes out by itself once `amount` of `token` is at the account. */
export interface WaitingRequest extends RunRequest {
  waitsFor: {
    /** The job of the transaction that sent the money. */
    job: string;
    /** The chain it left, when that is not one of this relayer's. */
    from?: number;
    /** The zero address is the native coin. */
    token: Address;
    amount: bigint;
  };
}

const SWAP_DATA_TYPE = [
  {
    type: 'tuple',
    components: [
      { name: 'tokenOut', type: 'address' },
      { name: 'minOut', type: 'uint128' },
      { name: 'path', type: 'bytes' },
      { name: 'surplusP', type: 'uint256' },
      { name: 'surplusCiphertextHash', type: 'bytes32' },
    ],
  },
] as const;

/** keccak256(abi.encode(SwapData)), as Pool.swap checks it against ExtData.swapDataHash. */
export function swapDataHash(data: SwapData): Hex {
  return keccak256(encodeAbiParameters(SWAP_DATA_TYPE, [data]));
}

export class ValidationError extends Error {
  override name = 'ValidationError';
}

type Json = Record<string, unknown>;

/**
 * Checks the shape of a relay request field by field and refuses anything extra, so nothing unexpected reaches the
 * chain call. Numbers are decimal strings (JSON numbers lose precision past 2^53), byte strings are 0x hex.
 */
export function parseRelayRequest(input: unknown): RelayRequest | RunRequest | WaitingRequest {
  if (has(input, 'run') && !has(input, 'transaction')) {
    const waits = has(input, 'waitsFor');
    const body = object(input, 'body', ['chainId', 'run', ...(waits ? ['waitsFor'] : [])]);
    const request = { chainId: chainIdOf(body), run: accountRun(body.run) };
    return waits ? { ...request, waitsFor: waitsFor(body.waitsFor) } : request;
  }
  const isSwap = has(input, 'swapData');
  const hasOrder = !isSwap && has(input, 'solanaOrder');
  const hasRun = !isSwap && !hasOrder && has(input, 'run');
  const hasTerms = !isSwap && !hasOrder && !hasRun && has(input, 'terms');
  const body = object(input, 'body', [
    'chainId',
    'pool',
    'transaction',
    'extData',
    'ciphertexts',
    ...(isSwap ? ['swapData', 'surplusCiphertext'] : []),
    ...(hasTerms ? ['terms'] : []),
    ...(hasOrder ? ['solanaOrder'] : []),
    ...(hasRun ? ['run'] : []),
  ]);
  const txn = object(body.transaction, 'transaction', [
    'proof',
    'root',
    'nullifiers',
    'commitments',
    'assocRoot',
  ]);
  const ext = object(body.extData, 'extData', [
    'recipient',
    'relayer',
    'extAmount',
    'relayerFee',
    'refund',
    'moorFee',
    'deadline',
    'token',
    'ciphertextHashes',
    'swapDataHash',
  ]);
  const request: RelayRequest = {
    chainId: chainIdOf(body),
    pool: address(body.pool, 'pool'),
    transaction: {
      proof: bytes(txn.proof, 'transaction.proof', PROOF_BYTES, PROOF_BYTES),
      root: uint(txn.root, 'transaction.root'),
      nullifiers: triple(txn.nullifiers, 'transaction.nullifiers', uint),
      commitments: five(txn.commitments, 'transaction.commitments', uint),
      assocRoot: uint(txn.assocRoot, 'transaction.assocRoot'),
    },
    extData: {
      recipient: address(ext.recipient, 'extData.recipient'),
      relayer: address(ext.relayer, 'extData.relayer'),
      extAmount: int(ext.extAmount, 'extData.extAmount'),
      relayerFee: uint(ext.relayerFee, 'extData.relayerFee'),
      refund: uint(ext.refund, 'extData.refund'),
      moorFee: uint(ext.moorFee, 'extData.moorFee'),
      deadline: uint(ext.deadline, 'extData.deadline'),
      token: address(ext.token, 'extData.token'),
      ciphertextHashes: five(ext.ciphertextHashes, 'extData.ciphertextHashes', (v, name) =>
        bytes(v, name, 32, 32),
      ),
      swapDataHash: bytes(ext.swapDataHash, 'extData.swapDataHash', 32, 32),
    },
    ciphertexts: five(body.ciphertexts, 'ciphertexts', (v, name) =>
      bytes(v, name, 1, MAX_CIPHERTEXT_BYTES),
    ),
  };
  if (!isSwap) {
    if (request.extData.swapDataHash !== ZERO_WORD) {
      throw new ValidationError('extData.swapDataHash must be zero without swapData');
    }
    if (hasTerms) return { ...request, terms: feeTerms(body.terms) };
    if (!hasOrder && !hasRun) return request;
    if (request.extData.relayerFee !== 0n) {
      throw new ValidationError(
        `extData.relayerFee must be zero with ${hasOrder ? 'solanaOrder' : 'run'}`,
      );
    }
    if (hasRun) return { ...request, run: accountRun(body.run) };
    return { ...request, solanaOrder: solanaOrder(body.solanaOrder) };
  }
  const swap = object(body.swapData, 'swapData', [
    'tokenOut',
    'minOut',
    'path',
    'surplusP',
    'surplusCiphertextHash',
  ]);
  const data: SwapData = {
    tokenOut: address(swap.tokenOut, 'swapData.tokenOut'),
    minOut: uint(swap.minOut, 'swapData.minOut'),
    path: bytes(swap.path, 'swapData.path', 43, MAX_PATH_BYTES),
    surplusP: uint(swap.surplusP, 'swapData.surplusP'),
    surplusCiphertextHash: bytes(
      swap.surplusCiphertextHash,
      'swapData.surplusCiphertextHash',
      32,
      32,
    ),
  };
  if (data.minOut >= 1n << 128n)
    throw new ValidationError('swapData.minOut does not fit in uint128');
  if (swapDataHash(data) !== request.extData.swapDataHash) {
    throw new ValidationError('extData.swapDataHash does not match swapData');
  }
  return {
    ...request,
    swap: {
      data,
      surplusCiphertext: bytes(
        body.surplusCiphertext,
        'surplusCiphertext',
        1,
        MAX_CIPHERTEXT_BYTES,
      ),
    },
  };
}

function feeTerms(value: unknown): FeeTerms {
  const terms = object(value, 'terms', ['recipient', 'token', 'fee', 'sold', 'path', 'salt']);
  return {
    recipient: address(terms.recipient, 'terms.recipient'),
    token: address(terms.token, 'terms.token'),
    fee: uint(terms.fee, 'terms.fee'),
    sold: uint(terms.sold, 'terms.sold'),
    path: bytes(terms.path, 'terms.path', 0, MAX_PATH_BYTES),
    salt: bytes(terms.salt, 'terms.salt', 32, 32),
  };
}

function solanaOrder(value: unknown): NonNullable<RelayRequest['solanaOrder']> {
  const order = object(value, 'solanaOrder', ['contract', 'terms']);
  const at = 'solanaOrder.terms';
  const terms = object(order.terms, at, [
    'token',
    'fee',
    'maxBridgeFee',
    'maxBridgeBps',
    'soldForNative',
    'nativePath',
    'stablePath',
    'minStable',
    'takeToken',
    'minTake',
    'receiver',
    'orderKey',
    'refundKey',
    'deadline',
    'salt',
  ]);
  const word = (key: 'takeToken' | 'receiver' | 'orderKey' | 'salt') =>
    bytes(terms[key], `${at}.${key}`, 32, 32);
  return {
    contract: address(order.contract, 'solanaOrder.contract'),
    terms: {
      token: address(terms.token, `${at}.token`),
      fee: uint(terms.fee, `${at}.fee`),
      maxBridgeFee: uint(terms.maxBridgeFee, `${at}.maxBridgeFee`),
      maxBridgeBps: uint(terms.maxBridgeBps, `${at}.maxBridgeBps`),
      soldForNative: uint(terms.soldForNative, `${at}.soldForNative`),
      nativePath: bytes(terms.nativePath, `${at}.nativePath`, 0, MAX_PATH_BYTES),
      stablePath: bytes(terms.stablePath, `${at}.stablePath`, 0, MAX_PATH_BYTES),
      minStable: uint(terms.minStable, `${at}.minStable`),
      takeToken: word('takeToken'),
      minTake: uint(terms.minTake, `${at}.minTake`),
      receiver: word('receiver'),
      orderKey: word('orderKey'),
      refundKey: address(terms.refundKey, `${at}.refundKey`),
      deadline: uint(terms.deadline, `${at}.deadline`),
      salt: word('salt'),
    },
  };
}

function chainIdOf({ chainId }: Json): number {
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new ValidationError('chainId must be a positive integer');
  }
  return chainId;
}

/** Reads the order out of the call. The call has to be exactly what the order encodes to, so it has only one form. */
function accountRun(value: unknown): AccountRun {
  const run = object(value, 'run', ['contract', 'data']);
  const contract = address(run.contract, 'run.contract');
  const data = bytes(run.data, 'run.data', 4, MAX_RUN_BYTES);
  try {
    const call = decodeFunctionData({ abi: moorAccountsAbi, data });
    if (
      call.functionName === 'run' &&
      encodeFunctionData({ abi: moorAccountsAbi, ...call }) === data
    ) {
      const { key, fee, feeTo, deadline } = call.args[0];
      return { contract, data, key, fee, feeTo, deadline };
    }
  } catch {
    // Said below, as for a call of anything else.
  }
  throw new ValidationError('run.data must be a call of MoorAccounts.run');
}

function waitsFor(value: unknown): WaitingRequest['waitsFor'] {
  const isElsewhere = has(value, 'from');
  const fields = ['job', 'token', 'amount', ...(isElsewhere ? ['from'] : [])];
  const { job, token, amount, from } = object(value, 'waitsFor', fields);
  if (isElsewhere && !(Number.isSafeInteger(from) && Number(from) > 0))
    throw new ValidationError('waitsFor.from must be a chain id');
  if (typeof job !== 'string' || !/^[0-9a-f]{32}$/.test(job))
    throw new ValidationError('waitsFor.job must be the id of a job');
  const least = uint(amount, 'waitsFor.amount');
  if (least === 0n) throw new ValidationError('waitsFor.amount must not be zero');
  return {
    ...{ job, token: address(token, 'waitsFor.token'), amount: least },
    ...(isElsewhere && { from: Number(from) }),
  };
}

function has(value: unknown, key: string): boolean {
  return typeof value === 'object' && value !== null && key in value;
}

function object(value: unknown, name: string, keys: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${name} must be an object`);
  }
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra !== undefined) throw new ValidationError(`${name} has an unknown field`);
  for (const key of keys) {
    if (!(key in value)) throw new ValidationError(`${name}.${key} is missing`);
  }
  return value as Json;
}

function triple<T>(
  value: unknown,
  name: string,
  item: (v: unknown, name: string) => T,
): readonly [T, T, T] {
  return list(value, name, 3, 'three', item) as unknown as readonly [T, T, T];
}

function five<T>(value: unknown, name: string, item: (v: unknown, name: string) => T): Five<T> {
  return list(value, name, OUTPUTS, 'five', item) as unknown as Five<T>;
}

function list<T>(
  value: unknown,
  name: string,
  length: number,
  word: string,
  item: (v: unknown, name: string) => T,
): T[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new ValidationError(`${name} must be an array of ${word}`);
  }
  return value.map((v, i) => item(v, `${name}[${i}]`));
}

function uint(value: unknown, name: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new ValidationError(`${name} must be an unsigned decimal string`);
  }
  const n = BigInt(value);
  if (n > UINT256_MAX) throw new ValidationError(`${name} does not fit in uint256`);
  return n;
}

function int(value: unknown, name: string): bigint {
  if (typeof value !== 'string' || !/^(0|-?[1-9]\d{0,77})$/.test(value)) {
    throw new ValidationError(`${name} must be a signed decimal string`);
  }
  const n = BigInt(value);
  if (n < INT256_MIN || n > INT256_MAX) throw new ValidationError(`${name} does not fit in int256`);
  return n;
}

function address(value: unknown, name: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
    throw new ValidationError(`${name} must be a 0x address`);
  }
  return getAddress(value);
}

function bytes(value: unknown, name: string, min: number, max: number): Hex {
  if (typeof value !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(value)) {
    throw new ValidationError(`${name} must be 0x hex bytes`);
  }
  const length = (value.length - 2) / 2;
  if (length < min || length > max) {
    throw new ValidationError(
      min === max ? `${name} must be ${min} bytes` : `${name} must be ${min} to ${max} bytes`,
    );
  }
  return value.toLowerCase() as Hex;
}
