import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAddress, recoverMessageAddress } from 'viem';
import type { PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ShortList } from '../src/list/format';
import type { KeptList } from '../src/list/format';
import { ListKeeper } from '../src/list/keeper';
import { entriesOf } from '../src/list/reader';
import type { PoolLog } from '../src/list/reader';
import { createLogger } from '../src/log';
import { VECTOR, vectorLogs } from './vector';

const logs = vectorLogs();
const blocks = logs.map(({ blockNumber }) => Number(blockNumber));
const entries = entriesOf(logs, VECTOR);
const signer = privateKeyToAccount(generatePrivateKey());
const LATEST = VECTOR.firstBlock + 2 * VECTOR.transactions;

describe('the short list', () => {
  it('is what the server’s builder makes of the same log', () => {
    const list = new ShortList();
    list.add(entries);
    expect(list.statement(VECTOR.groups)).toEqual({
      groups: VECTOR.groups,
      digest: VECTOR.digest,
    });
    expect(list.statement(1_000)).toEqual(list.statement(VECTOR.groups));
  });

  it('is the same made a few at a time, and gone on with after a restart', () => {
    let list = new ShortList();
    for (let i = 0; i < entries.length; i += 97) {
      list.add(entries.slice(i, i + 97));
      list = ShortList.from(JSON.parse(JSON.stringify(list.kept())) as KeptList);
    }
    expect(list.statement(17)?.digest).toBe(VECTOR.digest);
  });

  it('speaks for older ends too, back to the last whole piece', () => {
    const short = new ShortList();
    const list = new ShortList();
    for (const entry of entries) {
      list.add([entry]);
      if (short.groups < 16) short.add([entry]);
    }
    expect(list.statement(16)).toEqual(short.statement(16));
    expect(list.statement(15)).toBeNull();
    expect(list.statement(0)).toBeNull();
    expect(new ShortList().statement(5)).toBeNull();
  });

  it('takes nothing in when a transaction is missing', () => {
    const list = new ShortList();
    list.add(entries.slice(0, 20));
    const before = list.kept();
    const cut = entries.findIndex((e, i) => i > 40 && 'nullifiers' in e);
    expect(() => list.add([...entries.slice(20, cut), ...entries.slice(cut + 1)])).toThrow(
      'missing',
    );
    expect(list.kept()).toEqual(before);
  });

  it('refuses a log that is not one of whole transactions', () => {
    const spent = logs.findIndex(({ topics }) => topics.length === 2);
    const broken = logs.filter((_, i) => i !== spent);
    expect(() => entriesOf(broken as PoolLog[], VECTOR)).toThrow('transaction');
    expect(() => entriesOf(logs.slice(0, 6) as PoolLog[], VECTOR)).toThrow('transaction');
  });
});

