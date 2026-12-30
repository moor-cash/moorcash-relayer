import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { SolanaRpcError, fromBase58, tokenAccountOf, toBase58 } from '@moor/shielded/solana';
import type { SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { zeroAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import { createSolanaServer } from '../src/solana/server';
import samples from './fixtures/solana.json';
import {
  FakeNode,
  NOW,
  USDC,
  another,
  customError,
  sample,
  samplePool,
  sampleSwap,
} from './solana-node';

const at = (address: string) => fromBase58(address);
const pool = samplePool();
const swap = sampleSwap();

let node: FakeNode;
let relayer: SolanaRelayer;
let clock: number;

/** `lamports` for one unit of USDC decides what the fee in it is. */
function start(lamports = 9n, marginBps = 0n) {
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool,
    secret: new Uint8Array(32).fill(9),
    price: (mint) => Promise.resolve(mint === USDC ? { lamports, units: 1n } : undefined),
    marginBps,
    priorityFee: 0n,
    minBalance: 0n,
    checkProof: () => Promise.resolve(true),
    log: createLogger('error', () => undefined),
    now: () => clock,
    retryMs: 5,
  });
}

beforeEach(() => {
  node = new FakeNode();
  clock = NOW;
  start();
});

const landed = (id: string): Promise<void> =>
  vi.waitFor(() => expect(relayer.job(id)?.status).toBe('landed'), { timeout: 3_000 });

describe('fees', () => {
  it('covers three spent-note accounts, every transaction and the margin', async () => {
    start(9n, 2_000n);
    const cost = 3n * 1_000n + 7n * 5_000n;
    expect(await relayer.fees(zeroAddress)).toMatchObject({ transaction: (cost * 12n) / 10n });
  });

  it('is rounded up in a token, and unknown for a token without a price', async () => {
    start(7n);
    const inSol = (await relayer.fees(zeroAddress))!;
    const inUsdc = (await relayer.fees(USDC))!;
    expect(inUsdc.transaction * 7n).toBeGreaterThanOrEqual(inSol.transaction);
    expect((inUsdc.transaction - 1n) * 7n).toBeLessThan(inSol.transaction);
    expect(await relayer.fees(pool.ref.program)).toBeUndefined();
  });
});

