import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SYSTEM_PROGRAM,
  SolanaNodeError,
  SolanaRpcError,
  advanceNonce,
  fromBase58,
  sponsoredTransaction,
  toBase58,
  transferSol,
} from '@moor/shielded/solana';
import { BRIDGE_SOURCES } from '@moor/shielded/bridges';
import type { Instruction, SolanaRpc } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import type { History } from '../src/solana/history';
import { SolanaRelayer } from '../src/solana/relayer';
import type { SolanaRelayerOptions } from '../src/solana/relayer';
import { createSolanaServer } from '../src/solana/server';
import type { SolanaServerOptions } from '../src/solana/server';
import samples from './fixtures/solana.json';
import {
  FakeNode,
  NOW,
  NonceNode,
  USDC,
  another,
  changed,
  customError,
  keyOf,
  littleU64,
  sample,
  samplePool,
  sampleSwap,
} from './solana-node';

/** The web interface of the Solana relayer: whatever strangers send it, who they are, and what it tells and logs. */

const KEY_SECRET = new Uint8Array(32).fill(7);
const KEY = bytesToHex(ed25519.getPublicKey(KEY_SECRET));
type Page = ReturnType<History['page']>;
const PLENTY = 1_000_000;
const PLENTY_OF_LAMPORTS = 10_000_000n;
const WITHDRAWAL = 'withdraw-sol-fee-lane';
let node: FakeNode;
let clock: number;
let logged: string[];
let relayer: SolanaRelayer;
let server: Server;
let url: string;

const noHistory = () => ({ page: (_from: number) => ({ records: [], next: null }) as Page });

async function listen(
  options: Partial<SolanaServerOptions> = {},
  more: Partial<SolanaRelayerOptions> = {},
) {
  const log = createLogger('debug', (line) => logged.push(line));
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    price: (mint) => Promise.resolve(mint === USDC ? { lamports: 9n, units: 1n } : undefined),
    checkProof: () => Promise.resolve(true),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 0n,
    log,
    now: () => clock,
    retryMs: 1,
    ...more,
  });
  server = createSolanaServer({
    relayer,
    pool: samplePool().ref.pool,
    chainId: samples.chainId,
    tokens: () => [USDC],
    coin: () => Promise.resolve({ pools: [] }),
    history: noHistory(),
    relayRateLimit: PLENTY,
    readRateLimit: PLENTY,
    trustProxyHops: 0,
    log,
    ...options,
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  node = new FakeNode();
  clock = NOW;
  logged = [];
});
afterEach(
  () =>
    new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    }),
);

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}/v1/solana/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const read = (path = '/v1/solana', forwarded?: string) =>
  fetch(`${url}${path}`, forwarded ? { headers: { 'x-forwarded-for': forwarded } } : {});
const withdrawal = (terms = {}) => ({ payload: bytesToHex(another(WITHDRAWAL, terms)) });
const codeOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const settled = (id: string) =>
  vi.waitFor(() => {
    const job = relayer.job(id)!;
    expect(job.status).not.toBe('sending');
    return job;
  });

describe('what an app reads first', () => {
  it('names the accounts a swap can go through a third token with', async () => {
    await listen();
    expect(await (await read()).json()).toMatchObject({ middles: {} });
    const account = keyOf('between').address;
    vi.spyOn(relayer, 'middles', 'get').mockReturnValue(new Map([[USDC, [account]]]));
    expect(await (await read()).json()).toMatchObject({
      middles: { [toBase58(USDC)]: [toBase58(account)] },
    });
  });
});

