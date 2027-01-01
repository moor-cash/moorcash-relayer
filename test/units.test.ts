import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ExecutionRevertedError, TimeoutError } from 'viem';
import { describe, expect, it } from 'vitest';

import { SimulationError, simulationFailure } from '../src/chain';
import { ConfigError, loadConfig } from '../src/config';
import { LISTED_POOLS } from '../src/list/pools';
import { createLogger } from '../src/log';
import { openingFees } from '../src/opening';
import { RateLimiter } from '../src/rate-limit';
import { ValidationError, parseRelayRequest } from '../src/validate';
import { CHAIN_ID, FakeChain, GWEI, POOL, ROUTER, chainConfig, relayBody } from './helpers';

// A throwaway key for parsing tests (keccak of a label would do as well); it never signs anything.
const KEY = `0x${'42'.repeat(32)}`;

const baseEnv = () => ({
  RELAYER_CHAINS: '31337',
  RELAYER_31337_RPC_URL: 'http://127.0.0.1:8545',
  RELAYER_31337_POOLS: POOL.toLowerCase(),
  RELAYER_31337_FEE: '3000000000000000',
  RELAYER_31337_MAX_GAS_PRICE: '50000000000',
  RELAYER_PRIVATE_KEY: KEY,
});

describe('loadConfig', () => {
  it('reads an optional relay router and refuses a bad one', () => {
    const env = {
      ...baseEnv(),
      RELAYER_31337_ROUTER: '0x00000000000000000000000000000000000000bb',
    };
    expect(loadConfig(env).chains.get(31337)!.router).toBe(
      '0x00000000000000000000000000000000000000bb',
    );
    expect(() => loadConfig({ ...baseEnv(), RELAYER_31337_ROUTER: 'nope' })).toThrow(/ROUTER/);
  });

  it('builds the lists of the pools on the other chains from nodes that search old logs', () => {
    for (const [chainId, known] of LISTED_POOLS) {
      const env = Object.fromEntries(
        Object.entries(baseEnv()).map(([name, value]) => [
          name.replace('31337', String(chainId)),
          value,
        ]),
      );
      const { chains } = loadConfig({
        ...env,
        RELAYER_CHAINS: String(chainId),
        [`RELAYER_${chainId}_POOLS`]: known.pool.toLowerCase(),
      });
      expect(chains.get(chainId)!.list).toEqual(known);
      for (const node of known.nodes ?? []) expect(new URL(node).protocol).toBe('https:');
    }
    expect([...LISTED_POOLS.keys()].sort((a, b) => a - b)).toEqual([1, 56, 4_663, 8_453]);
  });

  it('knows whose short list to build, and is told otherwise by one line', () => {
    const pool = '0x00000000333a85a114daE0eC29c4A626caEcd1bd';
    const robinhood = Object.fromEntries(
      Object.entries(baseEnv()).map(([name, value]) => [name.replace('31337', '4663'), value]),
    );
    const env = { ...robinhood, RELAYER_CHAINS: '4663', RELAYER_4663_POOLS: pool };
    const list = (more: Record<string, string>) =>
      loadConfig({ ...env, ...more }).chains.get(4663)!.list;
    expect(list({})).toEqual({
      pool,
      forwarder: '0xB33e6b2CF664b53870C94F6414Fc2Bd20214fe4C',
      firstBlock: 144_984_531,
      behind: 33_000,
    });
    expect(list({ RELAYER_4663_LIST: 'off' })).toBeNull();
    expect(list({ RELAYER_4663_POOLS: POOL })).toBeNull();
    const forwarder = '0x00000000000000000000000000000000000000AA';
    expect(list({ RELAYER_4663_LIST: `${forwarder},7,20` })).toEqual({
      ...{ pool, forwarder, firstBlock: 7, behind: 20 },
    });
    for (const bad of ['on', `${forwarder},7`, 'nope,7,20', `${forwarder},x,20`])
      expect(() => list({ RELAYER_4663_LIST: bad })).toThrow(/LIST/);
  });

  it('reads chains, pools, fees and defaults', () => {
    const env: Record<string, string | undefined> = baseEnv();
    const config = loadConfig(env);
    expect(config.chains.get(31337)).toEqual({
      chainId: 31337,
      rpcUrls: ['http://127.0.0.1:8545'],
      pools: [POOL],
      router: null,
      solanaOrders: null,
      accounts: null,
      fee: 3_000_000_000_000_000n,
      minFee: 3_000_000_000_000_000n,
      maxFee: 3_000_000_000_000_000n,
      maxGasPrice: 50_000_000_000n,
      minBalance: 0n,
      swapMarginBps: 10,
      list: null,
    });
    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 8080,
      relayRateLimit: 120,
      trustProxyHops: 0,
    });
    expect(config.privateKey).toBe(KEY);
    expect(env.RELAYER_PRIVATE_KEY).toBeUndefined();
  });

  it('reads the key from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relayer-'));
    writeFileSync(join(dir, 'key'), `${KEY.slice(2)}\n`);
    const { RELAYER_PRIVATE_KEY: _, ...env } = baseEnv();
    expect(loadConfig({ ...env, RELAYER_PRIVATE_KEY_FILE: join(dir, 'key') }).privateKey).toBe(KEY);
  });

  it.each([
    ['no chains', { RELAYER_CHAINS: '' }],
    ['a bad pool', { RELAYER_31337_POOLS: '0x1234' }],
    ['a fee outside its range', { RELAYER_31337_FEE_MAX: '1' }],
    ['a stake limit without a registry', { RELAYER_STAKE_DAILY_LIMIT: '1' }],
    ['a fee with decimals', { RELAYER_31337_FEE: '0.003' }],
    ['a short key', { RELAYER_PRIVATE_KEY: '0x1234' }],
    ['both key sources', { RELAYER_PRIVATE_KEY_FILE: '/nonexistent' }],
    ['a bad port', { RELAYER_PORT: '70000' }],
  ])('refuses %s without echoing the key', (_name, change) => {
    const env = { ...baseEnv(), ...change };
    try {
      loadConfig(env);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain('42424242');
    }
  });
});

