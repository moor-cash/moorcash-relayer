import { HttpRequestError, encodeFunctionResult, erc20Abi, getAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';

import { heldBy } from '../src/held';
import type { Together } from '../src/held';

const at = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const COIN = at(0xc0);
/** Burns whatever gas it is given, so nothing after it in the same call gets an answer. */
const GREEDY = at(0xbad);
/** No contract at all. */
const NOBODY = at(0xdead);

let calls: number[];
let holdings: Map<string, bigint>;
let isDown: boolean;
const together: Together = (asks) => {
  calls.push(asks.length);
  if (isDown) return Promise.reject(new HttpRequestError({ url: 'https://node.example' }));
  const greedy = asks.findIndex(({ token }) => token === GREEDY);
  return Promise.resolve(
    asks.map(({ owner, token }, i): Hex | null => {
      if (greedy >= 0 && i >= greedy) return null;
      if (token === NOBODY) return '0x';
      const amount = holdings.get(`${owner}:${token}`) ?? 0n;
      return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: amount });
    }),
  );
};

beforeEach(() => {
  [calls, isDown] = [[], false];
  holdings = new Map();
});

describe('what many accounts hold', () => {
  it('is one question for all of them, the native coin included', async () => {
    holdings.set(`${at(1)}:${COIN}`, 5n).set(`${at(2)}:${zeroAddress}`, 7n);
    const asks = [
      { owner: at(1), token: COIN },
      { owner: at(2), token: zeroAddress },
      { owner: at(3), token: COIN },
    ];
    expect(await heldBy(together, asks)).toEqual([5n, 7n, 0n]);
    expect(calls).toEqual([3]);
    expect(await heldBy(together, [])).toEqual([]);
    expect(calls).toEqual([3]);
  });

  it('is asked in parts a node can take', async () => {
    const asks = Array.from({ length: 450 }, (_, i) => ({ owner: at(i + 1), token: COIN }));
    holdings.set(`${at(450)}:${COIN}`, 9n);
    const held = await heldBy(together, asks);
    expect(calls).toEqual([200, 200, 50]);
    expect(held).toHaveLength(450);
    expect(held[449]).toBe(9n);
  });

  it('is known for everyone else when one token takes all the gas or is none', async () => {
    const asks = Array.from({ length: 16 }, (_, i) => ({ owner: at(i + 1), token: COIN }));
    for (let i = 1; i <= 16; i++) holdings.set(`${at(i)}:${COIN}`, BigInt(i));
    asks[2] = { owner: at(3), token: GREEDY };
    asks[9] = { owner: at(10), token: NOBODY };
    expect(await heldBy(together, asks)).toEqual(
      asks.map(({ token }, i) => (token === COIN ? BigInt(i + 1) : null)),
    );
  });

  it('is unknown when no node answers, without asking again and again', async () => {
    isDown = true;
    const asks = [1, 2, 3, 4].map((n) => ({ owner: at(n), token: COIN }));
    await expect(heldBy(together, asks)).rejects.toBeInstanceOf(HttpRequestError);
    expect(calls).toEqual([4]);
  });
});
