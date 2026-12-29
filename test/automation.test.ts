/** The relayer's own side of what the agent asks for: backup RPCs, and the limits it holds whoever asks. */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPublicClient, keccak256, parseTransaction } from 'viem';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { RelayerLink } from '../src/agent/link';
import type { Peer } from '../src/agent/link';
import { SimulationError, viemBackend } from '../src/chain';
import { carryOut } from '../src/orders';
import type { OrderHandlers } from '../src/orders';
import * as registry from '../src/registry';
import type { RegistryContext } from '../src/registry';
import { RpcPool } from '../src/rpc';
import { StakeKeeper } from '../src/stake';
import { RELAYER, chainConfig } from './helpers';

const TX: Hex = `0x${'ab'.repeat(32)}`;
type RpcError = { code: number; message: string; data?: unknown };
/** A number or a page is an HTTP error without a JSON-RPC answer; `status` is one that comes with it. */
type Answer =
  { result: unknown } | { error: RpcError; status?: number } | { page: string } | number;

describe('RpcPool', () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** An RPC that answers with `answer`, and keeps the methods it was asked. */
  async function rpc(answer: (method: string, params: unknown[]) => Answer) {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        const { id, method, params } = JSON.parse(body) as {
          id: number;
          method: string;
          params?: unknown[];
        };
        asked.push(method);
        const reply = answer(method, params ?? []);
        if (typeof reply === 'number' || 'page' in reply) {
          const [status, page] = typeof reply === 'number' ? [reply, 'no'] : [502, reply.page];
          res.writeHead(status, { 'content-type': 'text/html' }).end(page);
          return;
        }
        const { status = 200, ...rest } = { status: undefined, ...reply };
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...rest }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
  }
  const clientOf = (pool: RpcPool) => createPublicClient({ transport: pool.transport() });

  it('asks the next endpoint when one fails, and the preferred one first', async () => {
    const down = await rpc(() => 503);
    const up = await rpc(() => ({ result: '0x10' }));
    const pool = new RpcPool([down.url, up.url]);
    expect(await clientOf(pool).getBlockNumber({ cacheTime: 0 })).toBe(16n);
    expect(down.asked).toHaveLength(1);
    pool.prefer([1]);
    await clientOf(pool).getBlockNumber({ cacheTime: 0 });
    expect(down.asked).toHaveLength(1);
    expect(up.asked).toHaveLength(2);
  });

  it('waits a moment and asks again when every endpoint has too many questions', async () => {
    let turnedAway = 0;
    const full = await rpc(() => (turnedAway++ < 2 ? 429 : { result: '0x7' }));
    const fuller = await rpc(() => 429);
    const client = clientOf(new RpcPool([fuller.url, full.url]));
    expect(await client.getBlockNumber()).toBe(7n);
    expect(full.asked).toHaveLength(3);
  });

  it('takes a refusal as the answer instead of shopping for another', async () => {
    const refuses = await rpc(() => ({ error: { code: 3, message: 'execution reverted' } }));
    const other = await rpc(() => ({ result: '0x' }));
    const client = clientOf(new RpcPool([refuses.url, other.url]));
    await expect(client.call({ to: RELAYER })).rejects.toThrow(/reverted/);
    expect(other.asked).toEqual([]);
  });

  const BROKEN: [string, Answer][] = [
    ['is down, on a page of its own', { page: '<p>We are reverting an update.</p>' }],
    ['breaks down', { error: { code: -32603, message: 'failed to get account' } }],
    ['has had enough', { error: { code: -32000, message: 'rate limit exceeded' } }],
    ['runs out of time', { error: { code: -32002, message: 'request timed out' } }],
    ['is over its limit', { error: { code: 429, message: 'compute units exceeded' } }],
    [
      'is over its limit, by its status',
      { error: { code: -32016, message: 'over rate limit' }, status: 429 },
    ],
    [
      'has no node behind it',
      { error: { code: -32011, message: 'no backends available' }, status: 503 },
    ],
  ];

  it.each(BROKEN)('asks the next endpoint when one answers that it %s', async (_, answer) => {
    const broken = await rpc(() => answer);
    const up = await rpc(() => ({ result: '0x5208' }));
    const client = clientOf(new RpcPool([broken.url, up.url]));
    expect(await client.estimateGas({ to: RELAYER })).toBe(21_000n);
    expect(broken.asked).toHaveLength(1);
  });

  it.each(BROKEN)('does not blame the call when every endpoint %s', async (_, answer) => {
    const rpcUrls = [(await rpc(() => answer)).url, (await rpc(() => answer)).url];
    const backend = viemBackend(
      { ...chainConfig, chainId: 31337, rpcUrls },
      `0x${'11'.repeat(32)}`,
    );
    const call = { to: RELAYER, data: '0x1234', pool: RELAYER } as const;
    const fees = { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };
    const asks = [
      () => backend.estimateGas(call, fees),
      () => backend.simulate(call, fees, 100_000n),
    ];
    for (const ask of asks) {
      const error: unknown = await ask().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SimulationError);
    }
  });

  it.each<[string, Answer]>([
    ['its words', { error: { code: -32603, message: 'VM Exception: reverted' } }],
    ['its data', { error: { code: -32603, message: 'internal error', data: '0x' } }],
    [
      'its words and a status',
      { error: { code: -32000, message: 'execution reverted' }, status: 500 },
    ],
    ['having no gas left', { error: { code: -32603, message: 'EVM error: out of gas' } }],
  ])('takes a refusal for an answer, known by %s', async (_, answer) => {
    const refuses = await rpc(() => answer);
    const other = await rpc(() => ({ result: '0x5208' }));
    const rpcUrls = [refuses.url, other.url];
    const backend = viemBackend(
      { ...chainConfig, chainId: 31337, rpcUrls },
      `0x${'11'.repeat(32)}`,
    );
    const estimate = backend.estimateGas(
      { to: RELAYER, data: '0x1234', pool: RELAYER },
      { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
    );
    await expect(estimate).rejects.toBeInstanceOf(SimulationError);
    expect(other.asked).toEqual([]);
  });

  it('counts a transaction as sent when the endpoint that failed had passed it on', async () => {
    const raw: Hex = '0x02f0';
    const flaky = await rpc(() => 502);
    const second = await rpc((method) =>
      method === 'eth_sendRawTransaction'
        ? { error: { code: -32000, message: 'already known' } }
        : { result: { hash: keccak256(raw) } },
    );
    const client = clientOf(new RpcPool([flaky.url, second.url]));
    expect(await client.sendRawTransaction({ serializedTransaction: raw })).toBe(keccak256(raw));
  });

  describe('a transaction handed to the node', () => {
    const NODE: Record<string, unknown> = {
      eth_chainId: '0x7a69',
      eth_getTransactionCount: '0x5',
    };
    const refused = { error: { code: -32000, message: 'insufficient funds for gas' } };
    const brokeDown = { error: { code: -32603, message: 'internal error' } };
    const gatewayTimeout = { error: { code: -32015, message: 'gateway timeout' }, status: 504 };
    /** Sends through nodes that answer the send with `sends` and know the transaction, or do not, when asked. */
    async function send(known: boolean, ...sends: Answer[]) {
      const raw: Hex[] = [];
      const nodes = await Promise.all(
        sends.map((answer) =>
          rpc((method, params) => {
            if (method === 'eth_getTransactionByHash') {
              return { result: known ? { hash: params[0], type: '0x2' } : null };
            }
            if (method !== 'eth_sendRawTransaction') return { result: NODE[method] };
            raw.push(params[0] as Hex);
            return answer;
          }),
        ),
      );
      const rpcUrls = nodes.map((n) => n.url);
      const backend = viemBackend(
        { ...chainConfig, chainId: 31337, rpcUrls },
        `0x${'11'.repeat(32)}`,
      );
      const sent = backend.send({ to: RELAYER, data: '0x1234', pool: RELAYER }, 100_000n, {
        maxFeePerGas: 10n,
        maxPriorityFeePerGas: 1n,
      });
      const hash = await sent.catch((e: unknown) => e as Error);
      return { hash, expected: keccak256(raw[0]!), raw };
    }

    it.each([
      ['takes it in and loses the answer', true, [502]],
      ['loses the answer and does not show it yet', false, [502]],
      ['has it already, from a try whose answer was lost', true, [refused]],
      ['loses the answer, and the next one turns it down', false, [502, refused]],
      ['loses the answer, and the next one has no room', false, [502, 429]],
      ['has it already, from one that broke down', true, [brokeDown, refused]],
      ['is behind a gateway that stopped waiting', false, [gatewayTimeout]],
    ] as [string, boolean, Answer[]][])(
      'is not taken for unsent when the node %s',
      async (_, known, sends) => {
        const { hash, expected } = await send(known, ...sends);
        expect(hash).toBe(expected);
      },
    );

    it('goes to the next node when one breaks down', async () => {
      const { hash, raw } = await send(false, brokeDown, { result: TX });
      expect(hash).toBe(TX);
      expect(raw).toHaveLength(2);
    });

    it('is sent once the node has room again, and only then', async () => {
      const raw: Hex[] = [];
      let turnedAway = 0;
      const { url } = await rpc((method, params) => {
        if (method === 'eth_getTransactionCount') return { result: '0x5' };
        if (turnedAway++ < 2) return 429;
        if (method !== 'eth_sendRawTransaction') return { result: null };
        raw.push(params[0] as Hex);
        return { result: keccak256(params[0] as Hex) };
      });
      const backend = viemBackend(
        { ...chainConfig, chainId: 31337, rpcUrls: [url, url] },
        `0x${'11'.repeat(32)}`,
      );
      const hash = await backend.send({ to: RELAYER, data: '0x1234', pool: RELAYER }, 100_000n, {
        maxFeePerGas: 10n,
        maxPriorityFeePerGas: 1n,
      });
      expect(raw.map((tx) => keccak256(tx))).toEqual([hash]);
    });

    describe('right after another', () => {
      /** A node that counts what it took in only after a while, unless `counted` says otherwise. */
      async function burst(times: number, count = () => 5) {
        const raw: Hex[] = [];
        const { url, asked } = await rpc((method, params) => {
          if (method === 'eth_getTransactionCount') return { result: `0x${count().toString(16)}` };
          if (method !== 'eth_sendRawTransaction') return { result: null };
          const { nonce } = parseTransaction(params[0] as Hex);
          if (nonce! < count()) return { error: { code: -32000, message: 'nonce too low' } };
          raw.push(params[0] as Hex);
          return { result: keccak256(params[0] as Hex) };
        });
        const backend = viemBackend(
          { ...chainConfig, chainId: 31337, rpcUrls: [url] },
          `0x${'11'.repeat(32)}`,
        );
        const send = () =>
          backend.send({ to: RELAYER, data: '0x1234', pool: RELAYER }, 100_000n, {
            maxFeePerGas: 10n,
            maxPriorityFeePerGas: 1n,
          });
        for (let i = 0; i < times; i++) await send();
        const nonces = () => raw.map((tx) => parseTransaction(tx).nonce);
        return { send, nonces, asked };
      }

      it('gets the next number, though the node has yet to count the one before', async () => {
        const { nonces, asked } = await burst(3);
        expect(nonces()).toEqual([5, 6, 7]);
        expect(asked.filter((method) => method === 'eth_getTransactionCount')).toHaveLength(1);
      });

      it('is sent with the right number when the wallet sent something else in between', async () => {
        let counted = 5;
        const { send, nonces } = await burst(1, () => counted);
        // Its own 5, and a stake transaction with 6.
        counted = 7;
        await send();
        expect(nonces()).toEqual([5, 7]);
      });

      it('fills the gap a lost one left, once the node had its time to count it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        onTestFinished(() => void vi.useRealTimers());
        const { send, nonces } = await burst(1);
        vi.setSystemTime(Date.now() + 10_000);
        await send();
        expect(nonces()).toEqual([5, 5]);
      });
    });

    it.each([
      ['turns it down', [refused]],
      ['has no room for the request', [429]],
      ['breaks down, and the next one turns it down', [brokeDown, refused]],
    ] as [string, Answer[]][])(
      'is unsent when the node %s and does not know it',
      async (_, sends) => {
        expect((await send(false, ...sends)).hash).toBeInstanceOf(Error);
      },
    );
  });
});

