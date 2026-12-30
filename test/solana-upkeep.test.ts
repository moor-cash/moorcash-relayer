import type { SolanaRpc } from '@moor/shielded/solana';
import { toBase58 } from '@moor/shielded/solana';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import { FakeNode, NOW, isAdvance, samplePool } from './solana-node';

/** The work of the Solana relayer that nobody asks it for: the tree, its own balance, and what it says about both. */

let node: FakeNode;
let clock: number;
let logged: string[];
let relayer: SolanaRelayer;

beforeEach(() => {
  node = new FakeNode();
  clock = NOW;
  logged = [];
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    price: () => Promise.resolve(undefined),
    checkProof: () => Promise.resolve(true),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 1_000_000n,
    log: createLogger('debug', (line) => logged.push(line)),
    now: () => clock,
    retryMs: 1,
  });
});

const advances = () => node.sent.filter(isAdvance).length;

describe('hashing for the tree', () => {
  it('stops when the tree does not move, and rests longer each time', async () => {
    node.queued = 5n;
    node.treeMoves = false;
    await relayer.finish();
    const first = advances();
    // A root alone can take six of them in which the tree seems to stand still.
    expect(first).toBeGreaterThanOrEqual(7);
    expect(first).toBeLessThanOrEqual(10);
    expect(logged.join('\n')).toContain('the tree does not move');

    for (let i = 0; i < 12 * 60; i++) {
      clock += 5_000;
      await relayer.finish();
    }
    // An hour of it.
    expect(advances()).toBeLessThanOrEqual(12 * first);
  });

  it('goes on at once when the tree has moved after all', async () => {
    node.queued = 5n;
    node.treeMoves = false;
    await relayer.finish();
    node.treeMoves = true;
    await relayer.finish();
    expect(node.hashed).toBe(0n);
    // Somebody else moved it on.
    node.hashed = 1n;
    await relayer.finish();
    expect(node.hashed).toBe(5n);
  });

  it('is not cut short in a long queue', async () => {
    node.queued = 200n;
    node.hashesEach = 1n;
    await relayer.finish();
    expect(node.hashed).toBe(200n);
  });
});

describe('its health', () => {
  it('is good while it can pay for what it is asked', async () => {
    node.queued = 3n;
    expect(await relayer.health()).toEqual({
      ready: true,
      address: toBase58(relayer.address),
      lamports: node.funds,
      waiting: 3n,
    });
  });

  it('says that the SOL runs out before it is gone, and tells the log once', async () => {
    node.funds = 1_000_001n;
    for (let i = 0; i < 3; i++) {
      expect(await relayer.health()).toMatchObject({ ready: false, lamports: node.funds });
      clock += 60_000;
    }
    const warnings = () => logged.filter((line) => line.includes('short of SOL'));
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).not.toContain('1000001');
    node.funds = 5_000_000_000n;
    clock += 60_000;
    expect(await relayer.health()).toMatchObject({ ready: true });
    node.funds = 0n;
    clock += 60_000;
    await relayer.health();
    expect(warnings()).toHaveLength(2);
  });

  it('asks the node at most every fifteen seconds, whoever asks for it', async () => {
    node.balance = vi.fn(node.balance);
    await Promise.all([relayer.health(), relayer.health()]);
    clock += 14_000;
    await relayer.health();
    expect(node.balance).toHaveBeenCalledTimes(1);
    clock += 1_000;
    await relayer.health();
    expect(node.balance).toHaveBeenCalledTimes(2);
  });

  it('is not good while no node answers, and that is no error', async () => {
    node.balance = () => Promise.reject(new Error('fetch failed'));
    expect(await relayer.health()).toEqual({ ready: false, address: toBase58(relayer.address) });
  });
});

it('looks after everything on its own, and never fails', async () => {
  node.queued = 5n;
  node.funds = 0n;
  relayer.tick();
  await vi.waitFor(() => {
    expect(node.hashed).toBe(5n);
    expect(logged.join('\n')).toContain('short of SOL');
  });
  node.treeRefusals = 1_000;
  node.balance = () => Promise.reject(new Error('fetch failed'));
  node.rent = () => Promise.reject(new Error('fetch failed'));
  node.silent = true;
  clock += 60 * 60_000;
  relayer.tick();
  await relayer.finish();
});
