import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import {
  PoolAccounts,
  SolanaNodeError,
  SolanaRpcError,
  TOKEN_PROGRAM,
  fromBase58,
  tokenAccountOf,
  toBase58,
} from '@moor/shielded/solana';
import type { AccountInfo, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { bytesToHex, concatBytes, hexToBytes, numberToBytes, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import { createSolanaServer } from '../src/solana/server';
import samples from './fixtures/solana.json';

const at = (address: string) => fromBase58(address);
const USDC = at(samples.usdc);
const pool = new PoolAccounts({
  program: at(samples.program),
  pool: at(samples.pool),
  tree: at(samples.tree),
  feeRecipient: at(samples.fees),
});
const payloadOf = (
  name: 'deposit-sol' | 'withdraw-sol-fee-lane' | 'withdraw-usdc-fee-from-amount',
) => hexToBytes(samples[name].payload as Hex);
const swap = {
  payload: hexToBytes(samples['swap-sol-usdc'].payload as Hex),
  // The route's own accounts come after the 24 that every swap has.
  accounts: samples['swap-sol-usdc'].accounts
    .slice(24)
    .map(({ address, writable }) => ({ address: at(address), writable })),
};
/** The samples were proved for a deadline in 2100, so any clock before it will do. */
const NOW = 1_800_000_000_000;

const little = (value: bigint | number) =>
  numberToBytes(BigInt(value), { size: 8 }).slice().reverse();

/** Takes every transaction in, and works the tree through as the program would. */
class FakeNode implements Partial<SolanaRpc> {
  readonly sent: Uint8Array[] = [];
  readonly present = new Set<SolanaAddress>();
  refuse: Error | undefined;
  lands = true;
  queued = 0n;
  hashed = 0n;
  /** Notes one `advance` puts under a root; all that wait unless a test says otherwise. */
  hashesEach: bigint | undefined;
  /** A real node answers with the same blockhash until its next block. */
  block: number | undefined;

  call = () => Promise.reject(new Error('not used'));
  slot = () => Promise.resolve(1n);
  blockhash = () =>
    Promise.resolve({
      blockhash: new Uint8Array(32).fill(this.block ?? this.sent.length + 1),
      lastValidBlockHeight: 150n,
    });
  blockHeight = () => Promise.resolve(1n);
  balance = () => Promise.resolve(5_000_000_000n);
  /** Far below the real rents: the samples were proved with fees of 40,000 lamports and 5,000 units of USDC. */
  rent = (bytes: number) => Promise.resolve(BigInt(1_000 + bytes * 10));
  /** How many more times it turns away whoever asks for the tree. */
  treeRefusals = 0;
  account = (address: SolanaAddress) =>
    address === pool.ref.tree && this.treeRefusals-- > 0
      ? Promise.reject(new SolanaNodeError('getAccountInfo: no node answers'))
      : Promise.resolve(address === pool.ref.tree ? this.tree() : this.found(address));
  accounts = (addresses: readonly SolanaAddress[]) =>
    Promise.resolve(addresses.map((a) => this.found(a)));
  statuses = (signatures: readonly string[]) =>
    Promise.resolve(
      signatures.map(() =>
        this.lands ? { slot: 7, err: null, confirmationStatus: 'confirmed' as const } : null,
      ),
    );
  send = (transaction: Uint8Array) => {
    if (this.refuse) return Promise.reject(this.refuse);
    if (this.sent.some((seen) => bytesToHex(seen) === bytesToHex(transaction))) {
      return Promise.reject(
        new SolanaRpcError('Transaction simulation failed: AlreadyProcessed', -32002, {
          err: 'AlreadyProcessed',
        }),
      );
    }
    this.sent.push(transaction);
    if (transaction.length < 400) {
      const next = this.hashed + (this.hashesEach ?? this.queued);
      this.hashed = next < this.queued ? next : this.queued;
    }
    return Promise.resolve('');
  };

  private found(address: SolanaAddress): AccountInfo | null {
    return this.present.has(address)
      ? { lamports: 1n, owner: TOKEN_PROGRAM, data: new Uint8Array(165) }
      : null;
  }

  private tree(): AccountInfo {
    const data = concatBytes([
      Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0),
      hexToBytes(pool.ref.pool),
      ...[this.hashed, this.queued, this.hashed, 1, 1].map(little),
      new Uint8Array(32),
    ]);
    return { lamports: 1n, owner: pool.ref.program, data };
  }
}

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
    const job = await relayer.relay({ payload: payloadOf('withdraw-sol-fee-lane'), accounts: [] });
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
    const job = await relayer.relay({ payload: payloadOf('withdraw-sol-fee-lane'), accounts: [] });
    await landed(job.id);
    await vi.waitFor(() => expect(node.hashed).toBe(5n));
  });

  it('expects a deposit for a while after it has written one down', async () => {
    expect(relayer.expectsDeposit()).toBe(false);
    await relayer.prepareDeposit(payloadOf('deposit-sol'));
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
    const request = { payload: payloadOf('withdraw-usdc-fee-from-amount'), accounts: [] };
    const own = tokenAccountOf(relayer.address, USDC);
    const theirs = tokenAccountOf(at(samples.recipient), USDC);
    const send = async (...present: SolanaAddress[]): Promise<number> => {
      node.present.clear();
      present.forEach((a) => node.present.add(a));
      await landed((await relayer.relay(request)).id);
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
    await expect(relayer.relay({ payload: payloadOf(name), accounts: [] })).rejects.toMatchObject({
      code,
    });
    expect(node.sent).toHaveLength(0);
  });

  it('refuses what would expire on the way, and bytes that are no payload', async () => {
    const payload = payloadOf('withdraw-sol-fee-lane');
    clock = 5_000_000_000_000;
    await expect(relayer.relay({ payload, accounts: [] })).rejects.toMatchObject({
      code: 'deadline_too_soon',
    });
    await expect(relayer.relay({ payload: payload.slice(1), accounts: [] })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('sends the same notes once', async () => {
    node.lands = false;
    const request = { payload: payloadOf('withdraw-sol-fee-lane'), accounts: [] };
    const first = relayer.relay(request);
    await vi.waitFor(() => expect(node.sent).toHaveLength(1));
    await expect(relayer.relay(request)).rejects.toMatchObject({ code: 'conflict' });
    node.lands = true;
    await landed((await first).id);
  });

  it('says why the pool refused, and lets the notes go again', async () => {
    node.refuse = new SolanaRpcError('Transaction simulation failed', -32002, {
      err: { InstructionError: [0, { Custom: 12 }] },
    });
    const request = { payload: payloadOf('withdraw-sol-fee-lane'), accounts: [] };
    await expect(relayer.relay(request)).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: '12' },
    });
    node.refuse = undefined;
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
    const { address, writer, nonce } = await relayer.prepareDeposit(payloadOf('deposit-sol'));
    expect(writer).toBe(relayer.address);
    expect(address).toBe(pool.envelope(relayer.address, nonce));
    expect(node.sent).toHaveLength(1);
    await expect(relayer.prepareDeposit(payloadOf('withdraw-sol-fee-lane'))).rejects.toMatchObject({
      code: 'unsupported_transaction',
    });
  });

  it('takes the rent of an unused one back, and leaves a used one alone', async () => {
    const { address } = await relayer.prepareDeposit(payloadOf('deposit-sol'));
    node.present.add(address);
    await relayer.closeOld();
    expect(node.sent).toHaveLength(1);
    clock += 6 * 60_000;
    await relayer.closeOld();
    expect(node.sent).toHaveLength(2);

    await relayer.prepareDeposit(payloadOf('deposit-sol'));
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

  it('slows down a client that asks too often', async () => {
    await listen(1);
    await post('/v1/solana/relay', {});
    const second = await post('/v1/solana/relay', {});
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