describe('a transaction of a one-time key', () => {
  const transaction = (fee: bigint, before: Instruction[] = []) =>
    sponsoredTransaction({
      ...{ secret: KEY_SECRET, payer: relayer.address, blockhash: new Uint8Array(32).fill(3) },
      instructions: [...before, transferSol(KEY, relayer.address, fee)],
      limits: { units: 10_000 },
    });
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

  it('is paid for, at the price the relayer names', async () => {
    await listen();
    const { sponsor } = (await (await read()).json()) as {
      sponsor: { perSol: Record<string, string>; priorityFee: string };
    };
    expect(sponsor).toEqual({
      priorityFee: '0',
      perSol: { [toBase58(zeroAddress)]: '1000000000', [toBase58(USDC)]: '111111112' },
    });
    const answer = await post('sponsor', { transaction: base64(transaction(10_000n)) });
    expect(answer.status).toBe(200);
    const job = (await answer.json()) as { id: string };
    await settled(job.id);
    expect(await (await read(`/v1/solana/jobs/${job.id}`)).json()).toMatchObject({
      status: 'landed',
    });
    const low = await post('sponsor', { transaction: base64(transaction(9_999n)) });
    expect(await low.json()).toMatchObject({
      error: { code: 'fee_too_low', requiredFee: '10000' },
    });
  });

  it('is told apart when it hands money to a bridge, which the relayer of the other chain asks for', async () => {
    await listen();
    const jobAfter = async (before: Instruction[], fee: bigint) => {
      const answer = await post('sponsor', { transaction: base64(transaction(fee, before)) });
      const { id } = (await answer.json()) as { id: string };
      await settled(id);
      return (await read(`/v1/solana/jobs/${id}`)).json() as Promise<unknown>;
    };
    const order = { program: BRIDGE_SOURCES[2]!, accounts: [], data: new Uint8Array(1) };
    expect(await jobAfter([order], 10_000n)).toMatchObject({ status: 'landed', departs: true });
    expect(await jobAfter([], 10_001n)).not.toHaveProperty('departs');
  });

  it('may be anything a stranger sends', async () => {
    await listen();
    const whole = base64(transaction(10_000n));
    const junk = [undefined, null, 7, '', '%%', 'A'.repeat(6_000), whole.slice(0, 200), [whole]];
    for (const one of junk) {
      const answer = await post('sponsor', { transaction: one });
      expect(answer.status).toBe(400);
      expect(await codeOf(answer)).toBe('bad_request');
    }
    expect(node.sent).toEqual([]);
  });
});

describe('a deposit whose money is still on its way', () => {
  const JOB = 'ab'.repeat(16);
  const from = 8453;
  const isOne = (chain: number, job: string) => Promise.resolve(chain === from && job === JOB);
  const waitsFor = { account: toBase58(KEY), amount: '50' };
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  const signedWith = ({ nonce, value }: { nonce: string; value: string }) =>
    base64(
      sponsoredTransaction({
        ...{ secret: KEY_SECRET, payer: relayer.address, limits: { units: 9_000 } },
        blockhash: hexToBytes(fromBase58(value)),
        instructions: [
          advanceNonce(fromBase58(nonce), relayer.address),
          transferSol(KEY, relayer.address, 10_000n),
        ],
      }),
    );
  const lent = async () =>
    (await (await post('nonce', { from, job: JOB })).json()) as { nonce: string; value: string };
  beforeEach(() => {
    node = new NonceNode();
  });

  it('is signed with a nonce of the relayer, and followed like any other', async () => {
    await listen({}, { departed: isOne });
    const nonce = await lent();
    const left = await post('sponsor', { transaction: signedWith(nonce), ...nonce, waitsFor });
    const { id, status } = (await left.json()) as { id: string; status: string };
    expect(status).toBe('waiting');
    expect(await (await read(`/v1/solana/jobs/${id}`)).json()).toEqual({ id, status: 'waiting' });
    node.present.set(KEY, { lamports: 50n, owner: SYSTEM_PROGRAM, data: new Uint8Array(0) });
    await relayer.waiting.look();
    await settled(id);
    expect(await (await read(`/v1/solana/jobs/${id}`)).json()).toMatchObject({ status: 'landed' });
  });

  it('is nothing for swaps nobody has seen leave, or for half a request', async () => {
    await listen({}, { departed: isOne });
    const other = await post('nonce', { from, job: 'cd'.repeat(16) });
    expect(((await other.json()) as { error: { reason: string } }).error.reason).toBe(
      'no_departure',
    );
    const junk = [{}, { job: 7 }, { job: 'x' }, { from: '8453', job: JOB }, { from: -1, job: JOB }];
    for (const body of junk) expect(await codeOf(await post('nonce', body))).toBe('bad_request');
    const nonce = await lent();
    const whole = { transaction: signedWith(nonce), nonce: nonce.nonce, waitsFor };
    const { account } = waitsFor;
    for (const change of [
      { nonce: undefined },
      { nonce: 'x' },
      { waitsFor: undefined },
      { waitsFor: { account } },
      { waitsFor: { account, amount: '0' } },
      { waitsFor: { account, amount: '18446744073709551616' } },
      { waitsFor: { account: 'x', amount: '5' } },
    ]) {
      expect(await codeOf(await post('sponsor', { ...whole, ...change }))).toBe('bad_request');
    }
    await relayer.waiting.look();
    expect(node.own).toHaveLength(1);
  });
});