describe('relaying', () => {
  it('sends a withdrawal and then hashes until its notes can be spent', async () => {
    node.queued = 5n;
    const job = await relayer.relay({ payload: sample('withdraw-sol-fee-lane'), accounts: [] });
    await landed(job.id);
    await vi.waitFor(() => expect(node.hashed).toBe(5n));
    expect(node.sent).toHaveLength(2);
  });

  it('hashes on within one block, where two transactions alike would count as one', async () => {
    node.queued = 5n;
    node.hashesEach = 1n;
    node.block = 1;
    await relayer.finish();
    expect(node.hashed).toBe(5n);
  });

  it('outlives a node that refuses right after a payment, and hashes once it answers', async () => {
    node.queued = 5n;
    node.treeRefusals = 2;
    const job = await relayer.relay({ payload: sample('withdraw-sol-fee-lane'), accounts: [] });
    await landed(job.id);
    await vi.waitFor(() => expect(node.hashed).toBe(5n));
  });

  it('expects a deposit for a while after it has written one down', async () => {
    expect(relayer.expectsDeposit()).toBe(false);
    await relayer.prepareDeposit(sample('deposit-sol'));
    expect(relayer.expectsDeposit()).toBe(true);
    clock += 89_000;
    expect(relayer.expectsDeposit()).toBe(true);
    clock += 2_000;
    expect(relayer.expectsDeposit()).toBe(false);
  });

  it('gives up for now, without an error, when no node answers', async () => {
    node.queued = 5n;
    node.treeRefusals = 1_000;
    await expect(relayer.finish()).resolves.toBeUndefined();
    expect(node.hashed).toBe(0n);
  });

  it('makes its own token account when it has none, and the recipient’s for a higher fee', async () => {
    // Notes of its own each time, or it would be the same payment.
    const request = () => ({ payload: another('withdraw-usdc-fee-from-amount'), accounts: [] });
    const own = tokenAccountOf(relayer.address, USDC);
    const theirs = tokenAccountOf(at(samples.recipient), USDC);
    const send = async (...present: SolanaAddress[]): Promise<number> => {
      node.present.clear();
      present.forEach((a) => node.hold(a));
      await landed((await relayer.relay(request())).id);
      return node.sent.at(-1)!.length;
    };
    const bare = await send(own, theirs);
    expect(await send(theirs)).toBeGreaterThan(bare);
    expect(await send(own)).toBeGreaterThan(bare);

    // 5,000 units at 8 lamports pay for the transaction, and not for a new account on top.
    start(8n);
    await send(own, theirs);
    await expect(send(own)).rejects.toMatchObject({ code: 'fee_too_low' });
  });

  it.each([
    ['a fee below its cost', 1n, 'withdraw-usdc-fee-from-amount', 'fee_too_low'],
    ['a deposit', 8n, 'deposit-sol', 'unsupported_transaction'],
  ] as const)('refuses %s', async (_what, lamports, name, code) => {
    start(lamports);
    await expect(relayer.relay({ payload: sample(name), accounts: [] })).rejects.toMatchObject({
      code,
    });
    expect(node.sent).toHaveLength(0);
  });

  it('refuses what would expire on the way, and bytes that are no payload', async () => {
    const payload = sample('withdraw-sol-fee-lane');
    clock = 5_000_000_000_000;
    await expect(relayer.relay({ payload, accounts: [] })).rejects.toMatchObject({
      code: 'deadline_too_soon',
    });
    await expect(relayer.relay({ payload: payload.slice(1), accounts: [] })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('says why the pool refused, and lets the notes go again', async () => {
    node.trouble = new SolanaRpcError('Transaction simulation failed', -32002, {
      err: customError(12),
    });
    const request = { payload: sample('withdraw-sol-fee-lane'), accounts: [] };
    await expect(relayer.relay(request)).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: '12' },
    });
    node.trouble = undefined;
    await landed((await relayer.relay(request)).id);
  });
});

