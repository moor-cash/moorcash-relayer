import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toBase58 } from '@moor/shielded/solana';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigError } from '../src/config';
import { createLogger } from '../src/log';
import { loadSolanaConfig } from '../src/solana/config';
import { Prices, pricesFrom } from '../src/solana/prices';
import { NOW, USDC, keyOf, samplePool } from './solana-node';

/** The settings of the Solana relayer: the names of the other relayer, and nothing that starts with a mistake in it. */

const HOUR = 60 * 60_000;
const usdc = toBase58(USDC);
let folder: string;
let settings: Record<string, string>;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'moor-config-'));
  const key = join(folder, 'key.json');
  writeFileSync(key, JSON.stringify(Array.from({ length: 64 }, (_, i) => i)));
  settings = {
    SOLANA_RPC_URL: 'http://127.0.0.1:1, http://127.0.0.1:2',
    MOOR_SOLANA_PROGRAM: toBase58(samplePool().ref.program),
    MOOR_SOLANA_POOL: toBase58(samplePool().ref.pool),
    SOLANA_KEY_FILE: key,
  };
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const load = (more: Record<string, string> = {}) => loadSolanaConfig({ ...settings, ...more });

describe('the settings', () => {
  it('have defaults for all but the network, the pool and the key', () => {
    expect(load()).toMatchObject({
      rpcUrls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
      secret: Uint8Array.from({ length: 32 }, (_, i) => i),
      marginBps: 2_000n,
      priorityFee: 14_000n,
      minBalance: 20_000_000n,
      coinBudget: 200_000_000n,
      host: '127.0.0.1',
      port: 8_790,
      relayRateLimit: 120,
      readRateLimit: 240,
      trustProxyHops: 0,
      logLevel: 'info',
      pauseFile: null,
      evmUrl: null,
      historyFile: null,
      archiveUrl: null,
      poolList: 'https://api-v3.raydium.io',
      pricesFile: null,
    });
    for (const name of Object.keys(settings)) {
      expect(() => load({ [name]: '' }), name).toThrow(ConfigError);
    }
  });

  it('name the relayer of the other chains, if there is one', () => {
    const at = (value: string) => load({ RELAYER_EVM_URL: value }).evmUrl;
    expect(at('http://relayer:8080/')).toBe('http://relayer:8080');
    expect(at(' ')).toBeNull();
    for (const wrong of ['relayer:8080', 'http://', 'http://a,http://b'])
      expect(() => at(wrong), wrong).toThrow(ConfigError);
  });

  it('go by the names of the other relayer, and still by the ones this one had', () => {
    const wanted = {
      relayRateLimit: 7,
      readRateLimit: 8,
      trustProxyHops: 2,
      host: '0.0.0.0',
      port: 9_000,
    };
    expect(
      load({
        RELAY_RATE_LIMIT: '7',
        READ_RATE_LIMIT: '8',
        TRUST_PROXY_HOPS: '2',
        HOST: '0.0.0.0',
        PORT: '9000',
      }),
    ).toMatchObject(wanted);
    expect(
      load({
        RELAYER_RATE_LIMIT: '7',
        RELAYER_READ_RATE_LIMIT: '8',
        RELAYER_TRUST_PROXY_HOPS: '2',
        RELAYER_HOST: '0.0.0.0',
        RELAYER_PORT: '9000',
        // The new names win.
        RELAY_RATE_LIMIT: '1',
        TRUST_PROXY_HOPS: '0',
        PORT: '1',
        RELAYER_LOG_LEVEL: 'warn',
        RELAYER_PAUSE_FILE: '/data/pause',
        SOLANA_HISTORY_FILE: ' /data/history.jsonl ',
        SOLANA_POOL_LIST: ' http://127.0.0.1:8791/ ',
        SOLANA_ARCHIVE_URL: ' http://127.0.0.1:8792/rpc ',
      }),
    ).toMatchObject({
      ...{ ...wanted, logLevel: 'warn', pauseFile: '/data/pause' },
      historyFile: '/data/history.jsonl',
      poolList: 'http://127.0.0.1:8791',
      archiveUrl: 'http://127.0.0.1:8792/rpc',
    });
  });

  it.each([
    ['RELAYER_LOG_LEVEL', 'loud'],
    ['RELAYER_TRUST_PROXY_HOPS', '-1'],
    ['RELAYER_RATE_LIMIT', '0'],
    ['RELAYER_PORT', 'eighty'],
    ['SOLANA_MARGIN_BPS', '-5'],
    ['SOLANA_PRIORITY_FEE', '1.5'],
    ['SOLANA_MIN_BALANCE', '0.02'],
    ['SOLANA_RPC_URL', 'node.example'],
    ['SOLANA_RPC_URL', 'https://?api-key=hush'],
    ['MOOR_SOLANA_POOL', 'nowhere'],
    ['SOLANA_TOKEN_PRICES', 'USDC=1:1'],
    ['SOLANA_POOL_LIST', 'raydium'],
    ['SOLANA_POOL_LIST', 'https://'],
    ['SOLANA_ARCHIVE_URL', 'archive.example'],
    ['SOLANA_ARCHIVE_URL', 'https://'],
  ])('do not start with %s=%s', (name, value) => {
    expect(() => load({ [name]: value })).toThrow(ConfigError);
    expect(() => load({ [name]: value })).toThrow(name);
  });

  it('never repeat what is in the key file, nor the address of the node', () => {
    const wrong = join(folder, 'wrong.json');
    for (const text of ['hush', '["hush"]', JSON.stringify(Array<string>(64).fill('hush'))]) {
      writeFileSync(wrong, text);
      const failed = (() => {
        try {
          load({ SOLANA_KEY_FILE: wrong });
        } catch (error) {
          return error as Error;
        }
        return undefined;
      })();
      expect(failed).toBeInstanceOf(ConfigError);
      expect(`${failed!.stack} ${String(failed!.cause)}`).not.toContain('hush');
    }
    for (const name of ['SOLANA_RPC_URL', 'SOLANA_ARCHIVE_URL'])
      expect(() => load({ [name]: 'https://?api-key=hush' })).not.toThrow('hush');
  });
});

