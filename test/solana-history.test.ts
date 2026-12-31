import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { KeptRecord, PoolTransaction } from '@moor/shielded/solana';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/log';
import { HISTORY_PAGE, History } from '../src/solana/history';

/** The pool's records as this relayer has read them, page by page, and kept over a restart. */

const NOTES = 5;
let folder: string;
let file: string;
let logged: string[];
/** What the reader has found to be the pool's history. */
let chain: PoolTransaction[];
let fails: boolean;
/** What the reader was handed to begin with. */
let handed: (readonly KeptRecord[])[];

const transaction = (i: number, fork = 0) =>
  ({
    slot: BigInt(1_000 + i),
    signature: `signature-${i}-${fork}`,
    time: i % 2 ? 1_700_000_000 + i : null,
    record: { firstLeaf: BigInt(i * NOTES) },
    data: Uint8Array.of(i % 256, i >> 8, fork),
  }) as unknown as PoolTransaction;
const many = (count: number, fork = 0) =>
  Array.from({ length: count }, (_, i) => transaction(i, fork));

const open = (at: string | null = file) =>
  new History({
    open: ({ kept, keepData }) => {
      expect(keepData).toBe(true);
      return {
        async refresh() {
          handed.push((await kept?.(0, chain.length * NOTES, false)) ?? []);
          if (fails) throw new Error('no node');
        },
        transactions: () => chain,
      };
    },
    file: at,
    log: createLogger('debug', (line) => logged.push(line)),
  });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'moor-relayer-test-'));
  file = join(folder, 'history.jsonl');
  [logged, chain, handed] = [[], [], []];
  fails = false;
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe('the history it hands on', () => {
  it('is empty until it has read it', () => {
    chain = many(3);
    expect(open().page(0)).toEqual({ records: [], next: null });
  });

  it('is told from the first transaction with this note or a later one', async () => {
    chain = many(4);
    const history = open();
    await history.refresh();
    const { records, next } = history.page(6);
    expect(records.map((r) => r.leaf)).toEqual([10, 15]);
    expect(records[1]).toEqual({
      ...{ leaf: 15, slot: 1_003, signature: 'signature-3-0', time: 1_700_000_003 },
      data: Buffer.from([3, 0, 0]).toString('base64'),
    });
    expect(records[0]!.time).toBeNull();
    expect(next).toBeNull();
    expect(history.page(20)).toEqual({ records: [], next: null });
  });

  it('comes in pages that lead to one another', async () => {
    chain = many(2 * HISTORY_PAGE + 1);
    const history = open();
    await history.refresh();
    const found: number[] = [];
    let pages = 0;
    for (let from: number | null = 0; from !== null; pages++) {
      const page = history.page(from);
      found.push(...page.records.map((r) => r.leaf));
      from = page.next;
    }
    expect(pages).toBe(3);
    expect(found).toEqual(chain.map((_, i) => i * NOTES));
  });

  it('is the chain’s again after the chain has changed its mind', async () => {
    const history = open();
    chain = many(3);
    await history.refresh();
    chain = [...many(2), transaction(2, 1), transaction(3, 1)];
    await history.refresh();
    expect(history.page(0).records.map((r) => r.signature)).toEqual(chain.map((t) => t.signature));
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(4);
  });

  it('stays as it was while no node answers', async () => {
    const history = open();
    chain = many(3);
    await history.refresh();
    fails = true;
    await expect(history.refresh()).rejects.toThrow('no node');
    expect(history.page(0).records).toHaveLength(3);
  });
});

describe('the file it is kept in', () => {
  it('spares it reading everything again after a restart', async () => {
    chain = many(3);
    const before = open();
    await before.refresh();
    chain = many(5);
    await before.refresh();

    const after = open();
    await after.refresh();
    expect(handed.at(-1)).toEqual(
      chain.map(({ slot, signature, time, data }) => ({
        ...{ slot: Number(slot), signature, time, data },
      })),
    );
    expect(after.page(0)).toEqual(before.page(0));
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(5);
  });

  it('is handed to the reader once, which goes on by itself after that', async () => {
    chain = many(3);
    await open().refresh();
    const again = open();
    await again.refresh();
    await again.refresh();
    expect(handed.map((h) => h.length)).toEqual([0, 3, 0]);
  });

  it('may end in the middle of a line, or hold something else', async () => {
    chain = many(3);
    await open().refresh();
    writeFileSync(file, readFileSync(file, 'utf8').slice(0, -20));
    await open().refresh();
    expect(handed.at(-1)).toHaveLength(2);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3);

    writeFileSync(file, 'null\n{"leaf":0}\n');
    await open().refresh();
    expect(handed.at(-1)).toEqual([]);
  });

  it('can be missing, or impossible to write', async () => {
    chain = many(3);
    const without = open(null);
    await without.refresh();
    expect(without.page(0).records).toHaveLength(3);
    expect(existsSync(file)).toBe(false);

    const history = open(join(folder, 'no', 'such', 'folder'));
    await history.refresh();
    await history.refresh();
    expect(history.page(0).records).toHaveLength(3);
    expect(logged.filter((line) => line.includes('the history cannot be saved'))).toHaveLength(1);
  });
});
