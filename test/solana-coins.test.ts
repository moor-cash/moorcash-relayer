import {
  SolanaNodeError,
  TOKEN_PROGRAM,
  WRAPPED_SOL,
  solanaAddress,
  toBase58,
  tokenAccountOf,
} from '@moor/shielded/solana';
import type { ListedPool, SolanaAddress } from '@moor/shielded/solana';
import { recordedPool } from '@moor/shielded/solana/recorded-pools';
import type { Recording } from '@moor/shielded/solana/recorded-pools';
import recordings from '@moor/shielded/solana/recorded-pools/amm4' with { type: 'json' };
import { LISTED_TOKENS } from '@moor/shielded/solana-tokens';
import { describe, expect, it, vi } from 'vitest';

import { RelayError } from '../src/relayer';
import { Coins } from '../src/solana/coins';
import { raydiumPools } from '../src/solana/raydium';

const MINUTE = 60_000;
const numbered = (i: number) => solanaAddress(`0x${i.toString(16).padStart(64, '0')}`);
const recorded = (id: string) =>
  recordedPool((recordings as unknown as Recording[]).find((r) => r.pool.startsWith(id))!);
const chain = [recorded('58oQ'), recorded('6Umm')];
const [usdc, ray] = ['USDC', 'RAY'].map((s) => LISTED_TOKENS.find((t) => t.symbol === s)!) as [
  (typeof LISTED_TOKENS)[number],
  (typeof LISTED_TOKENS)[number],
];
const holder = solanaAddress(`0x${'77'.repeat(32)}`);

/** A relayer's look at the market, with the pools of RAY standing for those of a coin that is not listed. */
function look({ find = () => Promise.resolve([...ray.pools]), held = 0n } = {}) {
  let now = 0;
  const own = tokenAccountOf(holder, ray.mint, TOKEN_PROGRAM);
  const account = new Uint8Array(165);
  new DataView(account.buffer).setBigUint64(64, held, true);
  const read = vi.fn((addresses: readonly SolanaAddress[]) =>
    Promise.resolve(
      addresses.map((a) =>
        a === own && held > 0n
          ? { owner: TOKEN_PROGRAM, data: account }
          : (chain.map((p) => p.get(a)).find(Boolean) ?? null),
      ),
    ),
  );
  const asked = vi.fn<(mint: SolanaAddress) => Promise<ListedPool[]>>(find);
  const coins = new Coins({ find: asked, read, usdc, holder: () => holder, now: () => now });
  return { coins, asked, read, wait: (ms: number) => (now += ms) };
}