describe('swaps', () => {
  it('sends a route whose accounts the payload counts', async () => {
    await landed((await relayer.relay(swap)).id);
  });

  it('never hands a route the relayer’s own account', async () => {
    const accounts = swap.accounts.with(1, { address: relayer.address, writable: true });
    await expect(relayer.relay({ ...swap, accounts })).rejects.toMatchObject({
      code: 'unsupported_transaction',
    });
    expect(node.sent).toHaveLength(0);
  });

  it('refuses a list of accounts of another length', async () => {
    await expect(
      relayer.relay({ ...swap, accounts: swap.accounts.slice(1) }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('deposits', () => {
  it('writes the payload where the wallet can point at it', async () => {
    const { address, writer, nonce } = await relayer.prepareDeposit(sample('deposit-sol'));
    expect(writer).toBe(relayer.address);
    expect(address).toBe(pool.envelope(relayer.address, nonce));
    expect(node.sent).toHaveLength(1);
    await expect(relayer.prepareDeposit(sample('withdraw-sol-fee-lane'))).rejects.toMatchObject({
      code: 'unsupported_transaction',
    });
  });

  it('takes the rent of an unused one back, and leaves a used one alone', async () => {
    const { address } = await relayer.prepareDeposit(sample('deposit-sol'));
    node.holdEnvelope(address, relayer.address, sample('deposit-sol'));
    await relayer.closeOld();
    expect(node.sent).toHaveLength(1);
    clock += 6 * 60_000;
    await relayer.closeOld();
    expect(node.sent).toHaveLength(2);

    await relayer.prepareDeposit(sample('deposit-sol'));
    clock += 6 * 60_000;
    await relayer.closeOld();
    expect(node.sent).toHaveLength(3);
  });
});

describe('the web interface', () => {
  let server: Server;
  let url: string;
  const listen = async (relayRateLimit = 100) => {
    server = createSolanaServer({
      relayer,
      pool: pool.ref.pool,
      chainId: samples.chainId,
      tokens: [USDC],
      relayRateLimit,
      readRateLimit: 100,
      trustProxyHops: 0,
      log: createLogger('error', () => undefined),
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const post = (path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  afterEach(() => new Promise((done) => server.close(done)));

  it('names its pool, its account and its fees', async () => {
    await listen();
    const terms = (await (await fetch(`${url}/v1/solana`)).json()) as Record<string, unknown>;
    expect(terms).toMatchObject({
      version: 1,
      chainId: 104,
      pool: samples.pool,
      relayer: toBase58(relayer.address),
      fees: { '11111111111111111111111111111111': {}, [samples.usdc]: {} },
    });
  });

  it('relays, and tells how it went', async () => {
    await listen();
    const answer = await post('/v1/solana/relay', {
      payload: samples['swap-sol-usdc'].payload,
      accounts: swap.accounts.map((a) => ({ ...a, address: toBase58(a.address) })),
    });
    expect(answer.status).toBe(200);
    const { id } = (await answer.json()) as { id: string };
    await landed(id);
    const job: unknown = await (await fetch(`${url}/v1/solana/jobs/${id}`)).json();
    expect(job).toMatchObject({ id, status: 'landed', slot: 7 });
  });

  it('prepares a deposit', async () => {
    await listen();
    const answer = await post('/v1/solana/deposit', { payload: samples['deposit-sol'].payload });
    expect(await answer.json()).toEqual({
      envelope: expect.stringMatching(/^\w{32,44}$/) as string,
      writer: toBase58(relayer.address),
    });
  });

  it('says that the wallet named for a deposit has too little', async () => {
    await listen();
    node.trial = () => customError(1);
    const answer = await post('/v1/solana/deposit', {
      payload: samples['deposit-sol'].payload,
      depositor: samples.recipient,
    });
    expect(answer.status).toBe(422);
    expect(await answer.json()).toMatchObject({
      error: { code: 'simulation_failed', reason: 'balance' },
    });
    expect(node.sent).toHaveLength(0);
  });

  it.each([
    ['no JSON', '/v1/solana/relay', '{', 400],
    ['no payload', '/v1/solana/relay', {}, 400],
    ['an address that is none', '/v1/solana/relay', { payload: '0x00', accounts: [{}] }, 400],
    ['too much', '/v1/solana/relay', { payload: `0x${'00'.repeat(20_000)}` }, 413],
    ['another path', '/v1/relay', {}, 404],
  ])('refuses %s', async (_what, path, body, status) => {
    await listen();
    expect((await post(path, body)).status).toBe(status);
  });

  it('tells of a payment that failed on chain, and when to try it again', async () => {
    await listen();
    node.outcome = 'fails';
    const body = { payload: samples['withdraw-sol-fee-lane'].payload };
    for (let i = 0; i < 3; i++) {
      const job = (await (await post('/v1/solana/relay', body)).json()) as { id: string };
      await vi.waitFor(() => expect(relayer.job(job.id)?.status).toBe('failed'));
      const shown: unknown = await (await fetch(`${url}/v1/solana/jobs/${job.id}`)).json();
      expect(shown).toEqual({
        id: job.id,
        status: 'failed',
        signature: expect.any(String) as string,
        error: {
          code: 'simulation_failed',
          message: 'the pool refuses this transaction',
          reason: '98',
        },
      });
    }
    const refused = await post('/v1/solana/relay', body);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('20');
    expect(await refused.json()).toMatchObject({
      error: { code: 'rate_limited', reason: 'failed_before', retryAfter: 20 },
    });
  });

  it('slows down a client that asks too often', async () => {
    await listen(1);
    await post('/v1/solana/relay', {});
    const second = await post('/v1/solana/relay', {});
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
