import { SolanaNodeError, SolanaRpcError } from '@moor/shielded/solana';
import type { SolanaRpc } from '@moor/shielded/solana';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import { shareQuestions } from '../src/solana/shared';
import { FakeNode, NOW, another, customError, samplePool } from './solana-node';

/** What becomes of many payments that come at once: they wait their turn, and hear that they do. */

/** A node that answers after a while and turns away whoever asks while it has its hands full. */
class BusyNode extends FakeNode {
  asked = 0;
  most = 0;
  turnedAway = 0;
  room = Infinity;
  delay = 5;
  /** Payments are not on chain before this. */
  landsAt = 0;

  private async answer<T>(from: () => Promise<T>): Promise<T> {
    if (this.asked >= this.room) {
      this.turnedAway++;
      throw new SolanaNodeError('no node answers');
    }
    this.asked++;
    this.most = Math.max(this.most, this.asked);
    try {
      await new Promise((done) => setTimeout(done, this.delay));
      return await from();
    } finally {
      this.asked--;
    }
  }

  constructor() {
    super();
    const { call, blockhash, blockHeight, balance, accounts, statuses } = this;
    Object.assign(this, {
      call: (method: string, params: readonly unknown[]) => this.answer(() => call(method, params)),
      blockhash: () => this.answer(blockhash),
      blockHeight: () => this.answer(blockHeight),
      balance: () => this.answer(balance),
      accounts: (addresses: Parameters<typeof accounts>[0]) =>
        this.answer(() => accounts(addresses)),
      statuses: (signatures: readonly string[]) =>
        this.answer(() =>
          Date.now() < this.landsAt
            ? Promise.resolve(signatures.map(() => null))
            : statuses(signatures),
        ),
    });
  }
}

let node: BusyNode;
let clock: number;
let relayer: SolanaRelayer;
const running: SolanaRelayer[] = [];

const relayerOf = (line?: { start: number; most: number }) => {
  const made = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    price: () => Promise.resolve(undefined),
    checkProof: () => Promise.resolve(true),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 0n,
    log: createLogger('error', () => undefined),
    now: () => clock,
    retryMs: 1,
    toldInLineMs: 60,
    ...(line && { line }),
  });
  running.push(made);
  return made;
};

beforeEach(() => {
  node = new BusyNode();
  clock = NOW;
  relayer = relayerOf();
});
afterEach(() => {
  running.length = 0;
});

const payload = () => another('withdraw-sol-fee-lane');
const pay = (queue = true, bytes = payload()) =>
  relayer.relay({ payload: bytes, accounts: [] }, '', queue);
const ended = (id: string) =>
  vi.waitFor(
    () => {
      const job = relayer.job(id)!;
      expect(['landed', 'failed']).toContain(job.status);
      return job;
    },
    { timeout: 20_000, interval: 20 },
  );

describe('a crowd', () => {
  it('is sent whole, though the node turns away whoever asks too much at once', async () => {
    node.room = 40;
    const jobs = await Promise.all(Array.from({ length: 200 }, () => pay()));
    const ends = await Promise.all(jobs.map(({ id }) => ended(id)));
    expect(ends.filter(({ status }) => status === 'landed')).toHaveLength(200);
    expect(node.payments).toHaveLength(200);
  }, 30_000);

  it('hears after a while that it waits, and lands when its turn comes', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 400;
    const first = pay();
    const second = await pay();
    expect(second.status).toBe('waiting');
    expect(second.signature).toBeUndefined();
    expect(node.payments).toHaveLength(1);
    await first;
    expect((await ended(second.id)).status).toBe('landed');
    expect(node.payments).toHaveLength(2);
  });

  it('has one place in line for the same payment, however often it comes', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 400;
    void pay();
    const bytes = payload();
    const [one, two] = await Promise.all([pay(true, bytes), pay(true, bytes)]);
    expect(two.id).toBe(one.id);
    await ended(one.id);
    expect(node.payments).toHaveLength(2);
  });

  it('is told why, when a payment turns out to be refused after it was told to wait', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 300;
    const first = pay();
    const second = await pay();
    node.trial = () => customError(66);
    await first;
    expect(await ended(second.id)).toMatchObject({
      status: 'failed',
      error: { code: 'simulation_failed', reason: '66' },
    });
    expect(node.payments).toHaveLength(1);
  });

  it('lets a payment go whose time runs out in line, and sends nothing of it', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 300;
    const first = pay();
    const second = await pay();
    // The samples are good until 2100.
    clock = Date.UTC(2101, 0);
    await first;
    expect(await ended(second.id)).toMatchObject({
      status: 'failed',
      error: { code: 'deadline_too_soon' },
    });
    expect(node.payments).toHaveLength(1);
  });
});

