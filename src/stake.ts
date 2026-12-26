import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

import type { Hex } from 'viem';

import { register, relayerState, stake } from './registry';
import type { RegistryContext } from './registry';

const DAY_MS = 24 * 60 * 60_000;

interface TopUp {
  at: number;
  amount: string;
}

export interface StakeKeeperOptions {
  connect: () => Promise<RegistryContext>;
  /** Runs a task while the hot wallet sends nothing else on that chain. */
  exclusive: <T>(chainId: number, task: () => Promise<T>) => Promise<T>;
  dailyLimit: bigint;
  file: string;
  now?: () => number;
}

/**
 * Puts the hot wallet's own stake token into its own stake when the agent asks, and refuses more than the operator
 * allows in a day. These are the only transactions this process sends besides relays, and neither can pay anyone else.
 */
export class StakeKeeper {
  private busy = false;

  constructor(private readonly options: StakeKeeperOptions) {}

  /** What was added in the last 24 hours, in base units. */
  addedToday(): bigint {
    return this.recent().reduce((sum, { amount }) => sum + BigInt(amount), 0n);
  }

  async add(amount: bigint): Promise<Hex> {
    if (amount <= 0n) throw new Error('nothing to stake');
    return this.alone(async (ctx) => {
      if (this.addedToday() + amount > this.options.dailyLimit) {
        throw new Error('over the daily limit');
      }
      // Counted before it is sent: a transaction whose outcome is unknown must not free up the limit again.
      return stake(ctx, amount, () => this.record(amount));
    });
  }

  /** Lists this relayer for the first time. The first stake is as large as the registry asks, so it has no daily limit. */
  async join(url: string, amount: bigint): Promise<Hex> {
    return this.alone(async (ctx) => {
      const state = await relayerState(ctx, ctx.wallet.account.address);
      if (state.registered) throw new Error('already registered');
      if (amount > state.minStake * 2n) throw new Error('more than twice the minimum stake');
      return register(ctx, url, amount);
    });
  }

  /** One at a time: an order the agent gave up waiting for may still be on its way. */
  private async alone(task: (ctx: RegistryContext) => Promise<Hex>): Promise<Hex> {
    if (this.busy) throw new Error('an earlier stake transaction is still on its way');
    this.busy = true;
    try {
      const ctx = await this.options.connect();
      return await this.options.exclusive(ctx.client.chain!.id, () => task(ctx));
    } finally {
      this.busy = false;
    }
  }

  private record(amount: bigint): void {
    const topUps = [...this.recent(), { at: this.now(), amount: amount.toString() }];
    // Replaced in one step, so that a crash cannot leave half a file.
    writeFileSync(`${this.options.file}.new`, JSON.stringify(topUps), { mode: 0o600 });
    renameSync(`${this.options.file}.new`, this.options.file);
  }

  /** A damaged file counts as a day's full limit from when it was written, and heals after that. */
  private recent(): TopUp[] {
    let text: string;
    try {
      text = readFileSync(this.options.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const topUps = parseTopUps(text) ?? [
      { at: statSync(this.options.file).mtimeMs, amount: this.options.dailyLimit.toString() },
    ];
    return topUps.filter(({ at }) => at > this.now() - DAY_MS);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function parseTopUps(text: string): TopUp[] | null {
  try {
    const saved = JSON.parse(text) as TopUp[];
    const sound = saved.every(({ at, amount }) => Number.isFinite(at) && /^\d+$/.test(amount));
    return sound ? saved : null;
  } catch {
    return null;
  }
}