describe('the prices of tokens', () => {
  it.each([`${usdc}=0:1`, `${usdc}=1:0`, `${usdc}=1`, `${usdc}=1:-1`, 'x=1:1', `${usdc}=1:1.5`])(
    'do not start with %s in them',
    (text) => {
      expect(() => pricesFrom(text)).toThrow(ConfigError);
    },
  );

  it('are separated by commas or lines', () => {
    const other = keyOf('another token').address;
    const both = new Map([
      [USDC, { lamports: 1_000_000n, units: 60_000n }],
      [other, { lamports: 5n, units: 1n }],
    ]);
    expect(pricesFrom(`${usdc}=1000000:60000, ${toBase58(other)}=5:1`)).toEqual(both);
    expect(pricesFrom(`${usdc}=1000000:60000\r\n\n${toBase58(other)}=5:1\n`)).toEqual(both);
    expect(pricesFrom('')).toEqual(new Map());
  });
});

describe('a file of prices', () => {
  let clock: number;
  let path: string;
  let logged: string[];
  const write = (text: string, at = clock) => {
    writeFileSync(path, text);
    utimesSync(path, at / 1_000, at / 1_000);
  };
  const open = (fixed = '') =>
    new Prices({
      fixed: pricesFrom(fixed),
      file: { path, maxAgeMs: 24 * HOUR },
      log: createLogger('debug', (line) => logged.push(line)),
      now: () => clock,
    });
  const at = (lamports: bigint) => ({ lamports, units: 10n });

  beforeEach(() => {
    clock = NOW;
    path = join(folder, 'prices');
    logged = [];
  });

  it('is read again and again, and adds to the fixed ones', () => {
    const other = keyOf('another token').address;
    write(`${usdc}=100:10`);
    const prices = open(`${toBase58(other)}=5:1`);
    expect(prices.of(USDC)).toEqual(at(100n));
    expect(prices.mints.sort()).toEqual([USDC, other].sort());
    write(`${usdc}=120:10`);
    prices.refresh();
    expect(prices.of(USDC)).toEqual(at(120n));
    write('');
    prices.refresh();
    expect(prices.mints).toEqual([other]);
  });

  it('is not started with when it is missing or wrong', () => {
    expect(() => open()).toThrow(ConfigError);
    write(`${usdc}=0:1`);
    expect(() => open()).toThrow(ConfigError);
  });

  it('that breaks later leaves the last prices as they were, until they are old', () => {
    write(`${usdc}=100:10`);
    const prices = open();
    clock += HOUR;
    write('half a li');
    for (let i = 0; i < 3; i++) prices.refresh();
    expect(prices.of(USDC)).toEqual(at(100n));
    expect(logged).toHaveLength(1);
    rmSync(path);
    prices.refresh();
    expect(prices.of(USDC)).toEqual(at(100n));
    clock += 23 * HOUR;
    prices.refresh();
    expect(prices.of(USDC)).toBeUndefined();
    expect(prices.mints).toEqual([]);
    write(`${usdc}=100:10`);
    prices.refresh();
    expect(prices.of(USDC)).toEqual(at(100n));
  });

  it('takes a token out whose price jumps, which is a slip more often than the market', () => {
    write(`${usdc}=100:10`);
    const prices = open();
    for (const jump of ['201:10', '49:10', '100:21', '10:100']) {
      write(`${usdc}=${jump}`);
      prices.refresh();
      expect(prices.of(USDC), jump).toBeUndefined();
    }
    expect(logged.join('\n')).toContain('price');
    expect(logged.join('\n')).not.toContain(usdc);
    write(`${usdc}=190:10`);
    prices.refresh();
    expect(prices.of(USDC)).toEqual(at(190n));
  });
});