describe('its keeper', () => {
  let folder: string;
  let file: string;
  /** What the node leaves out, by the shape of the question. */
  let leavesOut: (question: { both: boolean; from: number; to: number }) => (i: number) => boolean;
  let latest: number;
  let questions: number;
  const client = {
    getBlockNumber: () => Promise.resolve(BigInt(latest)),
    request: ({
      params,
    }: {
      params: [{ address: string | string[] } & Record<string, string>];
    }) => {
      questions++;
      const [{ address, fromBlock, toBlock }] = params;
      const [from, to] = [Number(fromBlock), Number(toBlock)];
      if (to - from > 5_000) return Promise.reject(new Error('too many blocks'));
      const wanted = [address].flat().map((a) => a.toLowerCase());
      const out = leavesOut({ both: wanted.length === 2, from, to });
      return Promise.resolve(
        logs.filter((log, i) => {
          const block = blocks[i]!;
          return block >= from && block <= to && wanted.includes(log.address) && !out(i);
        }),
      );
    },
  } as unknown as PublicClient;
  const keeper = (more = {}) =>
    new ListKeeper({
      ...{ chainId: 4_663, pool: getAddress(VECTOR.pool), client, signer, file },
      ...{ forwarder: getAddress(VECTOR.forwarder), firstBlock: VECTOR.firstBlock, behind: 100 },
      ...{ log: createLogger('error', () => undefined), ...more },
    });

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'moor-list-'));
    file = join(folder, 'list-4663.json');
    leavesOut = () => () => false;
    latest = LATEST + 100;
    questions = 0;
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('reads the pool as far as it is settled and signs for it', async () => {
    const own = keeper();
    await own.read();
    const statement = (await own.statement(17))!;
    expect(statement).toMatchObject({ groups: 17, digest: VECTOR.digest });
    const message = [
      ...['Moor short list', 'Version: 1', 'Chain: 4663', `Pool: ${VECTOR.pool}`],
      ...['Groups: 17', `Digest: ${VECTOR.digest}`],
    ].join('\n');
    const { signature } = statement;
    expect(await recoverMessageAddress({ message, signature })).toBe(signer.address);
  });

  it('stays behind the newest blocks', async () => {
    latest = LATEST - 1_000;
    const own = keeper();
    await own.read();
    expect((await own.statement(17))?.groups).toBe(14);
    latest = LATEST + 100;
    await own.read();
    expect((await own.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('goes on after a restart where it was', async () => {
    await keeper().read();
    const before = questions;
    const again = keeper();
    expect((await again.statement(17))?.digest).toBe(VECTOR.digest);
    questions = 0;
    await again.read();
    expect(questions).toBeLessThan(before / 2);
    expect((await again.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('asks for no more blocks at once than the nodes take', async () => {
    const widest: number[] = [];
    leavesOut = ({ from, to }) => {
      widest.push(to - from + 1);
      return () => false;
    };
    const own = keeper({ mostBlocks: 500 });
    await own.read();
    expect(Math.max(...widest)).toBe(500);
    expect((await own.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('does not read the blocks of a quiet year again after a restart', async () => {
    const quiet = { firstBlock: LATEST + 1 };
    latest = LATEST + 400_000;
    await keeper(quiet).read();
    questions = 0;
    await keeper(quiet).read();
    expect(questions).toBeLessThan(30);

    rmSync(file);
    await keeper().read();
    questions = 0;
    const again = keeper();
    await again.read();
    expect(questions).toBeLessThan(30);
    expect((await again.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('starts over when its file is of another pool, or cannot be read', async () => {
    await keeper().read();
    const other = keeper({ pool: getAddress(VECTOR.forwarder) });
    expect(await other.statement(17)).toBeNull();
    writeFileSync(file, readFileSync(file, 'utf8').slice(0, 900));
    const own = keeper();
    expect(await own.statement(17)).toBeNull();
    await own.read();
    expect((await own.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('takes in nothing the node says one way and then another', async () => {
    const payout = logs.findIndex(({ address }) => address === VECTOR.forwarder);
    leavesOut =
      ({ both }) =>
      (i) =>
        !both && i === payout;
    const own = keeper();
    await expect(own.read()).rejects.toThrow('two answers');
    expect(await own.statement(17)).toBeNull();
    leavesOut = () => () => false;
    await own.read();
    expect((await own.statement(17))?.digest).toBe(VECTOR.digest);
  });

  it('reads the last blocks again when something was left out of them', async () => {
    // The first five transactions of a stretch that ends with them, all of which the node does not have yet.
    const gone = Number(logs.at(4_000)!.blockNumber);
    const isGone = (i: number) =>
      Number(logs[i]!.blockNumber) >= gone && Number(logs[i]!.blockNumber) < gone + 10;
    latest = gone + 9 + 100;
    leavesOut = () => isGone;
    const own = keeper();
    await own.read();
    leavesOut = () => () => false;
    latest = LATEST + 100;
    await expect(own.read()).rejects.toThrow('missing');
    await own.read();
    expect((await own.statement(17))?.digest).toBe(VECTOR.digest);
  });
});
