import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';

/** Limits of docs/api.md. A real request is about 6 KB. */
export const MAX_BODY_BYTES = 32 * 1024;
export const PROOF_BYTES = 512;
export const MAX_CIPHERTEXT_BYTES = 1024;

const UINT256_MAX = (1n << 256n) - 1n;
const INT256_MIN = -(1n << 255n);
const INT256_MAX = (1n << 255n) - 1n;

/** Pool.Transaction */
export interface PoolTransaction {
  proof: Hex;
  root: bigint;
  nullifiers: readonly [bigint, bigint, bigint];
  commitments: readonly [bigint, bigint, bigint];
}

/** Pool.ExtData */
export interface ExtData {
  recipient: Address;
  relayer: Address;
  extAmount: bigint;
  relayerFee: bigint;
  refund: bigint;
  moorFee: bigint;
  feeLaneMoorFee: bigint;
  deadline: bigint;
  token: Address;
  ciphertextHashes: readonly [Hex, Hex, Hex];
}

/** The body of POST /v1/relay once checked: the chain, the pool, and the three arguments of Pool.transact. */
export interface RelayRequest {
  chainId: number;
  pool: Address;
  transaction: PoolTransaction;
  extData: ExtData;
  ciphertexts: readonly [Hex, Hex, Hex];
}

export class ValidationError extends Error {
  override name = 'ValidationError';
}

type Json = Record<string, unknown>;

/**
 * Checks the shape of a relay request field by field and refuses anything extra, so nothing unexpected reaches the
 * chain call. Numbers are decimal strings (JSON numbers lose precision past 2^53), byte strings are 0x hex.
 */
export function parseRelayRequest(input: unknown): RelayRequest {
  const body = object(input, 'body', ['chainId', 'pool', 'transaction', 'extData', 'ciphertexts']);
  const chainId = body.chainId;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new ValidationError('chainId must be a positive integer');
  }
  const txn = object(body.transaction, 'transaction', [
    'proof',
    'root',
    'nullifiers',
    'commitments',
  ]);
  const ext = object(body.extData, 'extData', [
    'recipient',
    'relayer',
    'extAmount',
    'relayerFee',
    'refund',
    'moorFee',
    'feeLaneMoorFee',
    'deadline',
    'token',
    'ciphertextHashes',
  ]);
  return {
    chainId,
    pool: address(body.pool, 'pool'),
    transaction: {
      proof: bytes(txn.proof, 'transaction.proof', PROOF_BYTES, PROOF_BYTES),
      root: uint(txn.root, 'transaction.root'),
      nullifiers: triple(txn.nullifiers, 'transaction.nullifiers', uint),
      commitments: triple(txn.commitments, 'transaction.commitments', uint),
    },
    extData: {
      recipient: address(ext.recipient, 'extData.recipient'),
      relayer: address(ext.relayer, 'extData.relayer'),
      extAmount: int(ext.extAmount, 'extData.extAmount'),
      relayerFee: uint(ext.relayerFee, 'extData.relayerFee'),
      refund: uint(ext.refund, 'extData.refund'),
      moorFee: uint(ext.moorFee, 'extData.moorFee'),
      feeLaneMoorFee: uint(ext.feeLaneMoorFee, 'extData.feeLaneMoorFee'),
      deadline: uint(ext.deadline, 'extData.deadline'),
      token: address(ext.token, 'extData.token'),
      ciphertextHashes: triple(ext.ciphertextHashes, 'extData.ciphertextHashes', (v, name) =>
        bytes(v, name, 32, 32),
      ),
    },
    ciphertexts: triple(body.ciphertexts, 'ciphertexts', (v, name) =>
      bytes(v, name, 1, MAX_CIPHERTEXT_BYTES),
    ),
  };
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
  if (!Array.isArray(value) || value.length !== 3) {
    throw new ValidationError(`${name} must be an array of three`);
  }
  return [item(value[0], `${name}[0]`), item(value[1], `${name}[1]`), item(value[2], `${name}[2]`)];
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