describe('an app that knows of no line', () => {
  it('hears that its payment is being sent, as before', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 300;
    void pay(false);
    const second = await pay(false);
    expect(second.status).toBe('sending');
    expect((await ended(second.id)).status).toBe('landed');
  });

  it('is not kept longer than it asks: after a minute nothing is sent any more', async () => {
    relayer = relayerOf({ start: 1, most: 1 });
    node.landsAt = Date.now() + 300;
    const first = pay(false);
    const second = await pay(false);
    clock += 61_000;
    await first;
    expect(await ended(second.id)).toMatchObject({
      status: 'failed',
      error: { code: 'unavailable' },
    });
    expect(node.payments).toHaveLength(1);
  });
});

describe('questions that many have at once', () => {
  it('asks for the end of many transactions in one go, and gives each its own', async () => {
    const statuses = vi.fn((signatures: readonly string[]) =>
      Promise.resolve(signatures.map((s) => (s === 'b' ? null : { slot: s.length, err: null }))),
    );
    const shared = shareQuestions({ statuses } as unknown as SolanaRpc);
    const [a, b, both] = await Promise.all([
      shared.statuses(['a']),
      shared.statuses(['b']),
      shared.statuses(['ccc', 'b']),
    ]);
    expect(statuses).toHaveBeenCalledTimes(1);
    expect(a).toEqual([{ slot: 1, err: null }]);
    expect(b).toEqual([null]);
    expect(both).toEqual([{ slot: 3, err: null }, null]);
  });

  it('asks for no more than a node takes in one go', async () => {
    const statuses = vi.fn((signatures: readonly string[]) =>
      Promise.resolve(signatures.map(() => null)),
    );
    const shared = shareQuestions({ statuses } as unknown as SolanaRpc);
    await Promise.all(Array.from({ length: 600 }, (_, i) => shared.statuses([String(i)])));
    expect(statuses.mock.calls.map(([asked]) => asked.length)).toEqual([256, 256, 88]);
  });

  it('asks for the height and the blockhash once while an answer is on its way', async () => {
    const blockHeight = vi.fn(() => Promise.resolve(5n));
    const blockhash = vi.fn(() => Promise.resolve({ blockhash: new Uint8Array(32) }));
    const shared = shareQuestions({ blockHeight, blockhash } as unknown as SolanaRpc);
    await Promise.all([shared.blockHeight(), shared.blockHeight()]);
    await Promise.all([shared.blockhash(), shared.blockhash()]);
    expect(blockHeight).toHaveBeenCalledTimes(1);
    expect(blockhash).toHaveBeenCalledTimes(1);
    await shared.blockHeight();
    expect(blockHeight).toHaveBeenCalledTimes(2);
  });

  it('counts what the node turned away, and not what it answered with a no', async () => {
    const accounts = vi
      .fn()
      .mockRejectedValueOnce(new SolanaNodeError('no node answers'))
      .mockRejectedValueOnce(new SolanaRpcError('refused', -32002));
    const shared = shareQuestions({ accounts } as unknown as SolanaRpc);
    await shared.accounts([]).catch(() => undefined);
    await shared.accounts([]).catch(() => undefined);
    expect(shared.turnedAway()).toBe(1);
  });
});
