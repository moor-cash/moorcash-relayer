import { createHash } from 'node:crypto';

import { blake2b } from '@noble/hashes/blake2';
import {
  concat,
  encodeAbiParameters,
  numberToHex,
  padHex,
  parseAbiParameters,
  toEventHash,
} from 'viem';
import type { Hex } from 'viem';

/**
 * A made-up log with every kind of row the short list has (ADR-0071). The server's builder and the relayer's each have to
 * make the list with this digest of it. The same file is in both repositories.
 */
export const VECTOR = {
  pool: `0x${'11'.repeat(20)}`,
  forwarder: `0x${'22'.repeat(20)}`,
  firstBlock: 1_000,
  transactions: 3_500,
  groups: 17,
  digest: '0xcf1aab11d965ea76c594e1995f9bc1732f0f5b0ba3fe75fcbbdae1c65718c4bf',
} as const;

export interface VectorLog {
  address: Hex;
  topics: [Hex, ...Hex[]];
  data: Hex;
  blockNumber: Hex;
  logIndex: Hex;
  transactionHash: Hex;
}

const CIPHERTEXT_BYTES = 348;
const MARKS_AT = 236;
const MARK_KIND_AT = 264;

const SPENT = toEventHash('NullifierSpent(uint256)');
const COMMITTED = toEventHash('NoteCommitted(uint256,uint256,bytes)');
const SURPLUS = toEventHash('SurplusNoteCommitted(uint256,uint256,uint256,uint256,bytes)');
const SWAPPED = toEventHash('SwapExecuted(address,address,uint256,uint256,uint256,uint256)');
const CLAIMED = toEventHash('Claimed(address,address,address,uint256)');
const NOTE = parseAbiParameters('uint256, bytes');
const SURPLUS_NOTE = parseAbiParameters('uint256, uint256, uint256, bytes');

const word = (n: number) => numberToHex(n, { size: 32 });
const words = (...all: number[]) => concat(all.map(word));

/** Bytes that look random and are the same each time. */
function noise(name: string, length: number): Buffer {
  const parts = Array.from({ length: Math.ceil(length / 32) }, (_, i) =>
    createHash('sha256').update(`${name} ${i}`).digest(),
  );
  return Buffer.concat(parts).subarray(0, length);
}

/** Puts a kind of marks into the last of five ciphertexts, and the checksum that ties them to the first nullifier. */
function mark(nullifier: Buffer, ciphertexts: readonly Buffer[], kind: number) {
  const last = ciphertexts[4]!;
  last[MARK_KIND_AT] = kind;
  const sum = blake2b(
    Buffer.concat([
      Buffer.from(nullifier).reverse(),
      ciphertexts[0]!.subarray(0, 32),
      last.subarray(MARKS_AT + 8),
    ]),
    { dkLen: 8, personalization: new TextEncoder().encode('MOOR_v1_MarkSum_') },
  );
  last.set(sum, MARKS_AT);
}

export function vectorLogs(): VectorLog[] {
  const logs: VectorLog[] = [];
  let [leaf, index] = [0, 0];
  for (let i = 0; i < VECTOR.transactions; i++) {
    // Every fifth shares its block with the one before.
    const block = VECTOR.firstBlock + 2 * (i % 5 === 4 ? i - 1 : i);
    if (i % 5 !== 4) index = 0;
    const transactionHash: Hex = `0x${noise(`hash ${i}`, 32).toString('hex')}`;
    const put = (address: Hex, topics: VectorLog['topics'], data: Hex = '0x') =>
      logs.push({
        ...{ address, topics, data, transactionHash },
        blockNumber: numberToHex(block),
        logIndex: numberToHex(index++),
      });
    if (i % 9 === 0) {
      const account: Hex = `0x${noise(`account ${i}`, 20).toString('hex')}`;
      put(VECTOR.forwarder, [CLAIMED, padHex(account), word(7)], words(1, 2));
    }

    const nullifiers = [0, 1, 2].map((n) => noise(`nullifier ${i} ${n}`, 32));
    for (const nullifier of nullifiers) nullifier[0]! &= 0x0f;
    for (const nullifier of nullifiers) put(VECTOR.pool, [SPENT, `0x${nullifier.toString('hex')}`]);

    // One in eleven has a ciphertext of another length, one in thirteen marks of a kind yet to come, and so on.
    const ciphertexts = [0, 1, 2, 3, 4].map((n) => noise(`note ${i} ${n}`, CIPHERTEXT_BYTES));
    const kind = i % 13 === 0 ? 3 : i % 4;
    if (i % 4 !== 3 || i % 13 === 0) mark(nullifiers[0]!, ciphertexts, kind);
    if (i % 11 === 0) ciphertexts[i % 5] = noise(`short ${i}`, 90);
    const isSwap = i % 7 === 0;
    if (isSwap) put(VECTOR.pool, [SWAPPED, word(1), word(2)], words(3, 4, 2, 0));
    for (const [n, ciphertext] of ciphertexts.entries()) {
      const note = [BigInt(1_000 * i + n), `0x${ciphertext.toString('hex')}`] as const;
      put(VECTOR.pool, [COMMITTED, word(leaf++)], encodeAbiParameters(NOTE, note));
    }
    if (isSwap) {
      const last: Hex = `0x${noise(`surplus ${i}`, CIPHERTEXT_BYTES).toString('hex')}`;
      const note = [BigInt(i), 5n, 6n, last] as const;
      put(VECTOR.pool, [SURPLUS, word(leaf++)], encodeAbiParameters(SURPLUS_NOTE, note));
    }
  }
  return logs;
}
