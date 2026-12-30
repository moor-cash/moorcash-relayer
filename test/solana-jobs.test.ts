import { SolanaRpcError, decodePayload } from '@moor/shielded/solana';
import type { SolanaRpc } from '@moor/shielded/solana';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import {
  FakeNode,
  NOW,
  another,
  changed,
  customError,
  isPayment,
  longSwap,
  sample,
  samplePool,
  sampleSwap,
  signatureOf,
} from './solana-node';

/** What the relayer says about a payment: an error only when nothing was sent, and otherwise a job that tells the truth. */

const HOUR = 60 * 60_000;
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
    minBalance: 0n,
    log: createLogger('debug', (line) => logged.push(line)),
    now: () => clock,
    retryMs: 1,
  });
});

const WITHDRAWAL = 'withdraw-sol-fee-lane';
const withdrawal = (terms = {}) => another(WITHDRAWAL, terms);
const pay = (payload = withdrawal()) => relayer.relay({ payload, accounts: [] });
const settled = (id: string) =>
  vi.waitFor(
    () => {
      const job = relayer.job(id)!;
      expect(job.status).not.toBe('sending');
      return job;
    },
    { timeout: 4_000 },
  );

describe('a payment that is refused', () => {
  it('was tried, and never sent', async () => {
    node.trial = () => customError(12);
    await expect(pay()).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: '12' },
    });
    expect(node.sent).toHaveLength(0);
  });

  it('is the relayer’s fault when its own account cannot pay', async () => {
    for (const error of ['AccountNotFound', 'InsufficientFundsForFee']) {
      node.trial = () => error;
      await expect(pay()).rejects.toMatchObject({ code: 'insufficient_relayer_balance' });
    }
    expect(node.sent).toHaveLength(0);
  });

  it('is no job while the nodes are silent: nothing was sent, and it can be posted again', async () => {
    const payload = withdrawal();
    const quiet = { silent: true, trouble: new Error('fetch failed') };
    Object.assign(node, quiet);
    await expect(pay(payload)).rejects.toMatchObject({ code: 'unavailable' });
    Object.assign(node, { silent: false, trouble: undefined });
    expect(await settled((await pay(payload)).id)).toMatchObject({ status: 'landed' });
  });

  it('is told from one that a node could not try', async () => {
    node.trouble = new SolanaRpcError('node is behind', -32005);
    await expect(pay()).rejects.toMatchObject({ code: 'unavailable' });
    expect(node.sent).toHaveLength(0);
  });
});

describe('a payment that was sent', () => {
  it('names its transaction from the start', async () => {
    node.outcome = 'never';
    const job = await pay();
    expect(job).toMatchObject({ status: 'sending', signature: signatureOf(node.sent[0]!) });
    node.outcome = 'lands';
    expect(await settled(job.id)).toMatchObject({ status: 'landed', slot: 7 });
  });

  it('is followed when the node says no and has it all the same', async () => {
    const send = node.send;
    node.send = async (transaction) => {
      await send(transaction);
      throw new SolanaRpcError('Internal error', -32603);
    };
    const { id } = await pay();
    expect(await settled(id)).toMatchObject({ status: 'landed' });
    expect(node.payments).toHaveLength(1);
  });

  it('is a job also when it fails within a second, with the pool’s reason', async () => {
    node.outcome = 'fails';
    const { id } = await pay();
    expect(await settled(id)).toMatchObject({
      status: 'failed',
      signature: signatureOf(node.payments[0]!),
      error: { code: 'simulation_failed', reason: '98' },
    });
  });

  it('may be sent again once no block can take it any more', async () => {
    node.outcome = 'never';
    node.height = 200n;
    const payload = withdrawal();
    const first = await pay(payload);
    expect(await settled(first.id)).toMatchObject({
      status: 'failed',
      error: { code: 'unavailable' },
    });
    node.outcome = 'lands';
    const second = await pay(payload);
    expect(second.id).not.toBe(first.id);
    expect(await settled(second.id)).toMatchObject({ status: 'landed' });
  });

  it('has one job, however often it is posted', async () => {
    const payload = withdrawal();
    const [first, second] = await Promise.all([pay(payload), pay(payload)]);
    await settled(first.id);
    const third = await pay(payload);
    expect([second.id, third.id]).toEqual([first.id, first.id]);
    expect(node.payments).toHaveLength(1);
    // Another payment with one of its notes is something else.
    clock += HOUR + 1;
    await pay();
    expect(relayer.job(first.id)).toBeUndefined();
  });

  it('keeps its notes from another payment on its way', async () => {
    node.outcome = 'never';
    const [shared] = [77n];
    const { id } = await pay(withdrawal({ nullifiers: [shared, 1n, 2n] }));
    await expect(pay(withdrawal({ nullifiers: [3n, 4n, shared] }))).rejects.toMatchObject({
      code: 'conflict',
    });
    node.outcome = 'lands';
    await settled(id);
    expect(node.payments).toHaveLength(1);
  });
});

