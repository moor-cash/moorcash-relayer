import { readFileSync, statSync } from 'node:fs';

import { solanaAddress } from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';

import { ConfigError } from '../config';
import type { Logger } from '../log';
import type { TokenPrice } from './fees';

export type PriceList = ReadonlyMap<SolanaAddress, TokenPrice>;

export interface PricesOptions {
  /** Prices that stay as they are until the relayer is started again. */
  fixed: PriceList;
  /** A list that somebody else keeps up to date. Its prices count until the file is this old. */
  file: { path: string; maxAgeMs: number } | null;
  log: Logger;
  now?: () => number;
}

/** A price that moves further than this between two reads is taken for a slip. */
const MOST_CHANGE = 2n;

/** `mint=lamports:units`, separated by commas or lines: what `units` of the token are worth. */
export function pricesFrom(text: string): PriceList {
  return new Map(
    text
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [, mint, lamports, units] = /^(\w+)=(\d+):(\d+)$/.exec(entry) ?? [];
        const price = { lamports: BigInt(lamports ?? 0), units: BigInt(units ?? 0) };
        // A zero on one side makes the fee nothing, and on the other a sum that cannot be done.
        if (!mint || price.lamports === 0n || price.units === 0n) {
          throw new ConfigError(`${entry} is not a price: write mint=lamports:units, both over 0`);
        }
        return [mintOf(mint), price];
      }),
  );
}

function mintOf(text: string): SolanaAddress {
  try {
    return solanaAddress(text);
  } catch {
    throw new ConfigError(`${text} is not the address of a token`);
  }
}

/** The tokens this relayer takes its fee in, and what they are worth. */
export class Prices {
  private readonly now: () => number;
  /** The last price of each token that was believed. */
  private listed = new Map<SolanaAddress, TokenPrice>();
  private jumped: ReadonlySet<SolanaAddress> = new Set();
  private writtenAt = 0;
  private trouble = false;

  constructor(private readonly options: PricesOptions) {
    this.now = options.now ?? Date.now;
    if (options.file) this.take(readList(options.file.path));
  }

  get mints(): SolanaAddress[] {
    const all = new Set([...this.options.fixed.keys(), ...this.listed.keys()]);
    return [...all].filter((mint) => this.of(mint));
  }

  of(mint: SolanaAddress): TokenPrice | undefined {
    const { fixed, file } = this.options;
    const isOld = !file || this.writtenAt + file.maxAgeMs <= this.now();
    const listed = isOld || this.jumped.has(mint) ? undefined : this.listed.get(mint);
    return listed ?? fixed.get(mint);
  }

  /** Reads the file again. One that is missing or half written changes nothing, and gets old. */
  refresh(): void {
    const { file, log } = this.options;
    if (!file) return;
    try {
      this.take(readList(file.path));
      this.trouble = false;
    } catch {
      if (!this.trouble) log.warn('the file of prices cannot be read; the last ones stay for now');
      this.trouble = true;
    }
  }

  private take({ list, writtenAt }: { list: PriceList; writtenAt: number }): void {
    const jumped = new Set<SolanaAddress>();
    const next = new Map<SolanaAddress, TokenPrice>();
    for (const [mint, price] of list) {
      const before = this.listed.get(mint);
      const isSlip = before !== undefined && isFarFrom(before, price);
      if (isSlip) jumped.add(mint);
      next.set(mint, isSlip ? before : price);
    }
    if (jumped.size > this.jumped.size) {
      this.options.log.warn('a price moved too far at once; restart to take it as it is', {
        tokens: jumped.size,
      });
    }
    this.listed = next;
    this.jumped = jumped;
    this.writtenAt = writtenAt;
  }
}

function readList(path: string): { list: PriceList; writtenAt: number } {
  let text: string;
  let writtenAt: number;
  try {
    writtenAt = statSync(path).mtimeMs;
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError('SOLANA_TOKEN_PRICES_FILE cannot be read');
  }
  return { list: pricesFrom(text), writtenAt };
}

export function isFarFrom(a: TokenPrice, b: TokenPrice): boolean {
  const [one, other] = [a.lamports * b.units, b.lamports * a.units];
  return one > other * MOST_CHANGE || other > one * MOST_CHANGE;
}