describe('a coin by its address', () => {
  const POOL = `0x${'ab'.repeat(32)}` as const;
  const ask = (mint: string) => fetch(`${url}/v1/solana/tokens/${mint}`);

  it('comes with the pools that trade it, and with a fee when the relayer takes one in it', async () => {
    const coin = vi.fn(() =>
      Promise.resolve({ pools: [{ venue: 'cpmm' as const, address: POOL }] }),
    );
    await listen({ coin });
    const known = await ask(toBase58(USDC));
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual({
      mint: toBase58(USDC),
      pools: [{ venue: 'cpmm', address: toBase58(POOL) }],
      fees: {
        transaction: expect.stringMatching(/^[1-9]\d*$/) as string,
        tokenAccount: expect.stringMatching(/^[1-9]\d*$/) as string,
        vault: expect.stringMatching(/^[1-9]\d*$/) as string,
      },
    });
    const other = `0x${'cd'.repeat(32)}` as const;
    expect(await (await ask(toBase58(other))).json()).toEqual({
      mint: toBase58(other),
      pools: [{ venue: 'cpmm', address: toBase58(POOL) }],
    });
    expect(coin).toHaveBeenLastCalledWith(other, expect.stringContaining('127.0.0.1'));
  });

  it('is refused when it is no address, and unavailable when nobody can tell', async () => {
    const coin = vi.fn(() => Promise.reject(new SolanaNodeError('no list')));
    await listen({ coin });
    expect((await ask('0OIl')).status).toBe(404);
    expect((await ask('1'.repeat(44))).status).toBe(400);
    expect(coin).not.toHaveBeenCalled();
    expect((await ask(toBase58(USDC))).status).toBe(503);
  });
});

describe('the history of the pool', () => {
  const page = {
    records: [{ leaf: 5, slot: 9, signature: 's', time: null, data: 'AA==' }],
    next: 10,
  };

  it('is told from the note that is asked for', async () => {
    const history = noHistory();
    const asked = vi.spyOn(history, 'page').mockReturnValue(page);
    await listen({ history });
    const answer = await read('/v1/solana/history?from=5');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(page);
    await read('/v1/solana/history');
    expect(asked.mock.calls).toEqual([[5], [0]]);
  });

  it.each(['-1', '1.5', '1e3', '', 'x', '99999999999999999999'])(
    'is not looked for from %j',
    async (from) => {
      await listen();
      const answer = await read(`/v1/solana/history?from=${from}`);
      expect(answer.status).toBe(400);
      expect(await codeOf(answer)).toBe('bad_request');
    },
  );
});

