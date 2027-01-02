import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeFunctionData } from 'viem';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { moorPoolAbi, moorRelayAbi, moorSolanaOrdersAbi } from '@moor/contracts';

import { GAS_HEADROOM, RELAY_GAS, neededFee } from '../src/fee';
import { createLogger } from '../src/log';
import { NATIVE_FEE_KEY, Relayer } from '../src/relayer';
import type { ChainConfig } from '../src/config';
import type { ChainRuntime } from '../src/relayer';
import { createRelayServer } from '../src/server';
import { createStatsServer } from '../src/stats';
import { parseRelayRequest } from '../src/validate';
import {
  CHAIN_ID,
  FEE,
  FakeChain,
  GWEI,
  POOL,
  ONE_TIME,
  RECIPIENT,
  RELAYER,
  ROUTER,
  TOKEN_IN,
  TOKEN_OUT,
  chainConfig,
  relayBody,
  swapRelayBody,
  ORDERS,
  solanaOrderBody,
  termsRelayBody,
  testSealing,
} from './helpers';

let server: Server | undefined;
let logs: string[] = [];

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
  logs = [];
});

const statementOf = (groups: number) =>
  groups < 5 ? null : { groups: 5, digest: '0xd1' as const, signature: '0x51' as const };

async function start(
  chain = new FakeChain(),
  limits = { relay: 100, read: 100 },
  config: ChainConfig = chainConfig,
  pauseFile: string | null = null,
  otherChains: [number, ChainRuntime][] = [],
  trustProxyHops = 0,
) {
  const log = createLogger('debug', (line) => logs.push(line));
  const chains = new Map<number, ChainRuntime>([
    [CHAIN_ID, { config, backend: chain }],
    ...otherChains,
  ]);
  const relayer = new Relayer({ chains, minDeadlineSeconds: 60, confirmations: 1, log });
  server = createRelayServer({
    relayer,
    chains,
    relayRateLimit: limits.relay,
    readRateLimit: limits.read,
    sealing: testSealing(relayer),
    forwarder: null,
    forwardRateLimit: 100,
    sealedRateLimit: 100,
    sealedRelayRateLimit: 100,
    trustProxyHops,
    log,
    pauseFile,
    lists: new Map([[CHAIN_ID, { statement: (groups) => Promise.resolve(statementOf(groups)) }]]),
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('no port');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { base, chain, post, relayer };
}

async function errorOf(response: Response) {
  const json = (await response.json()) as {
    error: { code: string; reason?: string; requiredFee?: string };
  };
  return { status: response.status, ...json.error };
}

describe('GET /fees and /health', () => {
  it('asks the chain once for everyone who asks at the same moment', async () => {
    const chain = new FakeChain();
    const balance = chain.balance.bind(chain);
    let asked = 0;
    chain.balance = async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 30));
      return balance();
    };
    const { base } = await start(chain);
    const answers = await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/health`)));
    expect(answers.every((answer) => answer.ok)).toBe(true);
    expect(asked).toBe(1);
  });

  it('serves the fee document the app reads, with CORS', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/fees`);
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    const fees = { [String(CHAIN_ID)]: { [NATIVE_FEE_KEY]: FEE.toString() } };
    const body = (await response.json()) as { document: string };
    expect(body).toMatchObject({ version: 1, fees });
    expect(JSON.parse(body.document)).toMatchObject({ version: 1, fees, forwards: false });
  });

  it('reports readiness without balances', async () => {
    const { base, chain } = await start();
    chain.feeQuote = { ...chain.feeQuote, gasPrice: 100n * GWEI };
    const body = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: 'degraded',
      api: 'v1',
      relayer: RELAYER,
      chains: [{ chainId: CHAIN_ID, pools: [POOL], fee: FEE.toString(), ready: false }],
    });
  });

  it('answers in time for every chain while the node of one does not', async () => {
    const stuck = new FakeChain();
    stuck.fees = () => new Promise(() => {});
    const { base } = await start(undefined, undefined, undefined, null, [
      [56, { config: { ...chainConfig, chainId: 56 }, backend: stuck }],
    ]);
    // An app waits four seconds for this answer, and without it offers the relayer on no chain at all.
    const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3_500) });
    expect(await response.json()).toMatchObject({
      status: 'degraded',
      chains: [
        { chainId: CHAIN_ID, ready: true },
        { chainId: 56, ready: false },
      ],
    });
  });

  it('keeps a quiet connection longer than a tunnel in front does, and no other', async () => {
    const quiet = async (hops: number) => {
      const { base } = await start(undefined, undefined, undefined, null, [], hops);
      const { headers } = await fetch(`${base}/health`);
      server!.closeAllConnections();
      return headers.get('keep-alive');
    };
    expect(await quiet(0)).toBe('timeout=5');
    expect(await quiet(1)).toBe('timeout=120');
  });

  it('answers a CORS preflight', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/v1/relay`, { method: 'OPTIONS' });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toContain('POST');
    expect(response.headers.get('access-control-allow-headers')).toBe('content-type');
  });
});

describe('POST /v1/relay', () => {
  it('simulates, sends from the hot wallet and tracks the job to confirmed', async () => {
    const { base, chain, post } = await start();
    const response = await post(relayBody());
    expect(response.status).toBe(200);
    const { id, txHash } = (await response.json()) as { id: string; txHash: string };
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(chain.sent).toHaveLength(1);
    const sent = chain.sent[0]!;
    expect(sent.call.to).toBe(POOL);
    expect(sent.gas).toBe(720_000n);
    expect(sent.maxFeePerGas).toBe(4n * GWEI);
    const { functionName, args } = decodeFunctionData({ abi: moorPoolAbi, data: sent.call.data });
    if (functionName !== 'transact') throw new Error('not a transact call');
    expect(args[1].relayerFee).toBe(FEE);
    expect(args[0].nullifiers).toEqual([11n, 12n, 13n]);
    // The simulation runs at the gas price the transaction pays, not at zero.
    expect(chain.simulatedWith).toEqual([
      { maxFeePerGas: 4n * GWEI, maxPriorityFeePerGas: GWEI },
      { maxFeePerGas: 4n * GWEI, maxPriorityFeePerGas: GWEI },
    ]);

    const status = async () =>
      (await (await fetch(`${base}/v1/status/${id}`)).json()) as Record<string, unknown>;
    expect(await status()).toEqual({ id, status: 'submitted', txHash });
    chain.mine();
    await new Promise((r) => setTimeout(r, 20));
    expect(await status()).toEqual({ id, status: 'confirmed', txHash, blockNumber: '7' });

    const text = logs.join('\n');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('ab'.repeat(64));
  });

  it('sends through the relay router when the chain has one, naming the pool', async () => {
    const router = '0x00000000000000000000000000000000000000bb';
    const { chain, post } = await start(undefined, undefined, { ...chainConfig, router });
    chain.burnBps = 1_000n;
    expect((await post(relayBody())).status).toBe(200);
    const sent = chain.sent[0]!;
    expect(sent.call.to).toBe(router);
    expect(sent.call.pool).toBe(POOL);
    const { functionName, args } = decodeFunctionData({
      abi: moorRelayAbi,
      data: sent.call.data,
    });
    if (functionName !== 'transact') throw new Error('not a router transact call');
    expect(args[1].relayerFee).toBe(FEE);
    expect(args[3]).toBe(FEE);
    // Twice the tenth of the fee that burns now, so a price that moves meanwhile does not fail the relay.
    expect(args[4]).toBe(FEE / 5n);
  });

  it('lets a router that burns nothing burn nothing', async () => {
    const { chain, post } = await start(undefined, undefined, { ...chainConfig, router: ROUTER });
    expect((await post(relayBody())).status).toBe(200);
    const { args } = decodeFunctionData({ abi: moorRelayAbi, data: chain.sent[0]!.call.data });
    expect(args?.at(-1)).toBe(0n);
  });

  it('knows a retry by its transaction, whatever the burn has come to since', async () => {
    const { chain, post } = await start(undefined, undefined, { ...chainConfig, router: ROUTER });
    chain.burnBps = 1_000n;
    const first = (await (await post(relayBody())).json()) as { id: string };
    chain.burnBps = 2_000n;
    const again = (await (await post(relayBody())).json()) as { id: string };
    expect(again.id).toBe(first.id);
    expect(chain.sent).toHaveLength(1);
  });

  it('knows a retry even when it would turn the same transaction down now', async () => {
    const routed = { ...chainConfig, router: ROUTER, maxFee: FEE * 2n };
    const { chain, post, relayer } = await start(undefined, undefined, routed);
    const first = (await (await post(relayBody())).json()) as { id: string };
    relayer.setFee(CHAIN_ID, FEE * 2n);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
    try {
      const fresh = await post(relayBody({ deadline: '1900000900' }));
      expect(await errorOf(fresh)).toMatchObject({ code: 'fee_too_low' });
      chain.burnOf = () => Promise.reject(new Error('the node is gone'));
      const again = (await (await post(relayBody())).json()) as { id: string };
      expect(again.id).toBe(first.id);
      expect(chain.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the same job for the same transaction and refuses another spending the same notes', async () => {
    const { chain, post } = await start();
    const first = (await (await post(relayBody())).json()) as { id: string };
    const again = (await (await post(relayBody())).json()) as { id: string };
    expect(again.id).toBe(first.id);
    const conflicting = await post(relayBody({ refund: '0', relayerFee: (FEE + 1n).toString() }));
    expect(await errorOf(conflicting)).toMatchObject({ status: 409, code: 'conflict' });
    expect(chain.sent).toHaveLength(1);
  });

  it.each([
    ['a deposit', { extAmount: '5' }, 400, 'unsupported_transaction'],
    ['a relayer other than zero', { relayer: RELAYER }, 400, 'relayer_must_be_zero'],
    ['a fee below the quote', { relayerFee: (FEE - 1n).toString() }, 400, 'fee_too_low'],
    ['a deadline too close', { deadline: '1900000030' }, 400, 'deadline_too_soon'],
    [
      'a ciphertext hash that does not match',
      {
        ciphertextHashes: Array.from({ length: 5 }, () => '0x' + '00'.repeat(32)),
      },
      400,
      'ciphertext_mismatch',
    ],
  ])('refuses %s', async (_name, overrides, status, code) => {
    const { chain, post } = await start();
    expect(await errorOf(await post(relayBody(overrides)))).toMatchObject({ status, code });
    expect(chain.sent).toHaveLength(0);
  });

  it('reports the fee it needs', async () => {
    const { post } = await start();
    const error = await errorOf(await post(relayBody({ relayerFee: '1' })));
    expect(error.requiredFee).toBe(FEE.toString());
  });

  it('refuses an unknown chain or pool', async () => {
    const { post } = await start();
    expect(await errorOf(await post({ ...relayBody(), chainId: 1 }))).toMatchObject({
      code: 'unsupported_chain',
    });
    expect(
      await errorOf(
        await post({ ...relayBody(), pool: '0x00000000000000000000000000000000000000bb' }),
      ),
    ).toMatchObject({ code: 'unsupported_pool' });
  });

  it('passes on the revert the simulation found and sends nothing', async () => {
    const chain = new FakeChain();
    chain.revert = 'NullifierAlreadySpent';
    const { post } = await start(chain);
    expect(await errorOf(await post(relayBody()))).toEqual({
      status: 422,
      code: 'simulation_failed',
      message: 'the pool would revert with NullifierAlreadySpent',
      reason: 'NullifierAlreadySpent',
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('refuses while gas is above its limit, below cost, or the hot wallet is short', async () => {
    // A price serves for a second, so the clock moves on along with it.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const later = () => vi.setSystemTime(Date.now() + 1_000);
    const chain = new FakeChain();
    const { post } = await start(chain);
    chain.feeQuote = {
      gasPrice: 60n * GWEI,
      maxFeePerGas: 120n * GWEI,
      maxPriorityFeePerGas: GWEI,
    };
    expect(await errorOf(await post(relayBody()))).toMatchObject({
      status: 503,
      code: 'gas_price_too_high',
    });
    chain.feeQuote = { gasPrice: 5n * GWEI, maxFeePerGas: 10n * GWEI, maxPriorityFeePerGas: GWEI };
    later();
    expect(await errorOf(await post(relayBody()))).toMatchObject({
      status: 400,
      code: 'fee_too_low',
      requiredFee: (720_000n * 5n * GWEI).toString(),
    });
    chain.feeQuote = { gasPrice: 2n * GWEI, maxFeePerGas: 4n * GWEI, maxPriorityFeePerGas: GWEI };
    chain.wallet = 1000n;
    later();
    // A node turns down what the wallet could not pay for, as it does a transaction that would revert.
    chain.revert = undefined;
    expect(await errorOf(await post(relayBody()))).toMatchObject({
      status: 503,
      code: 'insufficient_relayer_balance',
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('takes the least it publishes for a transaction as large as that is figured on', async () => {
    const chain = new FakeChain();
    chain.feeQuote = { gasPrice: 2n * GWEI, maxFeePerGas: 3n * GWEI, maxPriorityFeePerGas: GWEI };
    const published = neededFee({
      gasPrice: 2n * GWEI,
      gasPerRelay: RELAY_GAS,
      marginPercent: 10n,
      burnBps: 0,
    });
    chain.gas = RELAY_GAS;
    const { post } = await start(chain);
    expect((await post(relayBody({ relayerFee: published.toString() }))).status).toBe(200);
  });

  it('caps the fee per gas it offers at its own limit', async () => {
    const chain = new FakeChain();
    chain.feeQuote = {
      gasPrice: 2n * GWEI,
      maxFeePerGas: 80n * GWEI,
      maxPriorityFeePerGas: 90n * GWEI,
    };
    chain.gas = 40_000n;
    const { post } = await start(chain);
    expect((await post(relayBody())).status).toBe(200);
    expect(chain.sent[0]!.maxFeePerGas).toBe(50n * GWEI);
  });

  describe('native coin for an account with code', () => {
    const contract = '0x00000000000000000000000000000000000000c0';
    const delegated = '0x00000000000000000000000000000000000000d0';
    const reverted = {
      status: 'reverted',
      blockNumber: 9n,
      gasUsed: 1n,
      effectiveGasPrice: 1n,
    } as const;
    /** A withdrawal of native coin that spends notes of its own. */
    const payout = (recipient: string, seed: number, extData = {}) =>
      relayBody(
        { extAmount: '-1000', recipient, ...extData },
        [0, 1, 2].map((i) => `${seed * 10 + i}`),
      );
    const settled = () => new Promise((r) => setTimeout(r, 20));

    it('is relayed like any other, a refund included', async () => {
      const chain = new FakeChain();
      chain.codes.set(contract, '0x6000');
      chain.codes.set(delegated, `0xef0100${'11'.repeat(20)}`);
      const { post } = await start(chain);
      expect((await post(payout(contract, 1))).status).toBe(200);
      expect((await post(payout(delegated, 2, { refund: '5', token: POOL }))).status).toBe(200);
      expect(chain.sent).toHaveLength(2);
    });

    it('is still paid after payouts to it reverted, which the agent does not pause over', async () => {
      const chain = new FakeChain();
      chain.codes.set(contract, '0x6000');
      chain.receipt = reverted;
      chain.mine();
      const { post, relayer } = await start(chain);
      for (let n = 1; n <= 6; n++) {
        expect((await post(payout(contract, n))).status).toBe(200);
        await settled();
      }
      expect(relayer.stats()).toMatchObject({ failed: 6, consecutiveFailures: 0 });
      // A payout to a plain account runs no code but the pool's, so one that reverts does count.
      expect((await post(payout(delegated, 7))).status).toBe(200);
      await settled();
      expect(relayer.stats()).toMatchObject({ failed: 7, consecutiveFailures: 1 });
    });
  });

  it('relays a Private Swap as Pool.swap with its swap data and surplus ciphertext', async () => {
    const { chain, post } = await start();
    const body = swapRelayBody();
    const response = await post(body);
    expect(response.status).toBe(200);
    const { functionName, args } = decodeFunctionData({
      abi: moorPoolAbi,
      data: chain.sent[0]!.call.data,
    });
    if (functionName !== 'swap') throw new Error('not a swap call');
    expect(args[1].token).toBe(TOKEN_IN);
    expect(args[1].extAmount).toBe(-998n);
    expect(args[2]).toEqual({
      tokenOut: TOKEN_OUT,
      minOut: 1000n,
      path: body.swapData.path,
      surplusP: 12345n,
      surplusCiphertextHash: body.swapData.surplusCiphertextHash,
    });
    expect(args[3]).toHaveLength(5);
    expect(args[4]).toBe(body.surplusCiphertext);
  });

  it('relays a native-coin swap input: it pays nobody outside the pool', async () => {
    const { chain, post } = await start();
    const body = swapRelayBody({ path: `0x${'ee'.repeat(20)}000bb8${TOKEN_OUT.slice(2)}` });
    body.extData.token = '0x0000000000000000000000000000000000000000';
    expect((await post(body)).status).toBe(200);
    expect(chain.sent).toHaveLength(1);
  });

  it('refuses swap data that does not match its hash, or a surplus ciphertext that does not', async () => {
    const { chain, post } = await start();
    const tampered = swapRelayBody();
    tampered.swapData.minOut = '1';
    expect(await errorOf(await post(tampered))).toMatchObject({
      status: 400,
      code: 'bad_request',
    });
    const wrongSurplus = swapRelayBody();
    wrongSurplus.surplusCiphertext = `0x${'0e'.repeat(316)}`;
    expect(await errorOf(await post(wrongSurplus))).toMatchObject({ code: 'ciphertext_mismatch' });
    const hashWithoutData = relayBody({ swapDataHash: `0x${'01'.repeat(32)}` });
    expect(await errorOf(await post(hashWithoutData))).toMatchObject({ code: 'bad_request' });
    const { surplusCiphertext: _, ...halfSwap } = swapRelayBody();
    expect(await errorOf(await post(halfSwap))).toMatchObject({ code: 'bad_request' });
    expect(chain.sent).toHaveLength(0);
  });

  it('passes on a swap the simulation finds would revert below minOut and sends nothing', async () => {
    const chain = new FakeChain();
    chain.revert = 'Too little received';
    const { post } = await start(chain);
    expect(await errorOf(await post(swapRelayBody()))).toMatchObject({
      status: 422,
      code: 'simulation_failed',
      reason: 'Too little received',
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('refuses a swap whose simulated output runs too close to minOut', async () => {
    const chain = new FakeChain();
    const { post } = await start(chain);
    chain.swapOut = 1_000n;
    expect(await errorOf(await post(swapRelayBody()))).toMatchObject({
      status: 422,
      code: 'simulation_failed',
      reason: 'slippage_too_tight',
    });
    expect(chain.sent).toHaveLength(0);
    // The test margin is 10 bps: 1001 clears a minOut of 1000.
    chain.swapOut = 1_001n;
    expect((await post(swapRelayBody())).status).toBe(200);
    expect(chain.sent).toHaveLength(1);
  });

  it('takes notes again after a swap of them reverted, which the agent does not pause over', async () => {
    const chain = new FakeChain();
    chain.receipt = { status: 'reverted', blockNumber: 9n, gasUsed: 1n, effectiveGasPrice: 1n };
    chain.mine();
    const { post, relayer } = await start(chain);
    for (const minOut of ['1000', '900', '800', '700']) {
      expect((await post(swapRelayBody({ minOut }))).status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(relayer.stats()).toMatchObject({ failed: 4, consecutiveFailures: 0 });
    // A private send runs nothing outside the pool, so one that reverts does count.
    expect((await post(relayBody({}, ['31', '40', '41']))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(relayer.stats()).toMatchObject({ failed: 5, consecutiveFailures: 1 });
  });

  it('answers a repeated request that arrives while the first is still pending with the same sent job', async () => {
    const chain = new FakeChain();
    const relayer = new Relayer({
      chains: new Map([[CHAIN_ID, { config: chainConfig, backend: chain }]]),
      minDeadlineSeconds: 60,
      confirmations: 1,
      log: createLogger('error', () => undefined),
    });
    const request = parseRelayRequest(relayBody());
    const [first, second] = await Promise.all([relayer.relay(request), relayer.relay(request)]);
    expect(second.id).toBe(first.id);
    expect(second.txHash).toBeDefined();
    expect(chain.sent).toHaveLength(1);
  });

  it('drops a request that waited in the queue longer than a wallet waits for an answer', async () => {
    const chain = new FakeChain();
    let now = 1_000_000;
    let unblock: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    const relayer = new Relayer({
      chains: new Map([[CHAIN_ID, { config: chainConfig, backend: chain }]]),
      minDeadlineSeconds: 60,
      confirmations: 1,
      log: createLogger('error', () => undefined),
      now: () => now,
    });
    // The stake is topped up from the same wallet, and has it to itself.
    void relayer.exclusive(CHAIN_ID, () => blocked);
    const dropped = expect(
      relayer.relay(parseRelayRequest(relayBody({}, ['51', '52', '53']))),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await new Promise((r) => setTimeout(r, 5));
    now += 6_000;
    unblock();
    await dropped;
    expect(chain.sent).toHaveLength(0);
  });

  describe('with many requests at once', () => {
    /** A relayer on a chain whose simulations wait until the test lets them go. */
    const crowd = (chain: FakeChain) => {
      const relayer = new Relayer({
        chains: new Map([[CHAIN_ID, { config: chainConfig, backend: chain }]]),
        minDeadlineSeconds: 60,
        confirmations: 1,
        log: createLogger('error', () => undefined),
      });
      const checking = { now: 0, most: 0, held: [] as (() => void)[] };
      const simulate = chain.simulate.bind(chain);
      chain.simulate = async (...call) => {
        checking.most = Math.max(checking.most, ++checking.now);
        await new Promise<void>((resolve) => checking.held.push(resolve));
        checking.now--;
        return simulate(...call);
      };
      const ask = (n: number) =>
        relayer.relay(parseRelayRequest(relayBody({}, [`${n}1`, `${n}2`, `${n}3`])));
      const soon = () => new Promise((r) => setTimeout(r, 5));
      return { checking, ask, soon };
    };

    it('checks and sends them side by side, in one order', async () => {
      const chain = new FakeChain();
      const { checking, ask, soon } = crowd(chain);
      const sending = { now: 0, most: 0 };
      const send = chain.send.bind(chain);
      chain.send = async (...call) => {
        sending.most = Math.max(sending.most, ++sending.now);
        await soon();
        sending.now--;
        return send(...call);
      };
      const jobs = Promise.all([1, 2, 3, 4].map(ask));
      await soon();
      expect(checking.now).toBe(4);
      checking.held.forEach((go) => go());
      const hashes = (await jobs).map((job) => job.txHash);
      expect(new Set(hashes).size).toBe(4);
      expect(sending.most).toBe(4);
      expect(hashes).toEqual([...hashes].sort());
    });

    it('asks the node about a few at first, and about more while it keeps up', async () => {
      const { checking, ask, soon } = crowd(new FakeChain());
      const jobs = Promise.all(Array.from({ length: 20 }, (_, i) => ask(i + 1)));
      await soon();
      expect(checking.now).toBe(5);
      let done = false;
      void jobs.then(() => (done = true));
      while (!done) {
        checking.held.splice(0).forEach((go) => go());
        await soon();
      }
      expect(checking.most).toBe(10);
    });

    it('asks for the price of gas and the balance once for all it looks at together', async () => {
      const chain = new FakeChain();
      const asked = { fees: 0, balance: 0, time: 0 };
      const answering = () => new Promise((r) => setTimeout(r, 2));
      const [fees, balance, time] = [
        chain.fees.bind(chain),
        chain.balance.bind(chain),
        chain.blockTimestamp.bind(chain),
      ];
      chain.fees = async () => {
        asked.fees++;
        await answering();
        return fees();
      };
      chain.balance = async () => {
        asked.balance++;
        await answering();
        return balance();
      };
      chain.blockTimestamp = async () => {
        asked.time++;
        await answering();
        return time();
      };
      const { checking, ask, soon } = crowd(chain);
      const jobs = Promise.all([1, 2, 3, 4].map(ask));
      while (checking.held.length < 4) await soon();
      expect(asked).toEqual({ fees: 1, balance: 1, time: 1 });
      checking.held.forEach((go) => go());
      await jobs;
    });

    it('answers everyone it has no room for within the time a wallet waits', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => void vi.useRealTimers());
      const { checking, ask, soon } = crowd(new FakeChain());
      const jobs = Promise.allSettled(Array.from({ length: 30 }, (_, i) => ask(i + 1)));
      await soon();
      vi.setSystemTime(Date.now() + 5_001);
      let done = false;
      void jobs.then(() => (done = true));
      while (!done) {
        checking.held.splice(0).forEach((go) => go());
        await soon();
      }
      const codes = (await jobs).map((job) =>
        job.status === 'fulfilled' ? 'sent' : (job.reason as { code: string }).code,
      );
      expect(codes.filter((code) => code === 'sent')).toHaveLength(5);
      expect(codes.filter((code) => code === 'unavailable')).toHaveLength(25);
    });

    it('asks once what many equal fees burn', async () => {
      const chain = new FakeChain();
      const burnOf = chain.burnOf.bind(chain);
      let asked = 0;
      chain.burnOf = async (...of) => {
        asked++;
        await new Promise((r) => setTimeout(r, 2));
        return burnOf(...of);
      };
      const relayer = new Relayer({
        chains: new Map([
          [CHAIN_ID, { config: { ...chainConfig, router: ROUTER }, backend: chain }],
        ]),
        minDeadlineSeconds: 60,
        confirmations: 1,
        log: createLogger('error', () => undefined),
      });
      const jobs = await Promise.all(
        [1, 2, 3].map((n) =>
          relayer.relay(parseRelayRequest(relayBody({}, [`${n}1`, `${n}2`, `${n}3`]))),
        ),
      );
      expect(jobs).toHaveLength(3);
      expect(asked).toBe(1);
    });

    it('counts what is on its way against the wallet, until it is mined', async () => {
      const chain = new FakeChain();
      const { checking, ask, soon } = crowd(chain);
      const relay = async (n: number) => {
        const job = ask(n);
        // Caught again below; by then it may already have failed.
        job.catch(() => undefined);
        await soon();
        checking.held.splice(0).forEach((go) => go());
        return job;
      };
      const each = ((chain.gas * GAS_HEADROOM) / 100n) * chain.feeQuote.maxFeePerGas;
      const floor = RELAY_GAS * chain.feeQuote.maxFeePerGas;
      chain.wallet = chainConfig.minBalance + (each > floor ? each : floor) + each / 2n;
      expect((await relay(1)).status).toBe('submitted');
      await expect(relay(2)).rejects.toMatchObject({ code: 'insufficient_relayer_balance' });
      chain.mine();
      await soon();
      expect((await relay(3)).txHash).toBeDefined();
    });

    it('sends the others when one of them is refused', async () => {
      const chain = new FakeChain();
      const { checking, ask, soon } = crowd(chain);
      const send = chain.send.bind(chain);
      let calls = 0;
      chain.send = (...call) =>
        calls++ === 0 ? Promise.reject(new Error('nonce too low')) : send(...call);
      const jobs = Promise.allSettled([1, 2, 3].map(ask));
      await soon();
      checking.held.forEach((go) => go());
      expect((await jobs).map((job) => job.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    });
  });

  it('gives a wallet that can wait a place in line, and says later why it was not sent', async () => {
    const chain = new FakeChain();
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const simulate = chain.simulate.bind(chain);
    chain.simulate = async (...call) => {
      await answered;
      return simulate(...call);
    };
    const { base } = await start(chain);
    const response = await fetch(`${base}/v1/relay?queue=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(relayBody()),
    });
    const ticket = (await response.json()) as { id: string };
    expect(response.status).toBe(200);
    expect(ticket).toEqual({ id: ticket.id, queued: true });
    const status = async (): Promise<unknown> =>
      (await fetch(`${base}/v1/status/${ticket.id}`)).json();
    expect(await status()).toEqual({ id: ticket.id, status: 'pending' });
    chain.revert = 'NullifierAlreadySpent';
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(await status()).toMatchObject({
      ...{ status: 'failed', code: 'dropped' },
      error: { code: 'simulation_failed', reason: 'NullifierAlreadySpent' },
    });
  });

  it('marks a reverted transaction failed', async () => {
    const chain = new FakeChain();
    chain.receipt = { status: 'reverted', blockNumber: 9n, gasUsed: 1n, effectiveGasPrice: 1n };
    const { base, post } = await start(chain);
    const { id } = (await (await post(relayBody())).json()) as { id: string };
    chain.mine();
    await new Promise((r) => setTimeout(r, 20));
    expect(await (await fetch(`${base}/v1/status/${id}`)).json()).toMatchObject({
      status: 'failed',
      code: 'reverted',
    });
  });

  it.each([
    ['malformed JSON', '{', 'bad_request'],
    ['a missing field', { ...relayBody(), ciphertexts: undefined }, 'bad_request'],
    ['an extra field', { ...relayBody(), note: 'hi' }, 'bad_request'],
    [
      'a short proof',
      { ...relayBody(), transaction: { ...relayBody().transaction, proof: '0x00' } },
      'bad_request',
    ],
  ])('refuses %s', async (_name, body, code) => {
    const { post } = await start();
    expect(await errorOf(await post(body))).toMatchObject({ status: 400, code });
  });

  it('refuses a body over the size limit and a body that is not JSON', async () => {
    const { post } = await start();
    expect(await errorOf(await post('x'.repeat(40_000)))).toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    expect(await errorOf(await post('{}', { 'content-type': 'text/plain' }))).toMatchObject({
      status: 415,
      code: 'unsupported_media_type',
    });
  });

  it('answers 413 to a streamed body as soon as it passes the limit', async () => {
    const { base } = await start();
    const url = new URL(`${base}/v1/relay`);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: url.hostname, port: url.port, path: url.pathname, method: 'POST' },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on('error', reject);
      req.setHeader('content-type', 'application/json');
      // Chunked, with no content-length, and never ended: only an early answer settles this.
      req.write('x'.repeat(40_000));
    });
    expect(status).toBe(413);
  });

  it('rate limits relay requests per client', async () => {
    const { post } = await start(new FakeChain(), { relay: 2, read: 100 });
    await post(relayBody());
    await post(relayBody());
    const third = await post(relayBody());
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('a withdrawal that ends on Solana', () => {
  const serving: ChainConfig = { ...chainConfig, router: ROUTER, solanaOrders: ORDERS };
  const startServing = () => {
    const chain = new FakeChain();
    chain.routerFee = (FEE * 102n) / 100n;
    return start(chain, undefined, serving);
  };

  it('goes through the order contract with the terms as they are', async () => {
    const { chain, post } = await startServing();
    const body = solanaOrderBody();
    expect((await post(body)).status).toBe(200);
    expect(chain.sent[0]!.call.to).toBe(ORDERS);
    const { functionName, args } = decodeFunctionData({
      abi: moorSolanaOrdersAbi,
      data: chain.sent[0]!.call.data,
    });
    if (functionName !== 'relay') throw new Error('not a relay call');
    expect(args[1].recipient).toBe(ONE_TIME);
    expect(args[3]).toMatchObject({
      fee: FEE,
      maxBridgeBps: 4n,
      minTake: 5000n,
      receiver: `0x${'5b'.repeat(32)}`,
      deadline: 1_900_000_600n,
    });
    expect(args[4]).toBe(FEE);
    // The same request again gets the same job, not a second transaction.
    expect((await post(body)).status).toBe(200);
    expect(chain.sent).toHaveLength(1);
  });

  it('refuses another contract, a low fee, and sales with no room for a price move', async () => {
    const { chain, post } = await startServing();
    const other = solanaOrderBody();
    other.solanaOrder.contract = ROUTER;
    expect(await errorOf(await post(other))).toMatchObject({ reason: 'solana_orders_required' });
    const low = solanaOrderBody({ fee: (FEE - 1n).toString() });
    expect(await errorOf(await post(low))).toMatchObject({ code: 'fee_too_low' });
    const tight = solanaOrderBody({ minStable: '1099' });
    expect(await errorOf(await post(tight))).toMatchObject({ reason: 'slippage_too_tight' });
    chain.routerFee = FEE;
    expect(await errorOf(await post(solanaOrderBody()))).toMatchObject({
      reason: 'slippage_too_tight',
    });
    expect(chain.sent).toHaveLength(0);
    // The native coin pays the fee as it is, and the stablecoin is not sold: neither has a price that could move.
    const plain = { soldForNative: '0', nativePath: '0x', stablePath: '0x', minStable: '1099' };
    expect((await post(solanaOrderBody(plain))).status).toBe(200);
  });

  it('refuses a fee outside the terms, which the contract would not take', async () => {
    const { chain, post } = await startServing();
    const body = solanaOrderBody();
    body.extData.relayerFee = '1';
    expect(await errorOf(await post(body))).toMatchObject({
      code: 'bad_request',
      message: 'extData.relayerFee must be zero with solanaOrder',
    });
    expect(chain.sent).toEqual([]);
  });

  it('refuses malformed terms, and an order on a swap', async () => {
    const { post } = await startServing();
    for (const terms of [
      { salt: '0x12' },
      { minTake: 5 },
      { extra: '1' },
      { receiver: '0x' },
      { deadline: 1_900_000_600 },
      { maxBridgeBps: undefined },
    ]) {
      expect(await errorOf(await post(solanaOrderBody(terms)))).toMatchObject({
        code: 'bad_request',
      });
    }
    const swap = { ...swapRelayBody(), solanaOrder: solanaOrderBody().solanaOrder };
    expect(await errorOf(await post(swap))).toMatchObject({ code: 'bad_request' });
  });

  it('is not served without the contract', async () => {
    const { post } = await start();
    expect(await errorOf(await post(solanaOrderBody()))).toMatchObject({
      code: 'unsupported_transaction',
      reason: 'solana_orders_required',
    });
  });
});

describe('a fee paid out of the amount', () => {
  const routed: ChainConfig = { ...chainConfig, router: ROUTER };
  const startRouted = (chain: FakeChain) => start(chain, undefined, routed);
  const routerCall = (chain: FakeChain) =>
    decodeFunctionData({ abi: moorRelayAbi, data: chain.sent.at(-1)!.call.data });

  it('relays a withdrawal with its terms, refusing on chain anything below what they state', async () => {
    const chain = new FakeChain();
    chain.routerFee = (FEE * 102n) / 100n;
    const { post } = await startRouted(chain);
    const body = termsRelayBody();
    expect((await post(body)).status).toBe(200);
    expect(chain.sent[0]!.call.to).toBe(ROUTER);
    const { functionName, args } = routerCall(chain);
    if (functionName !== 'withdraw') throw new Error('not a router withdraw call');
    expect(args[1].recipient).toBe(ONE_TIME);
    expect(args[3]).toEqual({
      recipient: RECIPIENT,
      token: TOKEN_IN,
      fee: FEE,
      sold: 40n,
      path: body.terms.path,
      salt: body.terms.salt,
    });
    expect(args[4]).toBe(FEE);
  });

  it('relays a native-coin withdrawal, which pays the fee as it is and trades nothing', async () => {
    const chain = new FakeChain();
    const { post } = await startRouted(chain);
    const native = '0x0000000000000000000000000000000000000000';
    const asIs = { token: native, sold: '0', path: '0x' };
    expect((await post(termsRelayBody(asIs, { token: native }))).status).toBe(200);
    const { functionName } = routerCall(chain);
    expect(functionName).toBe('withdraw');
  });

  it('looks for code at the recipient its terms name, not at its one-time address', async () => {
    const chain = new FakeChain();
    chain.receipt = { status: 'reverted', blockNumber: 9n, gasUsed: 1n, effectiveGasPrice: 1n };
    chain.mine();
    const { post, relayer } = await startRouted(chain);
    const native = '0x0000000000000000000000000000000000000000';
    const asIs = { token: native, sold: '0', path: '0x' };
    const pay = async (seed: number, terms = {}) => {
      const notes = [1, 2, 3].map((i) => `${seed * 10 + i}`);
      const response = await post(termsRelayBody({ ...asIs, ...terms }, { token: native }, notes));
      expect(response.status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
      return relayer.stats().consecutiveFailures;
    };
    chain.codes.set(ONE_TIME.toLowerCase(), '0x60');
    expect(await pay(6)).toBe(1);
    chain.codes.set(RECIPIENT.toLowerCase(), '0x60');
    expect(await pay(7)).toBe(1);
    // A send names no recipient: everything withdrawn is the fee.
    expect(await pay(8, { recipient: native })).toBe(2);
  });

  it('needs the relay router', async () => {
    const { chain, post } = await start();
    expect(await errorOf(await post(termsRelayBody()))).toMatchObject({
      code: 'unsupported_transaction',
      reason: 'router_required',
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('refuses terms below its quote, and a sale that only just raises the fee', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE;
    const { post } = await startRouted(chain);
    const low = termsRelayBody({ fee: (FEE - 1n).toString() });
    expect(await errorOf(await post(low))).toMatchObject({ code: 'fee_too_low' });
    expect(await errorOf(await post(termsRelayBody()))).toMatchObject({
      code: 'simulation_failed',
      reason: 'slippage_too_tight',
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('takes the fee a swap pays from its route from the simulation', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE;
    const { post } = await startRouted(chain);
    const swap = (nullifiers: string[]) => {
      const body = swapRelayBody({}, nullifiers);
      body.extData.relayerFee = '0';
      return body;
    };
    expect((await post(swap(['31', '32', '33']))).status).toBe(200);
    const { functionName, args } = routerCall(chain);
    if (functionName !== 'swap') throw new Error('not a router swap call');
    expect(args[5]).toBe(FEE);
    chain.routerFee = FEE - 1n;
    expect(await errorOf(await post(swap(['41', '42', '43'])))).toMatchObject({
      code: 'fee_too_low',
      requiredFee: FEE.toString(),
    });
    chain.revert = 'FeeBelowMinimum';
    expect(await errorOf(await post(swap(['41', '42', '43'])))).toMatchObject({
      code: 'fee_too_low',
      requiredFee: FEE.toString(),
    });
    expect(chain.sent).toHaveLength(1);
  });

  it('checks the gas against the fee the call enforces, not the one a simulation shows', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE * 100n;
    chain.gas = 1_800_000n;
    const { post } = await startRouted(chain);
    expect(await errorOf(await post(termsRelayBody()))).toMatchObject({
      code: 'fee_too_low',
      requiredFee: (2_160_000n * 2n * GWEI).toString(),
    });
    const enough = termsRelayBody({ fee: (FEE * 2n).toString() });
    expect((await post(enough)).status).toBe(200);
    expect(chain.sent).toHaveLength(1);
  });

  it('has a swap insist on the gas once that is above the quote, when its route pays enough', async () => {
    const chain = new FakeChain();
    chain.gas = 1_800_000n;
    const cost = 2_160_000n * 2n * GWEI;
    const required = (cost * 10_010n) / 10_000n;
    const { post } = await startRouted(chain);
    const body = swapRelayBody();
    body.extData.relayerFee = '0';
    chain.routerFee = required - 1n;
    expect(await errorOf(await post(body))).toMatchObject({
      code: 'fee_too_low',
      requiredFee: required.toString(),
    });
    chain.routerFee = required;
    expect((await post(body)).status).toBe(200);
    expect(routerCall(chain).args[5]).toBe(cost);
  });

  it('puts no more gas than its limit on one transaction, whatever fee it states', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE * 1_000n;
    chain.gas = 20_000_000n;
    const { post } = await startRouted(chain);
    const body = termsRelayBody({ fee: (FEE * 900n).toString() });
    expect(await errorOf(await post(body))).toMatchObject({ reason: 'too_much_gas' });
    expect(chain.sent).toHaveLength(0);
  });

  it('refuses a swap whose route only just raises the fee', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE + 1n;
    const { post } = await startRouted(chain);
    const body = swapRelayBody();
    body.extData.relayerFee = '0';
    expect(await errorOf(await post(body))).toMatchObject({ reason: 'slippage_too_tight' });
  });

  it('takes notes again after a withdrawal of them reverted on chain', async () => {
    const chain = new FakeChain();
    chain.routerFee = FEE * 2n;
    chain.receipt = { status: 'reverted', blockNumber: 9n, gasUsed: 1n, effectiveGasPrice: 1n };
    chain.mine();
    const { post } = await startRouted(chain);
    for (const terms of [{ sold: '0', path: '0x' }, {}]) {
      for (const salt of ['5a', '5b']) {
        const body = termsRelayBody({ ...terms, salt: `0x${salt.repeat(32)}` });
        expect((await post(body)).status).toBe(200);
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  });

  it('refuses malformed terms, and terms on a swap', async () => {
    const chain = new FakeChain();
    const { post } = await startRouted(chain);
    for (const terms of [{ salt: '0x12' }, { fee: 5 }, { extra: '1' }, { recipient: 'x' }]) {
      expect(await errorOf(await post(termsRelayBody(terms)))).toMatchObject({
        code: 'bad_request',
      });
    }
    const swap = { ...swapRelayBody(), terms: termsRelayBody().terms };
    expect(await errorOf(await post(swap))).toMatchObject({ code: 'bad_request' });
    expect(chain.sent).toHaveLength(0);
  });
});

describe('GET /v1/status/:id', () => {
  it('answers 404 for an unknown or malformed id', async () => {
    const { base } = await start();
    expect((await fetch(`${base}/v1/status/${'0'.repeat(32)}`)).status).toBe(404);
    expect((await fetch(`${base}/v1/status/..%2Ffees`)).status).toBe(404);
  });

  it('refuses other methods', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/fees`, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, OPTIONS');
  });
});

describe('pause switch', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses relay requests while the pause file exists, and keeps answering fees and health', async () => {
    dir = mkdtempSync(join(tmpdir(), 'relayer-pause-'));
    const pauseFile = join(dir, 'paused');
    const { base, chain, post } = await start(undefined, undefined, chainConfig, pauseFile);

    writeFileSync(pauseFile, '{"reason":"test"}\n');
    expect(await errorOf(await post(relayBody()))).toMatchObject({ status: 503, code: 'paused' });
    expect(chain.sent).toHaveLength(0);
    expect((await fetch(`${base}/fees`)).status).toBe(200);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({
      status: 'degraded',
      paused: true,
    });

    // Only a person clears it; the next request goes through at once.
    rmSync(pauseFile);
    expect((await post(relayBody())).status).toBe(200);
    expect(await (await fetch(`${base}/health`)).json()).not.toHaveProperty('paused');
  });
});

describe('a fee that follows gas', () => {
  afterEach(() => vi.useRealTimers());

  it('stays in the range, is published at once, and leaves the old quote good for 15 minutes', async () => {
    const config = { ...chainConfig, minFee: FEE, maxFee: 2n * FEE };
    const { base, post, relayer } = await start(new FakeChain(), undefined, config);
    relayer.setFee(CHAIN_ID, 100n * FEE);
    const { fees } = (await (await fetch(`${base}/fees`)).json()) as {
      fees: Record<string, Record<string, string>>;
    };
    expect(Object.values(fees[CHAIN_ID]!)).toEqual([(2n * FEE).toString()]);
    expect((await post(relayBody({ relayerFee: FEE.toString() }))).status).toBe(200);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 15 * 60_000 + 1 });
    const late = await post(relayBody({ relayerFee: FEE.toString() }, ['4', '5', '6']));
    expect(await errorOf(late)).toMatchObject({ code: 'fee_too_low' });
  });
});

describe('stats for the agent', () => {
  it('counts confirmed and failed transactions and serves them on GET /stats only', async () => {
    const chain = new FakeChain();
    const { post, relayer } = await start(chain);
    expect(relayer.stats()).toMatchObject({ submitted: 0, consecutiveFailures: 0 });

    chain.receipt = { status: 'reverted', blockNumber: 9n, gasUsed: 1n, effectiveGasPrice: 1n };
    await post(relayBody({}, ['1', '2', '3']));
    await post(relayBody({}, ['4', '5', '6']));
    chain.mine();
    await new Promise((r) => setTimeout(r, 20));
    expect(relayer.stats()).toMatchObject({ submitted: 2, failed: 2, consecutiveFailures: 2 });

    const stats = createStatsServer({
      relayer,
      relayerAddress: RELAYER,
      chainIds: [CHAIN_ID],
      pauseFile: null,
      keeper: null,
    });
    await new Promise<void>((resolve) => stats.listen(0, '127.0.0.1', resolve));
    try {
      const address = stats.address();
      if (typeof address !== 'object' || !address) throw new Error('no port');
      const url = `http://127.0.0.1:${address.port}`;
      expect(await (await fetch(`${url}/stats`)).json()).toEqual({
        relayer: RELAYER,
        chains: [CHAIN_ID],
        fees: { [CHAIN_ID]: FEE.toString() },
        paused: false,
        stakedToday: '0',
        earned: '0',
        gasPaid: '2',
        submitted: 2,
        confirmed: 0,
        failed: 2,
        consecutiveFailures: 2,
        lastConfirmed: null,
      });
      expect((await fetch(`${url}/fees`)).status).toBe(404);
      expect((await fetch(`${url}/stats`, { method: 'POST' })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => stats.close(() => resolve()));
    }
  });

  it('resets the run of failures on the next confirmed transaction', async () => {
    const chain = new FakeChain();
    const { post, relayer } = await start(chain);
    chain.receipt = new Error('timeout');
    await post(relayBody({}, ['1', '2', '3']));
    chain.mine();
    await new Promise((r) => setTimeout(r, 20));
    expect(relayer.stats().consecutiveFailures).toBe(1);

    chain.receipt = { status: 'success', blockNumber: 8n, gasUsed: 1n, effectiveGasPrice: 1n };
    const { txHash } = (await (await post(relayBody({}, ['4', '5', '6']))).json()) as {
      txHash: string;
    };
    await new Promise((r) => setTimeout(r, 20));
    expect(relayer.stats()).toMatchObject({
      confirmed: 1,
      failed: 1,
      consecutiveFailures: 0,
      lastConfirmed: { chainId: CHAIN_ID, txHash },
    });
  });
});

describe('GET /v1/list/:chain', () => {
  it('says what this relayer makes of the first so many groups', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/v1/list/${CHAIN_ID}?groups=9`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(statementOf(9));
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('has nothing for a chain it does not follow, or before the first group', async () => {
    const { base } = await start();
    for (const path of [`${CHAIN_ID}?groups=1`, '1?groups=9', 'x?groups=9'])
      expect((await fetch(`${base}/v1/list/${path}`)).status).toBe(404);
    for (const query of ['', '?groups=', '?groups=-1', '?groups=1.5', '?groups=0', '?groups=1e3'])
      expect((await fetch(`${base}/v1/list/${CHAIN_ID}${query}`)).status).toBe(400);
  });
});