describe('StakeKeeper', () => {
  let dir: string;
  let clock: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relayer-stake-'));
    clock = Date.now();
    vi.spyOn(registry, 'stake').mockImplementation((_ctx, _amount, beforeSend) => {
      beforeSend?.();
      return Promise.resolve(TX);
    });
    vi.spyOn(registry, 'register').mockResolvedValue(TX);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const keeper = () => {
    let last: Promise<unknown> = Promise.resolve();
    return new StakeKeeper({
      connect: () =>
        Promise.resolve({
          client: { chain: { id: 1 } },
          wallet: { account: { address: RELAYER } },
        } as unknown as RegistryContext),
      exclusive: (_chainId, task) => {
        const next = last.then(task, task);
        last = next.catch(() => undefined);
        return next;
      },
      dailyLimit: 100n,
      file: join(dir, 'stake.json'),
      now: () => clock,
    });
  };

  it('refuses more than the limit in a day, also after a restart and for two orders at once', async () => {
    const both = await Promise.allSettled([keeper().add(60n), keeper().add(0n)]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    const again = keeper();
    const pair = await Promise.allSettled([again.add(30n), again.add(30n)]);
    expect(pair.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(again.addedToday()).toBe(90n);
    clock += 24 * 60 * 60_000 + 1;
    expect(keeper().addedToday()).toBe(0n);
    await expect(keeper().add(100n)).resolves.toBe(TX);
  });

  it('counts an attempt that failed, since its transaction may still go through', async () => {
    vi.spyOn(registry, 'stake').mockImplementation((_ctx, _amount, beforeSend) => {
      beforeSend?.();
      return Promise.reject(new Error('timeout'));
    });
    await expect(keeper().add(80n)).rejects.toThrow('timeout');
    await expect(keeper().add(30n)).rejects.toThrow('over the daily limit');
  });

  it('gives the limit back when nothing was sent', async () => {
    vi.spyOn(registry, 'stake').mockRejectedValue(new Error('no gas money'));
    await expect(keeper().add(80n)).rejects.toThrow('no gas money');
    expect(keeper().addedToday()).toBe(0n);
  });

  it.each(['', '[{"at":1', '[{"at":"x","amount":"5"}]', '{}'])(
    'counts a damaged file (%j) as the full limit for a day, then recovers',
    async (text) => {
      writeFileSync(join(dir, 'stake.json'), text);
      expect(keeper().addedToday()).toBe(100n);
      await expect(keeper().add(1n)).rejects.toThrow('over the daily limit');
      clock += 24 * 60 * 60_000 + 60_000;
      await expect(keeper().add(100n)).resolves.toBe(TX);
    },
  );

  it('joins once, with at most twice the minimum', async () => {
    const state = { registered: false, minStake: 1_000n };
    vi.spyOn(registry, 'relayerState').mockImplementation(() =>
      Promise.resolve(state as unknown as Awaited<ReturnType<typeof registry.relayerState>>),
    );
    await expect(keeper().join('https://relay.example', 2_001n)).rejects.toThrow('more than twice');
    await expect(keeper().join('https://relay.example', 1_500n)).resolves.toBe(TX);
    state.registered = true;
    await expect(keeper().join('https://relay.example', 1_500n)).rejects.toThrow('already');
  });
});

describe('orders between the agent and the relayer', () => {
  function pair(handlers: Partial<OrderHandlers>) {
    const child = new EventEmitter();
    const peer: Peer = {
      connected: true,
      send: (order) => {
        // What the channel does to a message on its way.
        const copy: unknown = JSON.parse(JSON.stringify(order));
        void carryOut(copy, handlers as OrderHandlers).then(
          (answer) => answer && child.emit('message', answer),
        );
        return true;
      },
      on: (event, listener) => child.on(event, listener),
    };
    const link = new RelayerLink();
    link.attach(peer);
    return link;
  }

  it('carries fees, the RPC order and a stake with its result', async () => {
    const setFee = vi.fn();
    const preferRpc = vi.fn();
    const stake = vi.fn(() => Promise.resolve(TX));
    const link = pair({ setFee, preferRpc, stake });
    link.settings(new Map([[4663, 10n ** 15n]]), new Map([[4663, [1, 0]]]));
    expect(setFee).toHaveBeenCalledWith(4663, 10n ** 15n);
    expect(preferRpc).toHaveBeenCalledWith(4663, [1, 0]);
    await expect(link.stake('add', 5n)).resolves.toBe(TX);
    expect(stake).toHaveBeenCalledWith('add', 5n);
  });

  it('gives a restarted relayer the last settings at once', () => {
    const link = new RelayerLink();
    link.settings(new Map([[1, 9n]]), new Map());
    const sent: unknown[] = [];
    link.attach({ connected: true, send: (order) => sent.push(order) > 0, on: () => undefined });
    expect(sent).toEqual([{ type: 'settings', fees: { 1: '9' }, rpc: {} }]);
  });

  it('passes a refusal on without the RPC URL, and fails at once with no relayer', async () => {
    const link = pair({
      stake: () => Promise.reject(new Error('request to https://rpc.example/secret failed')),
    });
    await expect(link.stake('add', 5n)).rejects.toThrow(/^Error$/);
    await expect(new RelayerLink().stake('add', 5n)).rejects.toThrow('not running');
  });

  it('ignores anything that is not an order', async () => {
    expect(await carryOut({ type: 'withdraw' }, {} as OrderHandlers)).toBeUndefined();
    expect(await carryOut(null, {} as OrderHandlers)).toBeUndefined();
  });
});