describe('a payment that somebody else sent', () => {
  it('has landed, whatever the trial says about it now', async () => {
    for (const reason of [67, 55, 54]) {
      const payload = withdrawal();
      node.trial = () => customError(reason);
      node.hasLanded(payload, 'theirs');
      expect(await pay(payload)).toMatchObject({ status: 'landed', signature: 'theirs', slot: 9 });
    }
    expect(node.payments).toHaveLength(0);
  });

  it('has landed also when its deadline or its price is over', async () => {
    const late = withdrawal({ deadline: BigInt(NOW / 1000) });
    const cheap = withdrawal({ relayerFee: 1n });
    for (const payload of [late, cheap]) {
      await expect(pay(payload)).rejects.toBeDefined();
      node.hasLanded(payload, 'theirs');
      expect(await pay(payload)).toMatchObject({ status: 'landed', signature: 'theirs' });
    }
  });

  it('has landed also when this relayer could not send it now', async () => {
    const payload = withdrawal();
    node.hasLanded(payload, 'theirs');
    node.trial = () => 'InsufficientFundsForFee';
    expect(await pay(payload)).toMatchObject({ status: 'landed', signature: 'theirs' });
    const other = withdrawal();
    node.hasLanded(other, 'theirs too');
    node.trouble = new SolanaRpcError('node is behind', -32005);
    expect(await pay(other)).toMatchObject({ status: 'landed', signature: 'theirs too' });
  });

  it('has landed when it got there between the trial and the block', async () => {
    const payload = withdrawal();
    node.outcome = 'fails';
    const send = node.send;
    node.send = (transaction) => {
      if (isPayment(transaction)) node.hasLanded(payload, 'theirs');
      return send(transaction);
    };
    const { id } = await pay(payload);
    expect(await settled(id)).toMatchObject({ status: 'landed', signature: 'theirs' });
    expect(relayer.job(id)).not.toHaveProperty('error');
  });

  it('is refused when it is another payment with the same notes', async () => {
    const payload = withdrawal();
    node.trial = () => customError(67);
    node.hasLanded(payload, 'other', 9, {
      ...decodePayload(payload),
      commitments: [1n, 2n, 3n, 4n, 5n],
    });
    await expect(pay(payload)).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: '67' },
    });
  });

  it('is found for a swap too, which makes one note more', async () => {
    const swap = sampleSwap();
    const { commitments, ...rest } = decodePayload(swap.payload);
    node.trial = () => customError(67);
    node.hasLanded(swap.payload, 'theirs', 9, {
      ...rest,
      commitments: [...commitments, 6n],
      ciphertexts: [...rest.ciphertexts, new Uint8Array(348)],
    });
    expect(await relayer.relay(swap)).toMatchObject({ status: 'landed', signature: 'theirs' });
  });
});

describe('a payment whose end no node can tell', () => {
  it('is unknown, and never refused, until one can', async () => {
    const payload = withdrawal();
    node.trial = () => {
      // Its notes are spent, and then nobody answers any more.
      node.silent = true;
      return customError(67);
    };
    const { id, status, error } = await pay(payload);
    expect(status).toBe('unknown');
    expect(error).toMatchObject({ code: 'unavailable' });
    await relayer.settleUnknown();
    expect(relayer.job(id)!.status).toBe('unknown');
    expect((await pay(payload)).id).toBe(id);

    node.silent = false;
    node.hasLanded(payload, 'theirs');
    await relayer.settleUnknown();
    expect(relayer.job(id)).toMatchObject({ status: 'landed', signature: 'theirs' });
    expect(relayer.job(id)).not.toHaveProperty('error');
  });

  it('is unknown while the node has the record and not yet the transaction', async () => {
    const payload = withdrawal();
    node.trial = () => customError(67);
    node.hasLanded(payload, 'theirs');
    const { transactions } = node;
    const found = transactions.get('theirs')!;
    transactions.clear();
    const { id, status } = await pay(payload);
    expect(status).toBe('unknown');
    transactions.set('theirs', found);
    await relayer.settleUnknown();
    expect(relayer.job(id)!.status).toBe('landed');
  });

  it('is unknown while one node says that its notes are spent and another does not yet', async () => {
    const payload = withdrawal();
    node.trial = () => customError(67);
    const { id, status } = await pay(payload);
    expect(status).toBe('unknown');
    node.hasLanded(payload, 'theirs');
    await relayer.settleUnknown();
    expect(relayer.job(id)).toMatchObject({ status: 'landed', signature: 'theirs' });
  });

  it('fails in the end when its notes were never spent', async () => {
    node.outcome = 'fails';
    const { accounts } = node;
    const { call } = node;
    node.call = (method: string, params: readonly unknown[]) => {
      if (method === 'getMultipleAccounts' && node.silent)
        return Promise.reject(new Error('silent'));
      return call(method, params);
    };
    const send = node.send;
    node.send = (transaction) => ((node.silent = true), send(transaction));
    const { id } = await pay();
    expect((await settled(id)).status).toBe('unknown');
    Object.assign(node, { accounts, silent: false });
    await relayer.settleUnknown();
    expect(relayer.job(id)).toMatchObject({ status: 'failed', error: { reason: '98' } });
  });
});

