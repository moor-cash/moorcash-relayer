import type { Address } from 'viem';

export interface ListedPool {
  pool: Address;
  /** Where withdrawals to a one-time address are paid out from. */
  forwarder: Address;
  /** The pool's first block. */
  firstBlock: number;
  /** Blocks to stay behind the newest one, which can still change. */
  behind: number;
}

/** The pools whose short list this relayer builds and signs for without being told, by chain. */
export const LISTED_POOLS: ReadonlyMap<number, ListedPool> = new Map([
  [
    4_663,
    {
      pool: '0x00000000333a85a114daE0eC29c4A626caEcd1bd',
      forwarder: '0xB33e6b2CF664b53870C94F6414Fc2Bd20214fe4C',
      firstBlock: 144_984_531,
      // About an hour.
      behind: 33_000,
    },
  ],
]);