describe('parseRelayRequest', () => {
  it('turns decimal strings into bigints and lowercases bytes', () => {
    const body = relayBody({ extAmount: '-5', recipient: POOL.toLowerCase() });
    const request = parseRelayRequest(body);
    if (!('pool' in request)) throw new Error('not a transaction of the Pool');
    expect(request.extData.extAmount).toBe(-5n);
    expect(request.extData.recipient).toBe(POOL);
    expect(request.transaction.nullifiers).toEqual([11n, 12n, 13n]);
  });

  it.each([
    ['a number instead of a string', { relayerFee: 5 }],
    ['a leading zero', { relayerFee: '05' }],
    ['a negative unsigned value', { refund: '-1' }],
    ['a value past uint256', { deadline: (1n << 256n).toString() }],
    ['a bad address', { token: '0x12' }],
    ['two hashes', { ciphertextHashes: ['0x' + '00'.repeat(32), '0x' + '00'.repeat(32)] }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => parseRelayRequest(relayBody(overrides))).toThrow(ValidationError);
  });

  it('refuses odd-length hex, oversized ciphertexts and a fractional chain id', () => {
    const body = relayBody();
    expect(() => parseRelayRequest({ ...body, ciphertexts: ['0x1', '0x22', '0x33'] })).toThrow(
      ValidationError,
    );
    expect(() =>
      parseRelayRequest({ ...body, ciphertexts: ['0x' + '00'.repeat(1025), '0x22', '0x33'] }),
    ).toThrow(ValidationError);
    expect(() => parseRelayRequest({ ...body, chainId: 1.5 })).toThrow(ValidationError);
    expect(() => parseRelayRequest([])).toThrow(ValidationError);
  });
});

