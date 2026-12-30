import { createHash } from 'node:crypto';

import { blake2b } from '@noble/hashes/blake2';
import type { Hex } from 'viem';

/**
 * The short list of a pool: a few bytes for each transaction, from which a wallet can tell the ones that are its own. A
 * server hands it out, and this relayer makes the same list with code of its own and signs for it, so that no one party
 * can leave a payment out of what wallets see.
 *
 * It is cut into groups of 1,024 leaves of the pool's tree. A group is
 *
 *   first block 8 || last block 8 || leading leaves 1 || rows 2 || contents 32 || the rows
 *
 * with numbers little-endian. The leading leaves belong to a transaction of the group before. The blocks are those of the
 * first row, or of that transaction where there is one, and of the last row. A row is a byte for its kind, plus 0x80
 * when the transaction has a sixth output, and then
 *
 *   0 own        salt 8 || own mark 4
 *   1 payment    salt 8 || own mark 4 || ephemeral key and check of output 0, 32 || 3
 *   2 wide       salt 8 || own mark 4 || ephemeral keys and checks of outputs 0 to 3
 *   3 unmarked   of each of the outputs 0 to 4 the ephemeral key and the bytes of the ciphertext at 32 and 59
 *   4 paid out   the first 8 bytes of a one-time address that was paid out
 *
 * Rows are in the order of the log, a transaction at its first output, and lie in the group that is not yet full there. A
 * group takes 4,096 payouts and leaves out any after those.
 *
 * The contents answer for everything the group's transactions put into the pool, so that a wallet can take them from any
 * node: 32 zero bytes to begin with, and after each transaction the SHA-256 of
 *
 *   the contents before || its three nullifiers || for each output: commitment || length of the ciphertext || ciphertext
 *
 * where a sixth output has its value and its asset after the commitment, and each number is 32 bytes as in the log.
 *
 * The salt is the first 8 bytes, little-endian, of a transaction's first nullifier. The marks are the last 112 bytes of
 * its fifth ciphertext:
 *
 *   checksum 8 || own mark 8 || a check for each of the outputs 0 to 3, 3 each || kind 1 || random
 *
 * A transaction whose checksum or kind is another has none, and a ciphertext of another length counts as zeros.
 */
const GROUP_LEAVES = 1_024;
const MOST_PAYOUTS = 4_096;
/** So many groups are hashed together; the hash of those hashes is what gets signed. */
const PIECE_GROUPS = 16;

const CIPHERTEXT_BYTES = 348;
const KEY_BYTES = 32;
const MARKS_AT = 236;
const OWN_AT = MARKS_AT + 8;
const CHECKS_AT = OWN_AT + 8;
const KIND_AT = CHECKS_AT + 4 * 3;
/** Outputs a row of each kind of marks shows the check of. */
const CHECKED = [0, 1, 4];
const UNMARKED = 3;
const PAID_OUT = 4;
const SIXTH_OUTPUT = 0x80;

const CHECKSUM = new TextEncoder().encode('MOOR_v1_MarkSum_');

export interface Transaction {
  block: bigint;
  nullifiers: Hex[];
  firstLeaf: number;
  outputs: Output[];
}
export interface Output {
  commitment: bigint;
  /** Of a sixth output, which the log tells the value and the asset of. */
  known?: [value: bigint, assetId: bigint];
  ciphertext: Buffer;
}
export interface Payout {
  block: bigint;
  paidOut: Hex;
}
export type Entry = Transaction | Payout;

const wordOf = (n: bigint | number | Hex) =>
  Buffer.from((typeof n === 'string' ? n.slice(2) : n.toString(16)).padStart(64, '0'), 'hex');

function rowOf({ nullifiers, outputs: all }: Transaction): Buffer {
  const outputs = all
    .slice(0, 5)
    .map(({ ciphertext: c }) =>
      c.length === CIPHERTEXT_BYTES ? c : Buffer.alloc(CIPHERTEXT_BYTES),
    );
  const sixth = all.length > 5 ? SIXTH_OUTPUT : 0;
  const key = (i: number) => outputs[i]!.subarray(0, KEY_BYTES);
  const last = outputs[4]!;
  const spent = wordOf(nullifiers[0]!).reverse();
  const checksum = blake2b(Buffer.concat([spent, key(0), last.subarray(OWN_AT)]), {
    dkLen: 8,
    personalization: CHECKSUM,
  });
  const kind = last[KIND_AT]!;
  const checked = CHECKED[kind];
  if (checked === undefined || !last.subarray(MARKS_AT, OWN_AT).equals(checksum)) {
    const shown = outputs.flatMap((c, i) => [key(i), c.subarray(32, 33), c.subarray(59, 60)]);
    return Buffer.concat([Buffer.of(UNMARKED | sixth), ...shown]);
  }
  const checks = Array.from({ length: checked }, (_, i) => [
    key(i),
    last.subarray(CHECKS_AT + 3 * i, CHECKS_AT + 3 * (i + 1)),
  ]);
  return Buffer.concat([
    ...[Buffer.of(kind | sixth), spent.subarray(0, 8), last.subarray(OWN_AT, OWN_AT + 4)],
    ...checks.flat(),
  ]);
}

