import { WRAPPED_SOL, bestRoute, readPools } from '@moor/shielded/solana';
import type { ReadAccounts, SolanaAddress, TradedPool } from '@moor/shielded/solana';
import type { ListedToken } from '@moor/shielded/solana-tokens';

import type { TokenPrice } from './fees';
import { isFarFrom } from './prices';
import type { PriceList } from './prices';

/** Large enough for a price in whole units, and small enough not to move one. */
const LAMPORTS = 100_000_000n;
/** So long counts what was read last, and so long has a price that jumped to stay where it is. */
const COUNTS_FOR_MS = 10 * 60_000;

/** What the pools give for a tenth of a SOL now, in each listed token that can be bought. */
export async function readMarket(
  tokens: readonly ListedToken[],
  read: ReadAccounts,
): Promise<PriceList> {
  const pools = await readPools(
    tokens.flatMap((token) => token.pools),
    read,
  );
  const usdc = tokens[0]!.mint;
  return new Map(
    tokens.flatMap(({ mint }) => {
      const price = priceOf(pools, mint, usdc);
      return price ? [[mint, price]] : [];
    }),
  );
}

/** What these pools give of a token for a tenth of a SOL, through USDC if that is more. */
export function priceOf(
  pools: readonly TradedPool[],
  mint: SolanaAddress,
  usdc: SolanaAddress,
): TokenPrice | undefined {
  const trade = { mintIn: WRAPPED_SOL, mintOut: mint, amountIn: LAMPORTS };
  const route = bestRoute(pools, { ...trade, through: [usdc] });
  return route && route.out > 0n ? { lamports: LAMPORTS, units: route.out } : undefined;
}

/**
 * Prices as the market had them last. Somebody who moves a pool for a moment could make a fee smaller, so a price that
 * jumps takes its token out until it is back or has been there for a while.
 */
export class MarketPrices {
  private readonly known = new Map<SolanaAddress, { price: TokenPrice; at: number }>();
  private readonly jumped = new Set<SolanaAddress>();

  constructor(private readonly now: () => number = Date.now) {}

  take(list: PriceList): void {
    for (const [mint, price] of list) {
      const before = this.known.get(mint);
      const isNew = !before || this.isOld(before.at);
      if (!isNew && isFarFrom(before.price, price)) {
        this.jumped.add(mint);
        continue;
      }
      this.jumped.delete(mint);
      this.known.set(mint, { price, at: this.now() });
    }
  }

  of(mint: SolanaAddress): TokenPrice | undefined {
    const known = this.known.get(mint);
    return !known || this.isOld(known.at) || this.jumped.has(mint) ? undefined : known.price;
  }

  get mints(): SolanaAddress[] {
    return [...this.known.keys()].filter((mint) => this.of(mint));
  }

  private isOld(at: number): boolean {
    return this.now() - at >= COUNTS_FOR_MS;
  }
}