describe('RateLimiter', () => {
  it('counts per client within a window and starts over in the next', () => {
    let now = 0;
    const limiter = new RateLimiter(2, 60_000, () => now);
    expect(limiter.take('a')).toBe(0);
    expect(limiter.take('a')).toBe(0);
    expect(limiter.take('a')).toBe(60);
    expect(limiter.take('b')).toBe(0);
    expect(limiter.size).toBe(2);
    now = 60_000;
    expect(limiter.take('a')).toBe(0);
    expect(limiter.size).toBe(1);
  });

  it('gives one IPv6 network one allowance, however its addresses are written', () => {
    const limiter = new RateLimiter(3);
    const network = ['2001:db8:1:2::1', '2001:DB8:1:2:0:0:0:2', '2001:0db8:0001:0002::3'];
    expect(network.map((client) => limiter.take(client))).toEqual([0, 0, 0]);
    expect(limiter.take('2001:db8:1:2:ffff::4')).toBeGreaterThan(0);
    expect(limiter.take('2001:db8:1:3::1')).toBe(0);
    expect(limiter.size).toBe(2);
  });

  it('tells IPv4 clients apart also where they are written as IPv6', () => {
    const limiter = new RateLimiter(1);
    expect(limiter.take('::ffff:198.51.100.7')).toBe(0);
    expect(limiter.take('::ffff:198.51.100.8')).toBe(0);
    expect(limiter.take('198.51.100.7')).toBeGreaterThan(0);
    expect(limiter.take('fe80::1%eth0')).toBe(0);
    expect(limiter.take('fe80::2%eth1')).toBeGreaterThan(0);
  });

  it('still takes a client it has not seen when a flood has filled its table', () => {
    const limiter = new RateLimiter(30);
    for (let i = 0; i < 100_000; i++) limiter.take(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
    expect(limiter.take('198.51.100.7')).toBe(0);
    // Those beyond share counters, so the table stays bounded.
    for (let i = 0; i < 20_000; i++) limiter.take(`11.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
    expect(limiter.size).toBeLessThan(105_000);
  });
});

describe('the fee a relayer opens at', () => {
  const log = createLogger('info', () => undefined);
  const range = { ...chainConfig, minFee: 10n ** 13n, maxFee: 10n ** 16n, fee: 10n ** 13n };
  const open = (config = range, backend = new FakeChain(), timeoutMs = 50) =>
    openingFees(new Map([[CHAIN_ID, { config, backend }]]), log, timeoutMs).then((f) =>
      f.get(CHAIN_ID),
    );

  it('is what gas calls for now, not the floor of its range', async () => {
    // 2,000,000 gas at 2 gwei, with room for a dearer limit and a dearer block (120% each).
    expect(await open()).toBe(4_800_000_000_000_000n);
  });

  it('carries the burn of the router', async () => {
    const backend = new FakeChain();
    backend.burnBps = 5_000n;
    backend.feeQuote = { ...backend.feeQuote, gasPrice: GWEI };
    expect(await open({ ...range, router: ROUTER }, backend)).toBe(4_800_000_000_000_000n);
  });

  it('stays inside the range', async () => {
    const backend = new FakeChain();
    backend.feeQuote = { ...backend.feeQuote, gasPrice: 100n * GWEI };
    expect(await open(range, backend)).toBe(10n ** 16n);
  });

  it('is left alone without a range, or when the node fails or hangs', async () => {
    expect(await open(chainConfig)).toBeUndefined();
    const failing = new FakeChain();
    failing.fees = () => Promise.reject(new Error('down'));
    expect(await open(range, failing)).toBeUndefined();
    const hanging = new FakeChain();
    hanging.fees = () => new Promise(() => undefined);
    expect(await open(range, hanging)).toBeUndefined();
  });
});

describe('createLogger', () => {
  it('drops fields that could carry addresses, bodies or keys', () => {
    const lines: string[] = [];
    const log = createLogger('info', (l) => lines.push(l));
    log.info('x', {
      id: 'j',
      ip: '1.2.3.4',
      remoteAddress: '1.2.3.4',
      body: '{}',
      privateKey: KEY,
      relayer: '0xabc',
      fee: 5n,
    });
    log.debug('hidden');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({ level: 'info', msg: 'x', id: 'j', relayer: '0xabc', fee: '5' });
    expect(Object.keys(entry).sort()).toEqual(['fee', 'id', 'level', 'msg', 'relayer', 'time']);
  });
});

describe('a trial run that fails', () => {
  it('counts as a refusal only when the chain gave one', () => {
    const silent = new TimeoutError({ body: {}, url: 'http://127.0.0.1:8545' });
    expect(simulationFailure(silent)).toBe(silent);
    expect(simulationFailure(new ExecutionRevertedError())).toBeInstanceOf(SimulationError);
  });
});
