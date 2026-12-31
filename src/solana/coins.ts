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
  /** Lamports it spends in a day on payments that bring it nothing but such a coin. */
  budget: bigint;
  now?: () => number;
}

interface Known {
  coin: Coin;
  readAt: number;
  foundAt: number;
}

const EVERYBODY = 'everybody';
const FRESH_FOR_MS = 60_000;
const FOUND_FOR_MS = 10 * 60_000;
const MOST_KNOWN = 500;
const READS_PER_MINUTE = 100;
/** Of these, the coins one visitor can ask about that nobody asked about before. */
const NEW_PER_MINUTE = 20;
const DAY_MS = 24 * 60 * 60_000;
/** More lamports than one payment can cost, with every account it may need. */
const ONE_PAYMENT = 10_000_000n;
/**
 * Whoever makes a coin can take its market away again, and the relayer is left with what it was paid. So it stops taking a
 * coin once it holds half a SOL's worth of it.
 */
const MOST_HELD = 500_000_000n;

/**
 * The coins people paste, looked up when somebody asks.
 *
 * Whoever makes a coin can also make it worthless after it has paid a fee: by taking it back, by making more of it, by
 * emptying its pools. No price says so beforehand. What the relayer can lose that way is therefore a sum a day for all
 * of them together, and with that spent it takes only SOL and listed tokens until the next.
 */
export class Coins {
  private readonly known = new Map<SolanaAddress, Known>();
  private readonly reading = new Map<SolanaAddress, Promise<Coin>>();
  private readonly prices: MarketPrices;
  private readonly limit: RateLimiter;
  private readonly refreshes: RateLimiter;
  private readonly visitors: RateLimiter;
  private readonly now: () => number;
  private spent: { at: number; lamports: bigint }[] = [];

  constructor(private readonly options: CoinsOptions) {
    this.now = options.now ?? Date.now;
    this.prices = new MarketPrices(this.now);
    this.limit = new RateLimiter(READS_PER_MINUTE, 60_000, this.now);
    this.refreshes = new RateLimiter(READS_PER_MINUTE, 60_000, this.now);
    this.visitors = new RateLimiter(NEW_PER_MINUTE, 60_000, this.now);
  }

  /** `client` is who asks, when it is a visitor and not the relayer itself. */
  async look(mint: SolanaAddress, client?: string): Promise<Coin> {
    const known = this.known.get(mint);
    if (known && this.now() - known.readAt < FRESH_FOR_MS) return known.coin;
    const same = this.reading.get(mint);
    if (same) return same;
    // One that is known stays known when there is too much to read. Only its price gets too old in the end.
    if (known && this.refreshes.take(EVERYBODY) > 0)
      return { ...known.coin, price: known.coin.price && this.prices.of(mint) };
    if (!known) this.admit(client);
    const reading = this.read(mint, known).finally(() => this.reading.delete(mint));
    this.reading.set(mint, reading);
    return reading;
  }

  /** What it is worth as a fee, or undefined when the relayer does not take it as one, or not today. */
  async price(mint: SolanaAddress): Promise<TokenPrice | undefined> {
    return this.left() >= ONE_PAYMENT ? (await this.look(mint)).price : undefined;
  }

  /** Counts what a payment costs that brings nothing but such a coin. False when that is more than is left for today. */
  spend(lamports: bigint): boolean {
    if (lamports > this.left()) return false;
    this.spent.push({ at: this.now(), lamports });
    return true;
  }

  private left(): bigint {
    this.spent = this.spent.filter(({ at }) => this.now() - at < DAY_MS);
    return this.spent.reduce((left, { lamports }) => left - lamports, this.options.budget);
  }

  private admit(client: string | undefined): void {
    const retryAfter =
      (client === undefined ? 0 : this.visitors.take(client)) || this.limit.take(EVERYBODY);
    if (retryAfter === 0) return;
    throw new RelayError('rate_limited', 'too many coins are asked about', { retryAfter });
  }

  private async read(mint: SolanaAddress, known: Known | undefined): Promise<Coin> {
    const { pools, foundAt } = await this.find(mint, known);
    const price = pools.length > 0 ? await this.worth(mint, pools) : undefined;
    const coin = { pools, price };
    this.known.delete(mint);
    this.known.set(mint, { coin, readAt: this.now(), foundAt });
    if (this.known.size > MOST_KNOWN) this.known.delete(this.leastWanted());
    return coin;
  }

  /** An address that turned out to be no coin before any coin, and the oldest of them. */
  private leastWanted(): SolanaAddress {
    const all = [...this.known];
    return (all.find(([, { coin }]) => coin.pools.length === 0) ?? all[0]!)[0];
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

  private async worth(mint: SolanaAddress, pools: readonly ListedPool[]) {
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
