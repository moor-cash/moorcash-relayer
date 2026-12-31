import { tokenAccountOf } from '@moor/shielded/solana';
import type { SolanaRpc } from '@moor/shielded/solana';
import { zeroAddress } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import type { TokenPrice } from '../src/solana/fees';
import { FakeNode, NOW, USDC, another, keyOf, samplePool } from './solana-node';

/** What the Solana relayer asks: from the network's prices of now, and never nothing. */

const MINUTE = 60_000;
let node: FakeNode;
let clock: number;
let price: TokenPrice | Error | undefined;
let logged: string[];
let relayer: SolanaRelayer;

beforeEach(() => {
  node = new FakeNode();
  clock = NOW;
  price = { lamports: 9n, units: 1n };
  logged = [];
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    price: (mint) => {
      if (mint !== USDC) return Promise.resolve(undefined);
      return price instanceof Error ? Promise.reject(price) : Promise.resolve(price);
    },
    checkProof: () => Promise.resolve(true),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 0n,
    log: createLogger('debug', (line) => logged.push(line)),
    now: () => clock,
    retryMs: 1,
  });
});

const inSol = async () => (await relayer.fees(zeroAddress))!.transaction;
const inUsdc = async () => (await relayer.fees(USDC))?.transaction;
const pay = (terms: object) =>
  relayer.relay({ payload: another('withdraw-sol-fee-lane', terms), accounts: [] });

describe('the price of an account', () => {
  it('is read again, since Solana has changed it before', async () => {
    const before = await inSol();
    node.emptyRent *= 10n;
    expect(await inSol()).toBe(before);
    clock += 11 * MINUTE;
    expect(await inSol()).toBe(before + 3n * 9_000n);
  });

  it('stays the last one known while no node answers', async () => {
    const before = await inSol();
    const { rent } = node;
    node.rent = () => Promise.reject(new Error('fetch failed'));
    clock += 60 * MINUTE;
    expect(await inSol()).toBe(before);
    node.rent = rent;
    node.emptyRent *= 2n;
    clock += MINUTE;
    expect(await inSol()).toBeGreaterThan(before);
  });
});

describe('a fee that rises', () => {
  it('leaves payments alone that were made with the one before', async () => {
    const quoted = await inSol();
    node.emptyRent *= 2n;
    clock += 11 * MINUTE;
    expect(await inSol()).toBeGreaterThan(quoted);
    await expect(pay({ relayerFee: quoted })).resolves.toMatchObject({ status: 'landed' });
    await expect(pay({ relayerFee: quoted - 1n })).rejects.toMatchObject({
      code: 'fee_too_low',
      details: { requiredFee: await inSol() },
    });
    clock += 16 * MINUTE;
    await expect(pay({ relayerFee: quoted })).rejects.toMatchObject({ code: 'fee_too_low' });
  });
});

describe('a fee nobody has asked about for long', () => {
  it('is not taken once the price has moved', async () => {
    const recipient = keyOf('recipient').address;
    node.holdTokens(tokenAccountOf(recipient, USDC), recipient);
    const usdc = (feeFromAmount: bigint) =>
      relayer.relay({
        payload: another('withdraw-usdc-fee-from-amount', { recipient, feeFromAmount }),
        accounts: [],
      });
    const quoted = (await inUsdc())!;
    price = undefined;
    clock += 60 * MINUTE;
    price = { lamports: 1n, units: 1n };
    expect(await inUsdc()).toBeGreaterThan(quoted);
    await expect(usdc(quoted)).rejects.toMatchObject({ code: 'fee_too_low' });
  });
});

describe('a token', () => {
  it.each([
    ['worth nothing', { lamports: 0n, units: 1n }],
    ['priced at no units', { lamports: 1n, units: 0n }],
    ['whose price cannot be read', new Error('no answer')],
  ])('%s is not taken, and everything else still is', async (_, wrong) => {
    price = wrong;
    expect(await inUsdc()).toBeUndefined();
    expect(await inSol()).toBeGreaterThan(0n);
    price = { lamports: 9n, units: 1n };
    expect(await inUsdc()).toBeGreaterThan(0n);
  });

  it('never costs nothing, however much one unit of it is worth', async () => {
    price = { lamports: 10n ** 18n, units: 1n };
    expect(await inUsdc()).toBe(1n);
  });
});
