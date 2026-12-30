import {
  TOKEN_ACCOUNT_BYTES,
  TOKEN_PROGRAM,
  canPassThrough,
  createSeededAccount,
  initializeTokenAccount,
  seededAddress,
  toBase58,
} from '@moor/shielded/solana';
import type { SolanaAddress, SolanaRpc } from '@moor/shielded/solana';

import type { Logger } from '../log';
import { nameOf } from './refusal';
import type { Sender } from './sender';

export interface MiddlesOptions {
  rpc: Pick<SolanaRpc, 'accounts' | 'rent'>;
  /** Whose accounts they are named after, and who pays for them. */
  sender: Pick<Sender, 'address' | 'send'>;
  /** The account of the pool that signs for a swap. */
  authority: SolanaAddress;
  /** Tokens of the older token program that a swap may go through. */
  mints: readonly SolanaAddress[];
  log: Logger;
  now: () => number;
}

/** How many are looked at together. */
const WINDOW = 8;
/** Whoever spoils one pays for a swap; this keeps what the relayer pays for the next one below that. */
const MAKE_EVERY_MS = 10 * 60_000;

/**
 * A swap through a third token needs an account for what is between its two pools, which belongs to the pool and has to be
 * there before the swap. The relayer makes one per token and names it to everybody. Every route signs for the pool, so one
 * can give the account away or close it. Swaps through it then fail, nobody loses anything, and the relayer makes the next.
 */
export class Middles {
  private found = new Map<SolanaAddress, readonly SolanaAddress[]>();
  /** By token, the first number that is not known to be spoiled. */
  private readonly from = new Map<SolanaAddress, number>();
  private readonly madeAt = new Map<SolanaAddress, number>();
  private refreshing: Promise<void> | undefined;

  constructor(private readonly options: MiddlesOptions) {}

  /** By token, the accounts a swap can go through now. */
  get usable(): ReadonlyMap<SolanaAddress, readonly SolanaAddress[]> {
    return this.found;
  }

  /** Looks whether they are still fit, and makes one where none is. It never fails. */
  refresh(): Promise<void> {
    return (this.refreshing ??= this.lookAtAll().finally(() => (this.refreshing = undefined)));
  }

  private async lookAtAll(): Promise<void> {
    const found = new Map<SolanaAddress, readonly SolanaAddress[]>();
    for (const mint of this.options.mints) {
      try {
        const address = await this.lookAt(mint);
        if (address) found.set(mint, [address]);
      } catch (error) {
        this.options.log.warn('an account between two pools cannot be read or made', {
          error: nameOf(error),
        });
        const before = this.found.get(mint);
        if (before) found.set(mint, before);
      }
    }
    this.found = found;
  }

  private async lookAt(mint: SolanaAddress): Promise<SolanaAddress | undefined> {
    const { rpc, authority } = this.options;
    for (;;) {
      const first = this.from.get(mint) ?? 0;
      const seeds = Array.from({ length: WINDOW }, (_, i) => seedOf(mint, first + i));
      const addresses = seeds.map((seed) => this.addressOf(seed));
      const accounts = await rpc.accounts(addresses);
      const fit = accounts.findIndex((account) => canPassThrough(account, mint, authority));
      if (fit >= 0) return addresses[fit];
      const free = accounts.findIndex((account) => account === null);
      if (free >= 0) return this.make(mint, seeds[free]!);
      this.from.set(mint, first + WINDOW);
    }
  }

  private async make(mint: SolanaAddress, seed: string): Promise<SolanaAddress | undefined> {
    const { rpc, sender, authority, log, now } = this.options;
    const last = this.madeAt.get(mint);
    if (last !== undefined && now() - last < MAKE_EVERY_MS) return undefined;
    this.madeAt.set(mint, now());
    const address = this.addressOf(seed);
    await sender.send([
      createSeededAccount(
        sender.address,
        seed,
        await rpc.rent(TOKEN_ACCOUNT_BYTES),
        TOKEN_ACCOUNT_BYTES,
        TOKEN_PROGRAM,
      ),
      initializeTokenAccount(address, mint, authority),
    ]);
    log.info('made an account between two pools', { seed });
    return address;
  }

  private addressOf(seed: string): SolanaAddress {
    return seededAddress(this.options.sender.address, seed, TOKEN_PROGRAM);
  }
}

/** At most 32 letters, which is all the network takes. */
const seedOf = (mint: SolanaAddress, number: number) =>
  `moor-mid-${toBase58(mint).slice(0, 12)}-${number}`;
