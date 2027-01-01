import { SolanaNodeError, TOKEN_ACCOUNT_BYTES, VAULT_BYTES } from '@moor/shielded/solana';
import type { SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { zeroAddress } from 'viem';

import type { Logger } from '../log';
import { nameOf } from './refusal';

/** What one token is worth in lamports, for fees taken in that token: `lamports` for `units` of it. */
export interface TokenPrice {
  lamports: bigint;
  units: bigint;
}

/** What a transaction costs the user, in the units of the token it is paid in. */
export interface SolanaFees {
  /** One price for a payment and a swap, so the fee does not say which it was. */
  transaction: bigint;
  /** On top, when the recipient has no account for the token yet. */
  tokenAccount: bigint;
  /** On top, for the first swap that buys a token the pool has never had. */
  vault: bigint;
}

/** What has to be made in front of a payment, at the expense of whoever pays. */
export interface Extras {
  tokenAccount?: boolean;
  vault?: boolean;
}

export interface FeeOptions {
  rpc: Pick<SolanaRpc, 'rent'>;
  /** Undefined for a token this relayer takes no fee in. */
  price: (mint: SolanaAddress) => Promise<TokenPrice | undefined>;
  /** What it asks above its cost, in basis points. */
  marginBps: bigint;
  /** What the relayer pays to send one transaction. */
  sending: bigint;
  log: Logger;
  now: () => number;
}

interface Rents {
  /** Of an account without data, such as the record of a spent note. */
  empty: bigint;
  tokenAccount: bigint;
}

interface Quote {
  fees: SolanaFees;
  /** Counted from when it was last asked for. */
  until: number;
}

/** `advance` transactions a swap needs until its notes are under a root, one hash being about 190,000 units. */
const ADVANCES = 6n;
/** The rent of an account is a setting of the network, which has changed it before. */
const RENTS_FOR_MS = 10 * 60_000;
const ASK_AGAIN_MS = 30_000;
/** A wallet reads the fee and then spends a minute on the proof that commits to it, so a fee that rises waits for it. */
const QUOTE_GRACE_MS = 15 * 60_000;

/** What the relayer asks: its cost and a margin, at the network's prices of now. */
export class Fees {
  private rents: Rents | undefined;
  private readAgainAt = 0;
  private reading: Promise<void> | undefined;
  /** What it asked for each token, the newest last. Only tokens with a price are in here. */
  private readonly quotes = new Map<SolanaAddress, Quote[]>();

  constructor(private readonly options: FeeOptions) {}

  /** What it asks now in `mint`, or undefined when it takes no fee in it. */
  async in(mint: SolanaAddress): Promise<SolanaFees | undefined> {
    const worth = await this.worth(mint);
    if (!worth) return undefined;
    const { tokenAccount } = await this.currentRents();
    const inToken = (lamports: bigint) => this.withMargin(lamports, worth);
    const fees = {
      transaction: inToken(await this.cost()),
      tokenAccount: inToken(tokenAccount),
      vault: inToken(tokenAccount + (await this.rentOf(VAULT_BYTES))),
    };
    this.remember(mint, fees);
    return fees;
  }

  /** What it asks in `mint` for costs of so many lamports, or undefined when it takes no fee in it. */
  async priceOf(mint: SolanaAddress, lamports: bigint): Promise<bigint | undefined> {
    const worth = await this.worth(mint);
    return worth && (lamports > 0n ? this.withMargin(lamports, worth) : 0n);
  }

  async tokenAccountRent(): Promise<bigint> {
    return (await this.currentRents()).tokenAccount;
  }

  private withMargin(lamports: bigint, worth: TokenPrice): bigint {
    const asked = lamports * (10_000n + this.options.marginBps) * worth.units;
    const per = 10_000n * worth.lamports;
    return (asked + per - 1n) / per;
  }

  /** The least of what it asked in the last minutes. `in` has to be asked first. */
  least(mint: SolanaAddress, extras: Extras): bigint {
    const asked = (this.quotes.get(mint) ?? [])
      .filter(({ until }) => until > this.options.now())
      .map(({ fees }) => totalOf(fees, extras));
    return asked.reduce((least, fee) => (fee < least ? fee : least));
  }

  /** What one payment costs it: three records of spent notes, sending it, and the tree's work after it. */
  async cost(): Promise<bigint> {
    const { empty } = await this.currentRents();
    return 3n * empty + this.options.sending * (1n + ADVANCES);
  }

  /** The same with what is made in front of it. A vault comes with a token account of its own. */
  async costWith(made: { tokenAccounts: number; vaults: number }): Promise<bigint> {
    const { tokenAccount } = await this.currentRents();
    return (
      (await this.cost()) +
      BigInt(made.tokenAccounts + made.vaults) * tokenAccount +
      BigInt(made.vaults) * (await this.rentOf(VAULT_BYTES))
    );
  }

  async rentOf(bytes: number): Promise<bigint> {
    const { empty, tokenAccount } = await this.currentRents();
    return empty + ((tokenAccount - empty) / BigInt(TOKEN_ACCOUNT_BYTES)) * BigInt(bytes);
  }

  /** Reads the rents again when it is time, so that nobody who asks for a fee waits for it. It never fails. */
  refresh(): Promise<void> {
    if (this.options.now() < this.readAgainAt) return Promise.resolve();
    return (this.reading ??= this.read().finally(() => (this.reading = undefined)));
  }

  private async read(): Promise<void> {
    const { rpc, now, log } = this.options;
    try {
      const [empty, tokenAccount] = await Promise.all([rpc.rent(0), rpc.rent(TOKEN_ACCOUNT_BYTES)]);
      this.rents = { empty, tokenAccount };
      this.readAgainAt = now() + RENTS_FOR_MS;
    } catch (error) {
      log.warn('rents unread', { error: nameOf(error) });
      // With an answer from before there is no hurry, and without one the next caller needs it.
      if (this.rents) this.readAgainAt = now() + ASK_AGAIN_MS;
    }
  }

  private async currentRents(): Promise<Rents> {
    await this.refresh();
    if (!this.rents) throw new SolanaNodeError('no node says what an account costs');
    return this.rents;
  }

  /** A price that is wrong or missing takes one token out, and never makes a payment free. */
  private async worth(mint: SolanaAddress): Promise<TokenPrice | undefined> {
    if (mint === zeroAddress) return { lamports: 1n, units: 1n };
    const found = await this.options.price(mint).catch((error: unknown) => {
      this.options.log.warn('price unread', { error: nameOf(error) });
      return undefined;
    });
    return found && found.lamports > 0n && found.units > 0n ? found : undefined;
  }

  private remember(mint: SolanaAddress, fees: SolanaFees): void {
    const now = this.options.now();
    const until = now + QUOTE_GRACE_MS;
    const known = (this.quotes.get(mint) ?? []).filter((quote) => quote.until > now);
    const last = known.at(-1);
    const isSame =
      last?.fees.transaction === fees.transaction && last.fees.tokenAccount === fees.tokenAccount;
    if (isSame) last.until = until;
    else known.push({ fees, until });
    this.quotes.set(mint, known);
  }
}

export const totalOf = (fees: SolanaFees, extras: Extras): bigint =>
  fees.transaction +
  (extras.tokenAccount ? fees.tokenAccount : 0n) +
  (extras.vault ? fees.vault : 0n);
