import { SolanaNodeError, WRAPPED_SOL, fromBase58, toBase58 } from '@moor/shielded/solana';
import type { ListedPool, SolanaAddress, VenueName } from '@moor/shielded/solana';

/** Raydium's own list, which knows every pool of its programs. */
export const RAYDIUM_LIST = 'https://api-v3.raydium.io';

/** Its programs a price can be worked out for. */
const VENUES: Record<string, VenueName> = {
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'amm4',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'cpmm',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'clmm',
};
/** Of each kind, the largest: more of them make a price slow to read and rarely a better one. */
const POOLS = 3;
const LISTED = 10;
const TIMEOUT_MS = 5_000;

type Get = (url: string, options: { signal: AbortSignal }) => Promise<Response>;

/**
 * Finds the pools that trade a coin for SOL or USDC. Nothing the list says about a pool is used but where it is: what it
 * holds and what it asks is read from the chain.
 */
export function raydiumPools(url: string, usdc: SolanaAddress, get: Get = fetch) {
  const largest = async (mint: SolanaAddress, other: SolanaAddress): Promise<ListedPool[]> => {
    const query = new URLSearchParams({
      mint1: toBase58(mint),
      mint2: toBase58(other),
      poolType: 'all',
      poolSortField: 'liquidity',
      sortType: 'desc',
      pageSize: String(LISTED),
      page: '1',
    });
    try {
      const answer = await get(`${url}/pools/info/mint?${query}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return poolsIn(await answer.json()).slice(0, POOLS);
    } catch {
      throw new SolanaNodeError('the list of pools cannot be read');
    }
  };
  return async (mint: SolanaAddress): Promise<ListedPool[]> =>
    (await Promise.all([largest(mint, WRAPPED_SOL), largest(mint, usdc)])).flat();
}

function poolsIn(answer: unknown): ListedPool[] {
  const { data } = (answer as { data: { data: { programId: string; id: string }[] } }).data;
  return data.flatMap(({ programId, id }) => {
    const address = fromBase58(id);
    const venue = Object.hasOwn(VENUES, programId) ? VENUES[programId] : undefined;
    return venue ? [{ venue, address }] : [];
  });
}
