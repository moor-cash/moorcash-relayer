import type { Address } from 'viem';

export interface ListedPool {
  pool: Address;
  /** Where withdrawals to a one-time address are paid out from. */
  forwarder: Address;
  /** The pool's first block. */
  firstBlock: number;
  /** Blocks to stay behind the newest one, which can still change. */
  behind: number;
  /** Where the logs are read, best first, when the chain's RPCs may not search old ones. */
  nodes?: readonly string[];
  /** The most blocks those take in one request. */
  mostBlocks?: number;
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
  // The pools of the next three were still empty at the first block (2026-12-30).
  [
    1,
    {
      pool: '0x00000000B80ef2C89c470a743E8A7E9e1216DAbe',
      forwarder: '0x134CECb76DdC1C7d2Ed4e8b08C41D5DCa1e89a3C',
      firstBlock: 26_742_900,
      behind: 100,
      nodes: ['https://eth.api.pocket.network', 'https://rpc.mevblocker.io'],
      mostBlocks: 1_000,
    },
  ],
  [
    8_453,
    {
      pool: '0x00000000F1B3e335043A20F6647F4f3D51F4979D',
      forwarder: '0xAD473cB88C8755a9878E043CaFAF60816d414fA0',
      firstBlock: 77_207_000,
      behind: 9_000,
      nodes: ['https://base.api.pocket.network', 'https://base-rpc.publicnode.com'],
      mostBlocks: 10_000,
    },
  ],
  [
    56,
    {
      pool: '0x00000000F4CdA3678E4D463cC4173965233A6073',
      forwarder: '0x3f54FFAeFE87f454B745582D291e9471efac08b5',
      firstBlock: 142_363_000,
      behind: 1_000,
      nodes: ['https://bsc.api.pocket.network', 'https://bsc-rpc.blockreq.com'],
      mostBlocks: 500,
    },
  ],
]);
