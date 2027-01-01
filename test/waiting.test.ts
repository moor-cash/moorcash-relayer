import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountOf } from '@moor/shielded';
import { signedRun } from '@moor/shielded/accounts';
import type { AccountOrder } from '@moor/shielded/accounts';
import { getAddress, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GAS_HEADROOM, RELAY_GAS } from '../src/fee';
import { createLogger } from '../src/log';
import { RelayError, Relayer } from '../src/relayer';
import type { RelayerOptions } from '../src/relayer';
import { parseRelayRequest } from '../src/validate';
import type { WaitingRequest } from '../src/validate';
import { WaitingSteps } from '../src/waiting';
import {
  CHAIN_ID,
  FEE,
  FakeChain,
  GWEI,
  ONE_TIME,
  RELAYER,
  chainConfig,
  relayBody,
} from './helpers';

const ACCOUNTS = getAddress('0x00000000000000000000000000000000000000cc');
const COIN = getAddress('0x00000000000000000000000000000000000000dd');
const LEAVING: Hex = `0x${'07'.repeat(32)}`;
const ARRIVING: Hex = `0x${'08'.repeat(32)}`;
const OTHER: Hex = `0x${'09'.repeat(32)}`;
/** What the quoted fee comes to for the 600,000 gas the test's chain estimates. */
const LIMIT = (600_000n * GAS_HEADROOM) / 100n;
const PRICE = (FEE * LIMIT * 100n + RELAY_GAS * GAS_HEADROOM - 1n) / (RELAY_GAS * GAS_HEADROOM);

const keyOf = (secret: Hex) => privateKeyToAccount(secret).address;
const signedOn = async (
  chainId: number,
  secret: Hex,
  { fee = PRICE, deadline = 2_000_000_000n, salt = '5a' } = {},
) => {
  const order: AccountOrder = {
    ...{ key: keyOf(secret), fee, feeTo: RELAYER, deadline },
    steps: [{ target: ONE_TIME, value: 1n, data: '0x', fills: [] }],
    salt: `0x${salt.repeat(32)}`,
  };
  const { to, data } = await signedRun({ contract: ACCOUNTS, chainId, secret, order });
  return { contract: to, data };
};
const signed = (secret: Hex, fee = PRICE, deadline = 2_000_000_000n, salt = '5a') =>
  signedOn(CHAIN_ID, secret, { fee, deadline, salt });

let chain: FakeChain;
let time: number;
beforeEach(() => {
  chain = new FakeChain();
  chain.feeQuote = { ...chain.feeQuote, gasPrice: GWEI };
  time = 1_900_000_000_000;
});
const open = (
  waitingFile: string | null = null,
  departed?: RelayerOptions['departed'],
  chainId = CHAIN_ID,
) =>
  new Relayer({
    ...(departed && { departed }),
    chains: new Map([
      [chainId, { config: { ...chainConfig, chainId, accounts: ACCOUNTS }, backend: chain }],
    ]),
    ...{ minDeadlineSeconds: 60, confirmations: 1, waitingFile, now: () => time },
    log: createLogger('debug', () => undefined),
  });
const ask = (relayer: Relayer, body: unknown) => relayer.relay(parseRelayRequest(body));
const leave = async (relayer: Relayer, spent?: string[], secret = LEAVING) => {
  const withdrawal = relayBody({ recipient: ONE_TIME, extAmount: '-1000', relayerFee: '0' }, spent);
  return ask(relayer, { ...withdrawal, run: await signed(secret) });
};
const last = async (job: string, run = signed(ARRIVING), amount = '500') => ({
  ...{ chainId: CHAIN_ID, run: await run },
  waitsFor: { job, token: COIN, amount },
});
const arrive = (amount: bigint, secret = ARRIVING, token = COIN) =>
  chain.holds(accountOf(ACCOUNTS, keyOf(secret)), token, amount);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const sentRuns = () => chain.sent.slice(1).map(({ call }) => call.data);

