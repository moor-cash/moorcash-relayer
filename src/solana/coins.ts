import {
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  isDeepEnough,
  readPools,
  readTokenAmount,
  tokenAccountOf,
} from '@moor/shielded/solana';
import type { ListedPool, ReadAccounts, SolanaAddress } from '@moor/shielded/solana';
import type { ListedToken } from '@moor/shielded/solana-tokens';

import { RateLimiter } from '../rate-limit';
import { RelayError } from '../relayer';
import type { TokenPrice } from './fees';
import { MarketPrices, priceOf } from './market';

/** A coin that is not on the list, as the market has it now. */
export interface Coin {
  /** Those that trade it for SOL or USDC, whatever they hold. */
  pools: readonly ListedPool[];
  /** Only of one that can be sold again: for any other the relayer would be paid in nothing. */
  price?: TokenPrice | undefined;
}

export interface CoinsOptions {
  /** Where the coin's pools are. */
  find: (mint: SolanaAddress) => Promise<ListedPool[]>;
  read: ReadAccounts;
  /** Its pools say what a SOL is worth. */
  usdc: ListedToken;
  /** The relayer, whose own holding of a coin counts against it. */
  holder: () => SolanaAddress;
  now?: () => number;
}

interface Known {
  coin: Coin;
  readAt: number;
  foundAt: number;
}

const FRESH_FOR_MS = 60_000;
const FOUND_FOR_MS = 10 * 60_000;
const MOST_KNOWN = 500;
const READS_PER_MINUTE = 100;
/**
 * Whoever makes a coin can take its market away again, and the relayer is left with what it was paid. So it stops taking a
 * coin once it holds half a SOL's worth of it.
 */
const MOST_HELD = 500_000_000n;

/** The coins people paste, looked up when somebody asks. */
export class Coins {
  private readonly known = new Map<SolanaAddress, Known>();
  private readonly reading = new Map<SolanaAddress, Promise<Coin>>();
  private readonly prices: MarketPrices;
  private readonly limit: RateLimiter;
  private readonly now: () => number;

  constructor(private readonly options: CoinsOptions) {
    this.now = options.now ?? Date.now;
    this.prices = new MarketPrices(this.now);
    this.limit = new RateLimiter(READS_PER_MINUTE, 60_000, this.now);
  }

  look(mint: SolanaAddress): Promise<Coin> {
    const known = this.known.get(mint);
    if (known && this.now() - known.readAt < FRESH_FOR_MS) return Promise.resolve(known.coin);
    const same = this.reading.get(mint);
    if (same) return same;
    const reading = this.read(mint, known).finally(() => this.reading.delete(mint));
    this.reading.set(mint, reading);
    return reading;
  }

  private async read(mint: SolanaAddress, known: Known | undefined): Promise<Coin> {
    const retryAfter = this.limit.take('everybody');
    if (retryAfter > 0) {
      throw new RelayError('rate_limited', 'too many coins are asked about', { retryAfter });
    }
    const { pools, foundAt } = await this.find(mint, known);
    const price = pools.length > 0 ? await this.price(mint, pools) : undefined;
    const coin = { pools, price };
    this.known.delete(mint);
    this.known.set(mint, { coin, readAt: this.now(), foundAt });
    const [oldest] = this.known.keys();
    if (this.known.size > MOST_KNOWN) this.known.delete(oldest!);
    return coin;
  }

  private async find(mint: SolanaAddress, known: Known | undefined) {
    const before = known && { pools: known.coin.pools, foundAt: known.foundAt };
    if (before && this.now() - before.foundAt < FOUND_FOR_MS) return before;
    try {
      return { pools: await this.options.find(mint), foundAt: this.now() };
    } catch (error) {
      // The pools it had are still there.
      if (before) return before;
      throw error;
    }
  }

  private async price(mint: SolanaAddress, pools: readonly ListedPool[]) {
    const { read, usdc, holder } = this.options;
    const own = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((p) => tokenAccountOf(holder(), mint, p));
    const [traded, accounts] = await Promise.all([
      readPools([...usdc.pools, ...pools], read),
      read(own),
    ]);
    if (!isDeepEnough(traded, { mint, usdc: usdc.mint })) return undefined;
    const now = priceOf(traded, mint, usdc.mint);
    if (now) this.prices.take(new Map([[mint, now]]));
    const price = this.prices.of(mint);
    const held = accounts.reduce((sum, a) => sum + (a ? readTokenAmount(a.data) : 0n), 0n);
    return price && held * price.lamports < MOST_HELD * price.units ? price : undefined;
  }
}