describe('what is sent to it', () => {
  it('may be JSON nested thousands deep', async () => {
    await listen();
    const deep = `${'['.repeat(15_000)}${']'.repeat(15_000)}`;
    const bodies = [
      deep,
      `{"payload":${deep}}`,
      `{"payload":"0x00","accounts":[{"address":${deep}}]}`,
      `{"payload":"0x00","tokenProgram":${deep}}`,
    ];
    for (const body of bodies) expect((await post('relay', body)).status).toBe(400);
    expect((await post('deposit', `{"payload":"0x00","depositor":${deep}}`)).status).toBe(400);
    expect((await read()).status).toBe(200);
  });

  it('may be a payload of any bytes', { timeout: 30_000 }, async () => {
    await listen();
    const known = [
      'bad_request',
      'conflict',
      'deadline_too_soon',
      'fee_too_low',
      'unsupported_transaction',
      // Each client has a few places for deposits only, and this is one client.
      'unavailable',
    ];
    let seed = 1;
    const pick = (below: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (seed >>> 8) % below;
    };
    const swap = sampleSwap();
    const start = [sample('deposit-sol'), sample(WITHDRAWAL), swap.payload];
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 300; i++) {
      const bytes = start[i % 3]!.slice(0, i % 5 === 0 ? pick(3_000) : undefined);
      // Mostly in the terms, where the meaning is, and a few anywhere.
      for (let n = 0; n < 4 && bytes.length > 0; n++) {
        bytes[bytes.length > 700 && n < 3 ? 512 + pick(120) : pick(bytes.length)] = pick(256);
      }
      const accounts = i % 3 === 2 ? swap.accounts.slice(0, pick(9)) : [];
      const answer = await post(i % 7 ? 'relay' : 'deposit', {
        payload: bytesToHex(bytes),
        accounts,
      });
      if (answer.status === 200) continue;
      const code = await codeOf(answer);
      seen.add(code);
      expect(known, `payload ${i}`).toContain(code);
    }
    // The bytes reached the checks behind the format too.
    expect(seen.size).toBeGreaterThan(2);
    expect(logged.join('')).not.toContain('unhandled');
  });

  it('may be nothing at all, on hundreds of connections', async () => {
    await listen();
    const port = Number(new URL(url).port);
    const idle: Socket[] = [];
    // Fifty at a time: this process is both ends, and Windows turns away a longer line at the door.
    while (idle.length < 400) {
      const more = Array.from({ length: 50 }, () => connect(port, '127.0.0.1'));
      more.forEach((socket) => socket.on('error', () => undefined));
      await Promise.all(more.map((socket) => once(socket, 'connect')));
      idle.push(...more);
    }
    for (const socket of idle.slice(200)) socket.write('POST /v1/solana/relay HTTP/1.1\r\nHost: x');
    const from = Date.now();
    expect((await read()).status).toBe(200);
    expect(Date.now() - from).toBeLessThan(2_000);
    idle.forEach((socket) => socket.destroy());
  });

  it('may be a route with the relayer’s own account in it, however it is spelt', async () => {
    await listen();
    const { accounts } = sampleSwap();
    const payload = hexToBytes(samples['swap-sol-usdc'].payload as Hex);
    // The fee is raised in place, so that the route is what it is refused for.
    payload.set(littleU64(PLENTY_OF_LAMPORTS), 585);
    const own = [
      toBase58(relayer.address),
      relayer.address,
      `0x${relayer.address.slice(2).toUpperCase()}`,
    ];
    for (const address of own) {
      const answer = await post('relay', {
        payload: bytesToHex(payload),
        accounts: [...accounts].with(1, { address: address as Hex, writable: true }),
      });
      expect(await codeOf(answer)).toBe('unsupported_transaction');
    }
  });
});

describe('who is asking', () => {
  it('is whoever connects, and the log says so once when a proxy seems to be in front', async () => {
    await listen({ readRateLimit: 2 });
    expect((await read('/v1/solana', '203.0.113.1')).status).toBe(200);
    expect((await read('/v1/solana', '203.0.113.2')).status).toBe(200);
    expect((await read('/v1/solana', '203.0.113.3')).status).toBe(429);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('RELAYER_TRUST_PROXY_HOPS');
    expect(logged[0]).not.toContain('203.0.113');
  });

  it('is what the proxy in front added, whatever the client wrote before it', async () => {
    await listen({ readRateLimit: 1, trustProxyHops: 1 });
    expect((await read('/v1/solana', '1.1.1.1, 203.0.113.7')).status).toBe(200);
    expect((await read('/v1/solana', '2.2.2.2, 203.0.113.7')).status).toBe(429);
    expect((await read('/v1/solana', '203.0.113.8')).status).toBe(200);
    expect(logged).toHaveLength(0);
  });

  it('keeps a quiet connection longer than a tunnel in front does', async () => {
    await listen({ trustProxyHops: 1 });
    expect((await read('/v1/solana', '203.0.113.7')).headers.get('keep-alive')).toBe('timeout=120');
  });

  it('is hung up on after five quiet seconds when it comes straight from the network', async () => {
    await listen();
    expect((await read('/v1/solana')).headers.get('keep-alive')).toBe('timeout=5');
  });

  it('is one network with IPv6, not each of its addresses', async () => {
    await listen({ readRateLimit: 3, trustProxyHops: 1 });
    const answers: number[] = [];
    for (let i = 0; i < 6; i++) {
      answers.push((await read('/v1/solana', `2001:db8:1:2:${i}::1`)).status);
    }
    expect(answers).toEqual([200, 200, 200, 429, 429, 429]);
    expect((await read('/v1/solana', '2001:db8:1:3::1')).status).toBe(200);
  });

  it('may be any page, and no page is asked for cookies', async () => {
    await listen();
    const answer = await fetch(`${url}/v1/solana/relay`, {
      method: 'OPTIONS',
      headers: { origin: 'https://elsewhere.example' },
    });
    expect(answer.status).toBe(204);
    expect(answer.headers.get('access-control-allow-origin')).toBe('*');
    expect(answer.headers.get('access-control-allow-credentials')).toBeNull();
    expect(answer.headers.get('set-cookie')).toBeNull();
  });
});