describe('the signed last step of a swap to another chain', () => {
  it('waits for its money and then goes out by itself', async () => {
    const relayer = open();
    const body = await last((await leave(relayer)).id);
    const { id } = await ask(relayer, body);
    expect(relayer.job(id)).toMatchObject({ id, status: 'waiting' });

    await relayer.waiting.look();
    arrive(499n);
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([]);

    arrive(500n);
    time += 2_000;
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([body.run.data]);
    chain.mine();
    await settle();
    expect(relayer.job(id)).toMatchObject({ id, status: 'confirmed' });
    time += 2_000;
    await relayer.waiting.look();
    expect(sentRuns()).toHaveLength(1);
  });

  it('counts the native coin the same way', async () => {
    const relayer = open();
    const body = await last((await leave(relayer)).id);
    await ask(relayer, { ...body, waitsFor: { ...body.waitsFor, token: zeroAddress } });
    arrive(500n, ARRIVING, zeroAddress);
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([body.run.data]);
  });

  it('is taken at the lowest of its fees that pays for the gas of that moment', async () => {
    const relayer = open();
    const { id } = await leave(relayer);
    const levels = await Promise.all([
      signed(ARRIVING, PRICE * 9n),
      signed(ARRIVING),
      signed(ARRIVING, PRICE * 3n),
    ]);
    for (const run of levels) await ask(relayer, await last(id, Promise.resolve(run)));
    chain.feeQuote = {
      ...chain.feeQuote,
      gasPrice: (PRICE * 2n) / LIMIT,
      maxFeePerGas: 50n * GWEI,
    };
    arrive(500n);
    time += 2_000;
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([levels[2].data]);
    chain.mine();
    await settle();
    time += 2_000;
    await relayer.waiting.look();
    expect(sentRuns()).toHaveLength(1);
  });

  it('is tried again after a node or a market refused it', async () => {
    const relayer = open();
    const body = await last((await leave(relayer)).id);
    await ask(relayer, body);
    arrive(500n);
    chain.revert = 'BelowMinimum';
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([]);
    chain.revert = null;
    time += 60_000;
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([body.run.data]);
  });

  it('puts in the most of what it was signed for that has come', async () => {
    const relayer = open();
    const { id } = await leave(relayer);
    const [least, more, most] = ['5a', '6b', '7c'].map((salt) =>
      signed(ARRIVING, PRICE, 2_000_000_000n, salt),
    );
    await ask(relayer, await last(id, least, '500'));
    await ask(relayer, await last(id, most, '520'));
    await ask(relayer, await last(id, more, '510'));
    arrive(515n);
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([(await more!).data]);
  });

  it('takes the next fee when the market no longer pays the lowest out of the same sale', async () => {
    const relayer = open();
    const { id } = await leave(relayer);
    const [low, high] = [signed(ARRIVING), signed(ARRIVING, PRICE * 3n)];
    await ask(relayer, await last(id, low));
    await ask(relayer, await last(id, high));
    arrive(500n);
    const lowest = (await low).data;
    chain.refuses = ({ data }) => data === lowest;
    await relayer.waiting.look();
    expect(sentRuns()).toEqual([(await high).data]);
  });

  it('goes out for each coin that came back, one after the other', async () => {
    const relayer = open();
    const { id } = await leave(relayer);
    const coin = await last(id, signed(ARRIVING));
    const native = await last(id, signed(ARRIVING, PRICE, 2_000_000_000n, '6b'));
    await ask(relayer, coin);
    await ask(relayer, { ...native, waitsFor: { ...native.waitsFor, token: zeroAddress } });
    arrive(500n);
    arrive(500n, ARRIVING, zeroAddress);
    await relayer.waiting.look();
    expect(sentRuns()).toHaveLength(1);
    chain.mine();
    await settle();
    time += 10_000;
    await relayer.waiting.look();
    expect(new Set(sentRuns())).toEqual(new Set([coin.run.data, native.run.data]));
  });

  it('is kept for a swap that left another chain, when the relayer there says it sent it', async () => {
    const asked: [number, string][] = [];
    const sent = 'ab'.repeat(16);
    const relayer = open(null, (chainId, job) => {
      asked.push([chainId, job]);
      return job === 'ee'.repeat(16)
        ? Promise.reject(new Error('no answer'))
        : Promise.resolve(chainId === 101 && job === sent);
    });
    const from = async (chainId: number, job: string, salt = '5a') => {
      const body = await last(job, signed(ARRIVING, PRICE, 2_000_000_000n, salt));
      return ask(relayer, { ...body, waitsFor: { ...body.waitsFor, from: chainId } });
    };
    await expect(from(101, 'cd'.repeat(16))).rejects.toMatchObject({
      details: { reason: 'no_departure' },
    });
    // Nobody can say so now, and the page may ask again.
    await expect(from(101, 'ee'.repeat(16))).rejects.toMatchObject({ code: 'unavailable' });
    const { id, status } = await from(101, sent);
    expect(status).toBe('waiting');
    arrive(500n);
    await relayer.waiting.look();
    expect(chain.sent).toHaveLength(1);
    expect(relayer.job(id)?.status).not.toBe('waiting');
    // The other relayer is asked once for all steps of a swap.
    asked.length = 0;
    await from(101, sent, '5b');
    expect(asked).toEqual([]);
  });

  it('is kept only for a swap this relayer sent, and not without end', async () => {
    const relayer = open();
    const refused = async (body: unknown) =>
      ask(relayer, body).then(
        () => 'taken',
        (e: unknown) => (e instanceof RelayError ? e.details.reason : String(e)),
      );
    expect(await refused(await last('ab'.repeat(16)))).toBe('no_departure');
    const { id } = await leave(relayer);
    const alone = await ask(relayer, { chainId: CHAIN_ID, run: await signed(ARRIVING) });
    expect(await refused(await last(alone.id))).toBe('no_departure');
    for (let i = 0; i < 12; i++)
      expect(
        await refused(await last(id, signed(ARRIVING, PRICE, 2_000_000_000n, `${10 + i}`))),
      ).toBe('taken');
    expect(await refused(await last(id, signed(ARRIVING, PRICE, 2_000_000_000n, '99')))).toBe(
      'too_many',
    );
  });

  it('is the same one when it is handed in twice', async () => {
    const relayer = open();
    const body = await last((await leave(relayer)).id);
    expect((await ask(relayer, body)).id).toBe((await ask(relayer, body)).id);
  });

  it('is forgotten once its time is up', async () => {
    const relayer = open();
    const { id } = await ask(
      relayer,
      await last((await leave(relayer)).id, signed(ARRIVING, PRICE, 1_900_000_600n)),
    );
    time += 700_000;
    await relayer.waiting.look();
    expect(relayer.job(id)).toBeUndefined();
  });

  describe('among many others', () => {
    const THERE = CHAIN_ID + 1;
    let far: FakeChain;
    const both = (file: string | null = null) => {
      far = new FakeChain();
      far.feeQuote = chain.feeQuote;
      const on = (chainId: number, backend: FakeChain) =>
        [chainId, { config: { ...chainConfig, chainId, accounts: ACCOUNTS }, backend }] as const;
      return new Relayer({
        chains: new Map([on(CHAIN_ID, chain), on(THERE, far)]),
        ...{ minDeadlineSeconds: 60, confirmations: 1, waitingFile: file, now: () => time },
        log: createLogger('debug', () => undefined),
      });
    };
    const there = async (job: string, secret = ARRIVING) => {
      const body = await last(job, signedOn(THERE, secret));
      return { ...body, chainId: THERE };
    };
    const holdThere = (amount: bigint, secret = ARRIVING) =>
      far.holds(accountOf(ACCOUNTS, keyOf(secret)), COIN, amount);

    it('is looked at with one question for all of a chain', async () => {
      const relayer = both();
      const { id } = await leave(relayer);
      for (const n of ['21', '22', '23']) await ask(relayer, await there(id, `0x${n.repeat(32)}`));
      await ask(relayer, await last(id));
      await relayer.waiting.look();
      expect([chain.heldAsked, far.heldAsked]).toEqual([[1], [3]]);
    });

    it('is not held up by a chain whose node is slow, which is not asked twice', async () => {
      const relayer = both();
      const { id } = await leave(relayer);
      await ask(relayer, await there(id));
      await ask(relayer, await last(id));
      let answer!: () => void;
      chain.slow = new Promise((resolve) => (answer = resolve));
      const [first] = [relayer.waiting.look()];
      time += 5_000;
      holdThere(500n);
      const second = relayer.waiting.look();
      await vi.waitFor(() => expect(far.sent).toHaveLength(1));
      expect(chain.heldAsked).toEqual([1]);
      answer();
      await Promise.all([first, second]);
    });

    it('is let go once the swap has ended on the other chain', async () => {
      const relayer = both();
      const { id } = await leave(relayer);
      const arrival = await ask(relayer, await there(id));
      const back = await ask(relayer, await last(id));
      const another = await leave(relayer, ['14', '15', '16'], `0x${'0a'.repeat(32)}`);
      const other = await ask(relayer, await last(another.id, signed(OTHER)));
      holdThere(500n);
      await relayer.waiting.look();
      far.mine();
      await settle();
      await relayer.waiting.look();
      expect(relayer.job(back.id)).toBeUndefined();
      // The page still asks what became of it, and another swap is none of its business.
      expect(relayer.job(arrival.id)).toMatchObject({ status: 'confirmed' });
      expect(relayer.job(other.id)).toMatchObject({ status: 'waiting' });
    });

    it('waits longer and longer for a token that never says who has it', async () => {
      const relayer = both();
      await ask(relayer, await last((await leave(relayer)).id));
      chain.mute.add(COIN);
      for (let i = 0; i < 60; i++, time += 1_000) await relayer.waiting.look();
      expect(chain.heldAsked.length).toBeLessThan(10);
    });

    it('gives way when there are too many, the one that waited longest first', async () => {
      const departs = () => Promise.resolve(true);
      const waiting = new WaitingSteps({
        ...{ file: null, now: () => time, log: createLogger('debug', () => undefined), most: 3 },
        ...{ statusOf: () => undefined, isDeparture: departs, isPaused: () => false },
        ...{ held: (_, asks) => Promise.resolve(asks.map(() => 0n)) },
        send: () => Promise.reject(new Error('nothing to send')),
      });
      const add = async (job: string, salt: string) =>
        waiting.add(
          parseRelayRequest(
            await last(job.repeat(16), signed(ARRIVING, PRICE, 2_000_000_000n, salt)),
          ) as WaitingRequest,
        );
      const old = [await add('a1', '11'), await add('a1', '12')];
      time += 1_000;
      const newer = await add('a2', '13');
      await expect(add('a3', '14')).rejects.toMatchObject({ code: 'unavailable' });
      time += 31 * 60_000;
      const { id } = await add('a3', '14');
      expect(old.map((step) => waiting.find(step.id))).toEqual([undefined, undefined]);
      expect(waiting.find(newer.id)).toBeDefined();
      expect(waiting.find(id)).toBeDefined();
    });

    it('is written down alone, and a line cut short by a crash takes nothing with it', async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'moor-waiting-')), 'waiting.json');
      const relayer = both(file);
      const { id } = await leave(relayer);
      const first = await ask(relayer, await last(id));
      const before = readFileSync(file, 'utf8');
      const second = await ask(relayer, await there(id));
      expect(readFileSync(file, 'utf8').startsWith(before)).toBe(true);
      appendFileSync(file, '{"id":"half a li');
      const again = both(file);
      for (const step of [first, second])
        expect(again.job(step.id)).toMatchObject({ status: 'waiting' });
      // What is gone stays gone.
      time += 9 * 24 * 60 * 60_000;
      await again.waiting.look();
      time -= 9 * 24 * 60 * 60_000;
      expect(both(file).job(first.id)).toBeUndefined();
    });
  });

  it('outlives a restart', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'moor-waiting-')), 'waiting.json');
    const first = open(file);
    const body = await last((await leave(first)).id);
    const { id } = await ask(first, body);
    expect(readFileSync(file, 'utf8')).toContain(body.run.data);

    const second = open(file);
    expect(second.job(id)).toMatchObject({ status: 'waiting' });
    arrive(500n);
    await second.waiting.look();
    expect(sentRuns()).toEqual([body.run.data]);
    chain.mine();
    await settle();
    await second.waiting.look();
    expect(open(file).job(id)).toBeUndefined();
  });

  it('stays where it is while the relayer does not serve its chain', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'moor-waiting-')), 'waiting.json');
    const first = open(file);
    const { id } = await ask(first, await last((await leave(first)).id));
    arrive(500n);
    const elsewhere = open(file, undefined, CHAIN_ID + 1);
    await elsewhere.waiting.look();
    expect(elsewhere.job(id)).toMatchObject({ status: 'waiting' });
    await open(file).waiting.look();
    expect(sentRuns()).toHaveLength(1);
  });
});