describe('a payment that keeps failing on chain', () => {
  it('is paid for a few times, and then has to wait longer each time', async () => {
    node.outcome = 'fails';
    const payload = withdrawal();
    const attempt = async () => {
      const job = await pay(payload).catch((error: unknown) => error);
      if (job instanceof Error) return job;
      return settled((job as { id: string }).id);
    };
    for (let i = 0; i < 20; i++) await attempt();
    expect(node.payments).toHaveLength(3);
    const refused = { code: 'rate_limited', details: { reason: 'failed_before', retryAfter: 20 } };
    await expect(pay(payload)).rejects.toMatchObject(refused);
    // New terms for the same notes are the same trick.
    const again = changed(WITHDRAWAL, { ...decodeNotes(payload), relayerFee: 90_000n });
    await expect(pay(again)).rejects.toMatchObject(refused);

    for (let i = 0; i < 24 * 60; i++) {
      clock += 60_000;
      await attempt();
    }
    expect(node.payments.length).toBeLessThan(40);
    // Anybody else is served as before.
    node.outcome = 'lands';
    expect(await settled((await pay()).id)).toMatchObject({ status: 'landed' });
  }, 60_000);

  it('goes through after the wait like any other', async () => {
    node.outcome = 'fails';
    const payload = withdrawal();
    for (let i = 0; i < 3; i++) await settled((await pay(payload)).id);
    node.outcome = 'lands';
    await expect(pay(payload)).rejects.toMatchObject({ code: 'rate_limited' });
    clock += 20_000;
    expect(await settled((await pay(payload)).id)).toMatchObject({ status: 'landed' });
  });

  it('is a job when writing it down was reported to have failed, since it may be there', async () => {
    node.roots.push(5n);
    const { send } = node;
    node.send = async (transaction) => {
      await send(transaction);
      throw new SolanaRpcError('Transaction simulation failed', -32002, { err: customError(83) });
    };
    const job = await relayer.relay(longSwap({ root: 5n }));
    expect(job).toMatchObject({ status: 'failed', error: { code: 'unavailable' } });
    expect(job).not.toHaveProperty('signature');
    expect(relayer.job(job.id)).toBe(job);
    // One that was refused before anything was written is a plain refusal.
    node.send = send;
    await expect(relayer.relay(longSwap({ root: 6n }))).rejects.toMatchObject({
      details: { reason: '55' },
    });
  });

  it('is counted when it is a long swap that costs an envelope', async () => {
    node.roots.push(5n);
    node.trial = () => customError(98);
    const swap = longSwap({ root: 5n });
    for (let i = 0; i < 3; i++) {
      // Whoever saw the envelope could have run it, so this is a job and no refusal.
      const job = await relayer.relay(swap);
      expect(job).toMatchObject({ status: 'failed', error: { reason: '98' } });
      clock += 1;
    }
    await expect(relayer.relay(swap)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(node.payments).toHaveLength(0);
  });
});

it('keeps ten thousand jobs at most, the newest ones, for an hour', () => {
  const inside = relayer as unknown as {
    jobs: Map<string, unknown>;
    keep: (this: SolanaRelayer, payment: object) => void;
  };
  const keep = (id: string) =>
    inside.keep.call(relayer, { digest: id, job: { id, status: 'landed', createdAt: clock } });
  for (let i = 0; i < 10_500; i++) keep(String(i));
  expect(inside.jobs.size).toBe(10_000);
  expect(relayer.job('0')).toBeUndefined();
  expect(relayer.job('10499')).toBeDefined();
  clock += HOUR + 1;
  keep('late');
  expect(inside.jobs.size).toBe(1);
});

it('nothing about a payment is in the log but its job and how it went', async () => {
  await settled((await pay(sample(WITHDRAWAL))).id);
  node.outcome = 'fails';
  await settled((await pay()).id);
  const lines = logged.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines.map((line) => Object.keys(line).filter((k) => k !== 'time'))).toEqual([
    ['level', 'msg', 'job', 'slot'],
    ['level', 'msg', 'job', 'code'],
  ]);
});

const decodeNotes = (payload: Uint8Array) => ({ nullifiers: decodePayload(payload).nullifiers });
