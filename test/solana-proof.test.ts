import { existsSync, readFileSync } from 'node:fs';

import { solanaChain, tokenAssetId } from '@moor/shielded';
import { decodePayload, fromBase58, keyBytes } from '@moor/shielded/solana';
import type { DecodedPayload } from '@moor/shielded/solana';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToBigInt, concatBytes, numberToBytes, toBytes, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import { proofCheck } from '../src/solana/proof';
import samples from './fixtures/solana.json';
import { RECIPIENT, keyOf, sample, sampleSwap } from './solana-node';
import type { Sample } from './solana-node';

/** What the program keeps about the pool of the samples, worked out as `initialize` does. */
const chain = solanaChain(samples.chainId);
const pool = {
  chainId: chain.chainId,
  domain: bytesToBigInt(
    sha256(
      concatBytes([
        toBytes('MOOR/v1/domain'),
        Uint8Array.of(chain.chainFamily),
        numberToBytes(chain.chainId, { size: 32 }),
        keyBytes(fromBase58(samples.pool)),
      ]),
    ).subarray(1),
  ),
  feeAsset: tokenAssetId(chain, zeroAddress),
};
const checkFor = proofCheck(pool);
/** The one the samples were proved for. */
const RELAYER = keyOf('relayer').address;
const check = (payload: DecodedPayload, route: Parameters<typeof checkFor>[1]) =>
  checkFor(payload, route, RELAYER);
const swap = sampleSwap();
const swapRoute = swap.accounts;

describe('the proof check', () => {
  it.each<Sample>([
    'deposit-sol',
    'withdraw-sol-fee-lane',
    'withdraw-usdc-fee-from-amount',
    'send-usdc-fee-lane',
  ])('takes the real proof of %s', async (name) => {
    expect(await check(decodePayload(sample(name)), [])).toBe(true);
  });

  it('takes the real proof of a swap', async () => {
    expect(await check(decodePayload(swap.payload), swapRoute)).toBe(true);
  });

  it.each<[string, Partial<DecodedPayload>]>([
    ['a higher fee', { relayerFee: 90_000_000n }],
    ['another recipient', { recipient: RECIPIENT }],
    ['another root', { root: 5n }],
    ['a root that is no element of the field', { root: 2n ** 256n - 1n }],
    ['a proof of nothing', { proof: new Uint8Array(192).fill(1) }],
    ['the proof of another payment', { proof: decodePayload(sample('deposit-sol')).proof }],
  ])('refuses a swap with %s', async (_what, terms) => {
    expect(await check({ ...decodePayload(swap.payload), ...terms }, swapRoute)).toBe(false);
  });

  it('refuses a payment made for another relayer, and one that no longer says so', async () => {
    const payment = decodePayload(sample('withdraw-sol-fee-lane'));
    expect(payment.bound).toBe(true);
    expect(await checkFor(payment, [], keyOf('another relayer').address)).toBe(false);
    expect(await check({ ...payment, bound: false }, [])).toBe(false);
    const deposit = decodePayload(sample('deposit-sol'));
    expect(await checkFor(deposit, [], keyOf('anybody').address), 'names nobody').toBe(true);
  });

  it('refuses a swap whose route goes somewhere else', async () => {
    const route = swapRoute.with(3, { address: RECIPIENT, writable: true });
    expect(await check(decodePayload(swap.payload), route)).toBe(false);
  });

  it('goes on after a proof that breaks it', async () => {
    const broken = { ...decodePayload(swap.payload), ciphertexts: undefined as unknown as [] };
    const [first, second] = [
      check(broken, swapRoute),
      check(decodePayload(swap.payload), swapRoute),
    ];
    await expect(first).rejects.toThrow();
    expect(await second).toBe(true);
  });

  const theirs = new URL('../../mc-solana/solana/vk_bls12381_20.bin', import.meta.url);
  it.skipIf(!existsSync(theirs))('holds the key of the program', () => {
    const ours = new URL('../src/solana/vk_bls12381_20.bin', import.meta.url);
    expect(readFileSync(ours).equals(readFileSync(theirs))).toBe(true);
  });
});