describe('the operator', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'moor-pause-'));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('can pause it, which leaves fees and jobs where they were', async () => {
    const pauseFile = join(folder, 'pause');
    await listen({ pauseFile });
    const { id } = (await (await post('relay', withdrawal())).json()) as { id: string };
    writeFileSync(pauseFile, '');
    for (const path of ['relay', 'deposit', 'sponsor', 'nonce']) {
      const answer = await post(path, withdrawal());
      expect(answer.status).toBe(503);
      expect(await codeOf(answer)).toBe('paused');
    }
    expect((await read()).status).toBe(200);
    expect((await read(`/v1/solana/jobs/${id}`)).status).toBe(200);
    expect(await (await read('/health')).json()).toMatchObject({
      status: 'degraded',
      ready: true,
      paused: true,
    });
    rmSync(pauseFile);
    expect((await post('relay', withdrawal())).status).toBe(200);
  });

  it('sees on the health page how it is, also without a node', async () => {
    await listen();
    const relayerText = toBase58(relayer.address);
    expect(await (await read('/health')).json()).toEqual({
      status: 'ok',
      ready: true,
      address: relayerText,
      lamports: '5000000000',
      waiting: '0',
    });
    clock += 60_000;
    node.funds = 0n;
    expect(await (await read('/health')).json()).toMatchObject({
      status: 'degraded',
      ready: false,
      lamports: '0',
    });
    clock += 60_000;
    node.balance = () => Promise.reject(new SolanaNodeError('getBalance: no node answers'));
    const answer = await read('/health');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: 'degraded', ready: false, address: relayerText });
  });
});

describe('what it tells and what it writes down', () => {
  it('gives a job a name nobody can guess, and says nothing in it about who asked', async () => {
    await listen();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      ids.add(((await (await post('relay', withdrawal())).json()) as { id: string }).id);
    }
    expect(ids.size).toBe(20);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    const [first] = ids;
    await settled(first!);
    const job = (await (await read(`/v1/solana/jobs/${first}`)).json()) as object;
    expect(Object.keys(job).sort()).toEqual(['id', 'signature', 'slot', 'status']);
    expect((await read(`/v1/solana/jobs/${'0'.repeat(32)}`)).status).toBe(404);
    expect((await read('/v1/solana/jobs')).status).toBe(404);
  });

  it('logs no address, amount, note, signature or client', async () => {
    await listen({ trustProxyHops: 1 });
    const from = { 'x-forwarded-for': '198.51.100.7' };
    const terms = { amount: 123_456_789n, nullifiers: [111_111n, 222_222n, 333_333n] };
    const body = {
      payload: bytesToHex(changed('withdraw-usdc-fee-from-amount', terms)),
      accounts: [],
    };
    const sent = (await (await post('relay', body, from)).json()) as { id: string };
    const { signature } = await settled(sent.id);
    node.trial = () => customError(12);
    await post('relay', withdrawal(), from);
    node.trial = () => null;
    node.outcome = 'fails';
    await settled(((await (await post('relay', withdrawal(), from)).json()) as { id: string }).id);
    await post('deposit', { payload: samples['deposit-sol'].payload }, from);
    const text = logged.join('\n');
    expect(text).toContain('relayed');
    expect(text).toContain('relay failed');
    const secrets = [
      samples.recipient,
      samples.usdc,
      toBase58(relayer.address),
      '123456789',
      '111111',
      '198.51.100.7',
      signature!,
    ];
    for (const secret of secrets) expect(text).not.toContain(secret);
  });

  it('keeps the address of its node, which may hold a key, out of answers and the log', async () => {
    await listen();
    const address = 'https://node.example/?api-key=hush';
    node.trouble = new SolanaRpcError(`Internal error at ${address}`, -32603, { url: address });
    node.balance = () => Promise.reject(new SolanaNodeError('no answer', { cause: address }));
    node.rent = () => Promise.reject(new TypeError(`Failed to parse URL from ${address}`));
    const answers = [
      await post('relay', withdrawal()),
      await post('deposit', { payload: samples['deposit-sol'].payload }),
      await read(),
      await read('/health'),
    ];
    expect(answers.map((a) => a.status)).toEqual([503, 503, 503, 200]);
    const said = (await Promise.all(answers.map((a) => a.text()))).join('\n');
    expect(logged.join('\n')).toContain('node trouble');
    expect(said + logged.join('\n')).not.toMatch(/hush|node\.example/);
    expect(said).not.toMatch(/Internal error|at .*\.ts/);
  });
});
