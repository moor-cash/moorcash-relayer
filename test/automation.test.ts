/** The relayer's own side of what the agent asks for: backup RPCs, and the limits it holds whoever asks. */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPublicClient, keccak256, parseTransaction } from 'viem';
import type { Hex, PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { RelayerLink } from '../src/agent/link';
import type { Peer } from '../src/agent/link';
import { SimulationError, viemBackend } from '../src/chain';
import { carryOut } from '../src/orders';
import { Outbox } from '../src/outbox';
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

  it('offers up to twice the base fee, so that a jump in the price leaves nothing waiting', async () => {
    const answers: Record<string, Answer> = {
      eth_gasPrice: { result: '0xb' },
      eth_maxPriorityFeePerGas: { result: '0x1' },
      eth_getBlockByNumber: {
        result: { number: '0x1', baseFeePerGas: '0xa', transactions: [], timestamp: '0x1' },
      },
    };
    const node = await rpc((method) => answers[method] ?? 503);
    const backend = viemBackend(
      { ...chainConfig, chainId: 31337, rpcUrls: [node.url] },
      `0x${'11'.repeat(32)}`,
    );
    expect(await backend.fees()).toEqual({
      gasPrice: 11n,
      maxFeePerGas: 21n,
      maxPriorityFeePerGas: 1n,
    });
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

  it('asks the one with too many questions again when the others are down', async () => {
    let turnedAway = 0;
    const down = await rpc(() => 503);
    const full = await rpc(() => (turnedAway++ < 1 ? 429 : { result: '0x7' }));
    const client = clientOf(new RpcPool([full.url, down.url]));
    expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(7n);
    // Once is enough for one that is down.
    expect(down.asked).toHaveLength(1);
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
      expect(hash).toBe(keccak256(raw[0]!));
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
        const { nonces, asked } = await burst(4);
        expect(nonces()).toEqual([5, 6, 7, 8]);
        // Once more after the first, which may have filled a gap from before a restart.
        expect(asked.filter((method) => method === 'eth_getTransactionCount')).toHaveLength(2);
      });

      it('is sent with the right number when the wallet sent something else in between', async () => {
        let counted = 5;
        const { send, nonces } = await burst(1, () => counted);
        // Its own 5, and a stake transaction with 6.
        counted = 7;
        await send();
        expect(nonces()).toEqual([5, 7]);
      });

      it('hands in one that was lost again, once the node had its time to count it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        onTestFinished(() => void vi.useRealTimers());
        const { send, nonces } = await burst(1);
        vi.setSystemTime(Date.now() + 10_000);
        await send();
        expect(nonces()).toEqual([5, 5, 6]);
      });
    });

    describe('that gets lost', () => {
      const price = { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };
      /**
       * A node that takes in any number from its count on and mines only numbers in a row. `lose` answers for the sends
       * it names, by their place in the order they came.
       */
      async function chainWith(lose: (nth: number) => Answer | null, ...others: string[]) {
        const pool = new Map<number, Hex>();
        const mined: Hex[] = [];
        const state = { sends: 0, full: false, oddReceipts: [] as Answer[] };
        const { url } = await rpc((method, params) => {
          if (state.full) return 429;
          if (method === 'eth_getTransactionCount')
            return { result: `0x${mined.length.toString(16)}` };
          if (method === 'eth_blockNumber') return { result: '0x10' };
          if (method === 'eth_getTransactionReceipt') {
            const odd = state.oddReceipts.shift();
            if (odd) return odd;
            const at = mined.indexOf(params[0] as Hex);
            const receipt = {
              status: '0x1',
              blockNumber: '0x10',
              gasUsed: '0x1',
              effectiveGasPrice: '0x1',
            };
            return { result: at < 0 ? null : { ...receipt, transactionHash: params[0], logs: [] } };
          }
          if (method === 'eth_getTransactionByHash') {
            const there =
              mined.includes(params[0] as Hex) || [...pool.values()].includes(params[0] as Hex);
            return { result: there ? { hash: params[0], type: '0x2' } : null };
          }
          if (method !== 'eth_sendRawTransaction') return { result: null };
          const lost = lose(state.sends++);
          if (lost) return lost;
          const raw = params[0] as Hex;
          const nonce = parseTransaction(raw).nonce ?? 0;
          if (nonce < mined.length) return { error: { code: -32000, message: 'nonce too low' } };
          if (pool.has(nonce)) return { error: { code: -32000, message: 'already known' } };
          pool.set(nonce, keccak256(raw));
          for (let next = pool.get(mined.length); next; next = pool.get(mined.length)) {
            pool.delete(mined.length);
            mined.push(next);
          }
          return { result: keccak256(raw) };
        });
        const rpcUrls = [...others, url];
        const backend = viemBackend(
          { ...chainConfig, chainId: 31337, rpcUrls },
          `0x${'11'.repeat(32)}`,
        );
        const send = (n = 0) =>
          backend.send(
            { to: RELAYER, data: `0x${(4096 + n).toString(16)}`, pool: RELAYER },
            100_000n,
            price,
          );
        return { backend, send, mined, state };
      }

      it.each([1, 5, 9])('is mined like the ones after it, one every %i s', async (every) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        onTestFinished(() => void vi.useRealTimers());
        const down = await rpc(() => 503);
        // The second one meets only nodes that are down.
        const { send, mined } = await chainWith((nth) => (nth === 1 ? 503 : null), down.url);
        const sent: Hex[] = [];
        for (let i = 0; i < 12; i++) {
          sent.push(await send(i));
          vi.setSystemTime(Date.now() + every * 1_000);
        }
        expect(mined).toEqual(sent);
      });

      it('is handed in again while its receipt is awaited, also with nothing sent after it', async () => {
        const down = await rpc(() => 503);
        const { backend, send, mined } = await chainWith(
          (nth) => (nth === 0 ? 503 : null),
          down.url,
        );
        const hash = await send();
        expect(mined).toEqual([]);
        expect((await backend.waitForReceipt(hash, 1)).status).toBe('success');
        expect(mined).toEqual([hash]);
      });

      describe('from sight: a node takes it in, says something else and does not show it yet', () => {
        const error = (code: number, message: string): Answer => ({ error: { code, message } });
        const answers: [string, Answer][] = [
          ['a dead gateway', 502],
          ['an internal error', error(-32603, 'internal error')],
          ['a lack of resources', error(-32002, 'resource unavailable')],
          ['a deadline that ran out', error(-32000, 'context deadline exceeded')],
          ['a gateway that stopped waiting', error(-32000, '504 Gateway Timeout')],
          ['that it has it', error(-32000, 'already known')],
        ];
        const cases = answers.flatMap(([what, answer]) =>
          [1, 2].flatMap((nodes) =>
            ['0x01', '0x02'].flatMap((which) =>
              [true, false].map((always) => ({ what, answer, nodes, which, always })),
            ),
          ),
        );
        it.each(cases)(
          'is sent once: $what, $nodes node(s), for $which, each time: $always',
          async ({ answer, nodes, which, always }) => {
            const taken: Hex[] = [];
            const { url } = await rpc((method, params) => {
              if (method === 'eth_getTransactionCount')
                return { result: `0x${taken.length.toString(16)}` };
              if (method !== 'eth_sendRawTransaction') return { result: null };
              const raw = params[0] as Hex;
              const { nonce = 0, data } = parseTransaction(raw);
              const isNew = nonce >= taken.length;
              if (isNew) taken.push(raw);
              if (data === which && (isNew || always)) return answer;
              return isNew
                ? { result: keccak256(raw) }
                : { error: { code: -32000, message: 'nonce too low' } };
            });
            const backend = viemBackend(
              { ...chainConfig, chainId: 31337, rpcUrls: Array<string>(nodes).fill(url) },
              `0x${'11'.repeat(32)}`,
            );
            const send = (data: Hex) =>
              backend.send({ to: RELAYER, data, pool: RELAYER }, 100_000n, price);
            const sent = [await send('0x01'), await send('0x02'), await send('0x03')];
            expect(taken.map((raw) => parseTransaction(raw).data)).toEqual([
              '0x01',
              '0x02',
              '0x03',
            ]);
            expect(taken.map((raw) => keccak256(raw))).toEqual(sent);
          },
          15_000,
        );
      });

      it.each(['header not found', 'transaction indexing is in progress'])(
        'is still followed after a node says "%s"',
        async (message) => {
          const { backend, send, state } = await chainWith(() => null);
          const hash = await send();
          state.oddReceipts = [{ error: { code: -32000, message } }];
          expect((await backend.waitForReceipt(hash, 1)).status).toBe('success');
        },
      );

      describe('to a first node that is down, and the next one refuses it', () => {
        const tooCheap: Answer = {
          error: { code: -32000, message: 'max fee per gas less than block base fee' },
        };

        it('gives its number to the next one at once, and is no longer waited for', async () => {
          const down = await rpc(() => 503);
          const { backend, send, mined } = await chainWith(
            (nth) => (nth === 1 || nth === 2 ? tooCheap : null),
            down.url,
          );
          const first = await send(1);
          const refused = await send(2);
          const waited = backend.waitForReceipt(refused, 1).catch((e: unknown) => e as Error);
          expect(mined).toEqual([first, await send(3)]);
          expect(await waited).toBeInstanceOf(Error);
        });

        it('is unsent when nobody was there to take it', async () => {
          const gone = await rpc(() => 503);
          servers.splice(-1)[0]!.close();
          const { send, mined } = await chainWith((nth) => (nth === 1 ? tooCheap : null), gone.url);
          const first = await send(1);
          await expect(send(2)).rejects.toThrow('max fee per gas');
          expect(mined).toEqual([first, await send(3)]);
        });
      });

      it('keeps its number when the next node has not seen it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        onTestFinished(() => void vi.useRealTimers());
        const raws: Hex[] = [];
        const node = async (isDown: () => boolean) => {
          const pending = new Map<number, Hex>();
          const { url } = await rpc((method, params) => {
            if (isDown()) return 503;
            if (method === 'eth_getTransactionCount') {
              let count = 0;
              while (pending.has(count)) count++;
              return { result: `0x${count.toString(16)}` };
            }
            if (method !== 'eth_sendRawTransaction') return { result: null };
            const raw = params[0] as Hex;
            raws.push(raw);
            pending.set(parseTransaction(raw).nonce ?? 0, raw);
            return { result: keccak256(raw) };
          });
          return url;
        };
        let firstIsDown = false;
        const rpcUrls = [await node(() => firstIsDown), await node(() => false)];
        const backend = viemBackend(
          { ...chainConfig, chainId: 31337, rpcUrls },
          `0x${'11'.repeat(32)}`,
        );
        const send = (data: Hex) =>
          backend.send({ to: RELAYER, data, pool: RELAYER }, 100_000n, price);
        for (const data of ['0x01', '0x02'] as const) {
          await send(data);
          vi.setSystemTime(Date.now() + 11_000);
        }
        firstIsDown = true;
        await send('0x03');
        const numberOf = new Map(
          raws.map((raw) => [parseTransaction(raw).data, parseTransaction(raw).nonce ?? 0]),
        );
        expect([...numberOf]).toEqual([
          ['0x01', 0],
          ['0x02', 1],
          ['0x03', 2],
        ]);
      });

      it('from before a restart leaves the numbers after it to those that have them', async () => {
        const pending = new Set([1, 2]);
        const nonces: number[] = [];
        const { url } = await rpc((method, params) => {
          if (method === 'eth_getTransactionCount') {
            let count = 0;
            while (pending.has(count)) count++;
            return { result: `0x${count.toString(16)}` };
          }
          if (method !== 'eth_sendRawTransaction') return { result: null };
          const { nonce = 0 } = parseTransaction(params[0] as Hex);
          nonces.push(nonce);
          pending.add(nonce);
          return { result: keccak256(params[0] as Hex) };
        });
        const backend = viemBackend(
          { ...chainConfig, chainId: 31337, rpcUrls: [url] },
          `0x${'11'.repeat(32)}`,
        );
        const send = () =>
          backend.send({ to: RELAYER, data: '0x1234', pool: RELAYER }, 100_000n, price);
        await send();
        await send();
        expect(nonces).toEqual([0, 3]);
      });

      it('is handed in again for as long as its receipt is awaited', async () => {
        vi.useFakeTimers();
        onTestFinished(() => void vi.useRealTimers());
        const sendRawTransaction = vi.fn(() => Promise.resolve(TX));
        const outbox = new Outbox(
          {
            sendRawTransaction,
            getTransactionCount: () => Promise.resolve(0),
          } as unknown as PublicClient,
          privateKeyToAccount(`0x${'11'.repeat(32)}`),
        );
        const hash = await outbox.send({ type: 'eip1559', chainId: 31337, to: RELAYER, ...price });
        const { stop } = outbox.follow(hash);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        const times = sendRawTransaction.mock.calls.length;
        expect(times).toBeGreaterThan(12);
        stop(true);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(sendRawTransaction).toHaveBeenCalledTimes(times);
      });

      it('is not given up while the nodes have too many questions', async () => {
        const down = await rpc(() => 503);
        const { backend, send, state } = await chainWith(() => null, down.url);
        const hash = await send();
        state.full = true;
        setTimeout(() => (state.full = false), 2_500);
        expect((await backend.waitForReceipt(hash, 1)).status).toBe('success');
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