/** The group that is not full yet. */
interface Open {
  first: string;
  last: string;
  leading: number;
  leaves: number;
  payouts: number;
  contents: string;
  rows: string[];
}

/** What a list is written down as, to go on from. */
export interface KeptList {
  /** The hash of each sixteen groups. */
  pieces: string[];
  /** The full groups after those. */
  groups: string[];
  open: Open;
}

export interface Statement {
  groups: number;
  digest: Hex;
}

const sha256 = (parts: readonly Buffer[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const fromHex = (text: string) => Buffer.from(text, 'hex');
const emptyGroup = (leaves = 0, block = '0'): Open => ({
  ...{ first: block, last: block, leading: leaves, leaves, payouts: 0 },
  ...{ contents: '00'.repeat(32), rows: [] },
});

export class ShortList {
  #kept: KeptList = { pieces: [], groups: [], open: emptyGroup() };

  static from(kept: KeptList): ShortList {
    const list = new ShortList();
    list.#kept = structuredClone(kept);
    return list;
  }

  kept(): KeptList {
    return structuredClone(this.#kept);
  }

  /** Full groups. */
  get groups(): number {
    return this.#kept.pieces.length * PIECE_GROUPS + this.#kept.groups.length;
  }

  /** Leaves of the pool up to here. */
  get leaves(): number {
    return this.groups * GROUP_LEAVES + this.#kept.open.leaves;
  }

  /** Takes in what follows. Does nothing when there is something wrong with it. */
  add(entries: readonly Entry[]): void {
    const next = ShortList.from(this.#kept);
    for (const entry of entries) next.#take(entry);
    this.#kept = next.#kept;
  }

  #take(entry: Entry) {
    const { open } = this.#kept;
    if ('paidOut' in entry) {
      if (open.payouts >= MOST_PAYOUTS) return;
      open.payouts++;
      this.#put(Buffer.concat([Buffer.of(PAID_OUT), fromHex(entry.paidOut.slice(2, 18))]), entry);
      return;
    }
    if (entry.firstLeaf !== this.leaves)
      throw new Error(`leaf ${this.leaves} is missing, the log goes on at ${entry.firstLeaf}`);
    this.#put(rowOf(entry), entry);
    open.contents = sha256([
      fromHex(open.contents),
      ...entry.nullifiers.map(wordOf),
      ...entry.outputs.flatMap(({ commitment, known = [], ciphertext }) => [
        ...[commitment, ...known, ciphertext.length].map(wordOf),
        ciphertext,
      ]),
    ]).toString('hex');
    open.leaves += entry.outputs.length;
    if (open.leaves < GROUP_LEAVES) return;
    const over = open.leaves - GROUP_LEAVES;
    this.#kept.groups.push(groupOf(open).toString('hex'));
    this.#kept.open = over > 0 ? emptyGroup(over, String(entry.block)) : emptyGroup();
    if (this.#kept.groups.length < PIECE_GROUPS) return;
    this.#kept.pieces.push(sha256(this.#kept.groups.map(fromHex)).toString('hex'));
    this.#kept.groups = [];
  }

  #put(row: Buffer, { block }: Entry) {
    const { open } = this.#kept;
    if (open.rows.length === 0 && open.leading === 0) open.first = String(block);
    open.last = String(block);
    open.rows.push(row.toString('hex'));
  }

  /** The digest of the first so many groups, or of fewer: of all there are, or as far as an older piece goes. */
  statement(groups: number): Statement | null {
    const { pieces, groups: after } = this.#kept;
    const whole = Math.min(pieces.length, Math.floor(groups / PIECE_GROUPS));
    const more = whole < pieces.length ? [] : after.slice(0, groups - whole * PIECE_GROUPS);
    const count = whole * PIECE_GROUPS + more.length;
    if (count === 0) return null;
    const hashes = pieces.slice(0, whole).map(fromHex);
    if (more.length > 0) hashes.push(sha256(more.map(fromHex)));
    return { groups: count, digest: `0x${sha256(hashes).toString('hex')}` };
  }
}

function groupOf({ first, last, leading, contents, rows }: Open): Buffer {
  const header = Buffer.alloc(19);
  header.writeBigUInt64LE(BigInt(first), 0);
  header.writeBigUInt64LE(BigInt(last), 8);
  header.writeUInt8(leading, 16);
  header.writeUInt16LE(rows.length, 17);
  return Buffer.concat([header, fromHex(contents), ...rows.map(fromHex)]);
}