describe('a coin somebody asks about', () => {
  it('has the pools that trade it and what it is worth', async () => {
    const { coins } = look();
    const { pools, price } = await coins.look(ray.mint);
    expect(pools).toEqual(ray.pools);
    const inSol = Number((price!.lamports * 1_000_000n) / price!.units) / 1e9;
    expect(inSol * 60).toBeGreaterThan(0.5);
    expect(inSol * 60).toBeLessThan(5);
  });

  it('is worth nothing to the relayer where nothing trades it', async () => {
    const { coins } = look({ find: () => Promise.resolve([]) });
    expect(await coins.look(ray.mint)).toEqual({ pools: [], price: undefined });
  });

  it('is worth nothing to it where the pools are too small, which are named all the same', async () => {
    const thin = chain[1]!;
    const { coins, read } = look();
    const answer = read.getMockImplementation()!;
    read.mockImplementation(async (addresses) => {
      const accounts = await answer(addresses);
      return accounts.map((account, i) => {
        const isVault = account?.data.length === 165 && thin.get(addresses[i]!);
        if (!isVault) return account;
        const data = account.data.slice();
        new DataView(data.buffer).setBigUint64(64, 1_000_000_000n, true);
        return { ...account, data };
      });
    });
    const { pools, price } = await coins.look(ray.mint);
    expect(pools).toEqual(ray.pools);
    expect(price).toBeUndefined();
  });

  it('is no longer taken for a fee once the relayer holds a good deal of it', async () => {
    const { price } = await look({ held: 1_000_000n }).coins.look(ray.mint);
    expect(price).toBeDefined();
    const rich = await look({ held: 1_000_000_000_000n }).coins.look(ray.mint);
    expect(rich.price).toBeUndefined();
    expect(rich.pools).toEqual(ray.pools);
  });

  it('is read once for all who ask within a minute, and its pools are looked up every ten', async () => {
    const { coins, asked, read, wait } = look();
    await Promise.all([coins.look(ray.mint), coins.look(ray.mint)]);
    await coins.look(ray.mint);
    expect(asked).toHaveBeenCalledTimes(1);
    const reads = read.mock.calls.length;
    wait(MINUTE);
    await coins.look(ray.mint);
    expect(read.mock.calls.length).toBeGreaterThan(reads);
    expect(asked).toHaveBeenCalledTimes(1);
    wait(10 * MINUTE);
    await coins.look(ray.mint);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('keeps the pools it had when the list does not answer, and says so when it had none', async () => {
    const { coins, asked, wait } = look();
    await coins.look(ray.mint);
    asked.mockRejectedValue(new SolanaNodeError('no answer'));
    wait(11 * MINUTE);
    expect((await coins.look(ray.mint)).pools).toEqual(ray.pools);
    await expect(coins.look(usdc.mint)).rejects.toThrow('no answer');
  });

  it('is asked about a hundred times a minute at the most, whoever asks', async () => {
    const { coins, asked } = look({ find: () => Promise.resolve([]) });

    for (let i = 1; i <= 100; i++) await coins.look(numbered(i));
    const refused = await coins.look(numbered(101)).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RelayError);
    expect((refused as RelayError).code).toBe('rate_limited');
    expect(asked).toHaveBeenCalledTimes(100);
  });
});

describe("Raydium's list of pools", () => {
  const AMM4 = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
  const CPMM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
  const id = (i: number) => toBase58(numbered(i));
  const answers = (bySide: Record<string, unknown>) =>
    vi.fn((url: string) => {
      const other = new URL(url).searchParams.get('mint2')!;
      return Promise.resolve(new Response(JSON.stringify(bySide[other])));
    });
  const list = (...data: unknown[]) => ({ success: true, data: { data } });

  it('gives the three largest with SOL and with USDC, of the programs a price is known for', async () => {
    const fetch = answers({
      [toBase58(WRAPPED_SOL)]: list(
        { programId: AMM4, id: id(1) },
        { programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', id: id(2) },
        { programId: CPMM, id: id(3) },
        { programId: CPMM, id: id(4) },
        { programId: CPMM, id: id(5) },
      ),
      [usdc.base58]: list({ programId: AMM4, id: id(6) }),
    });
    const pools = await raydiumPools('https://list.example', usdc.mint, fetch)(ray.mint);
    expect(pools.map((p) => [p.venue, toBase58(p.address)])).toEqual([
      ['amm4', id(1)],
      ['cpmm', id(3)],
      ['cpmm', id(4)],
      ['amm4', id(6)],
    ]);
    expect(fetch.mock.calls.every(([url]) => url.includes(`mint1=${ray.base58}`))).toBe(true);
  });

  it('is no answer when it is anything else', async () => {
    const nonsense = [null, {}, { success: false }, list({ programId: AMM4, id: '../x' }), list(7)];
    for (const said of nonsense) {
      const fetch = answers({ [toBase58(WRAPPED_SOL)]: said, [usdc.base58]: list() });
      await expect(
        raydiumPools('https://list.example', usdc.mint, fetch)(ray.mint),
      ).rejects.toThrow(SolanaNodeError);
    }
    const down = () => Promise.resolve(new Response('busy', { status: 502 }));
    await expect(raydiumPools('https://list.example', usdc.mint, down)(ray.mint)).rejects.toThrow(
      SolanaNodeError,
    );
  });
});
