import type { SolanaAddress } from '@moor/shielded/solana';
import { recordedPool } from '@moor/shielded/solana/recorded-pools';
import type { Recording } from '@moor/shielded/solana/recorded-pools';
import recordings from '@moor/shielded/solana/recorded-pools/amm4' with { type: 'json' };
import { LISTED_TOKENS } from '@moor/shielded/solana-tokens';
import { describe, expect, it } from 'vitest';

import { MarketPrices, readMarket } from '../src/solana/market';

const recorded = (id: string) =>
  recordedPool((recordings as unknown as Recording[]).find((r) => r.pool.startsWith(id))!);
const pools = [recorded('58oQ'), recorded('6Umm')];
const [USDC, RAY, WIF] = ['USDC', 'RAY', 'WIF'].map(
  (symbol) => LISTED_TOKENS.find((t) => t.symbol === symbol)!.mint,
) as [SolanaAddress, SolanaAddress, SolanaAddress];
const read = (addresses: readonly SolanaAddress[]) =>
  Promise.resolve(addresses.map((a) => pools.map((p) => p.get(a)).find(Boolean) ?? null));
const MINUTE = 60_000;

describe('what tokens are worth on the market', () => {
  it('is what the pools ask for them, also where it takes two of them', async () => {
    const list = await readMarket(LISTED_TOKENS, read);
    const dollars = list.get(USDC)!;
    // Lamports for a million units of USDC, at some 60 dollars per SOL in the recording.
    const perDollar = Number((dollars.lamports * 1_000_000n) / dollars.units) / 1e9;
    expect(1 / perDollar).toBeGreaterThan(55);
    expect(1 / perDollar).toBeLessThan(65);
    const ray = list.get(RAY)!;
    const inDollars = Number((ray.lamports * 1_000_000n) / ray.units) / 1e9 / perDollar;
    expect(inDollars).toBeGreaterThan(0.5);
    expect(inDollars).toBeLessThan(5);
    expect(list.has(WIF)).toBe(false);
  });

  it('counts for ten minutes after it was read', () => {
    let now = 0;
    const prices = new MarketPrices(() => now);
    const price = { lamports: 10n, units: 1n };
    prices.take(new Map([[USDC, price]]));
    expect(prices.of(USDC)).toEqual(price);
    expect(prices.mints).toEqual([USDC]);
    now += 10 * MINUTE;
    expect(prices.of(USDC)).toBeUndefined();
    expect(prices.mints).toEqual([]);
  });

  it('is not believed when it more than doubles at once, unless it stays there', () => {
    let now = 0;
    const prices = new MarketPrices(() => now);
    const at = (lamports: bigint) => prices.take(new Map([[USDC, { lamports, units: 1n }]]));
    at(10n);
    now += MINUTE;
    at(19n);
    expect(prices.of(USDC)?.lamports).toBe(19n);
    now += MINUTE;
    at(39n);
    expect(prices.of(USDC)).toBeUndefined();
    now += MINUTE;
    at(20n);
    expect(prices.of(USDC)?.lamports).toBe(20n);
    for (let minute = 0; minute < 10; minute++) {
      now += MINUTE;
      at(100n);
    }
    expect(prices.of(USDC)?.lamports).toBe(100n);
  });
});
