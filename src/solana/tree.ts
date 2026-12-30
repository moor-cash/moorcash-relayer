import { setTimeout as sleep } from 'node:timers/promises';

import {
  QUEUE_LENGTH,
  RECENT_ROOTS,
  SolanaNodeError,
  TREE_HEAD_BYTES,
  advance,
  readTree,
} from '@moor/shielded/solana';
import type { PoolAccounts, SolanaRpc, TreeState } from '@moor/shielded/solana';
import { numberToBytes } from 'viem';

import type { Logger } from '../log';
import { nameOf } from './refusal';
import type { Sender } from './sender';

export interface TreeOptions {
  rpc: SolanaRpc;
  pool: PoolAccounts;
  sender: Sender;
  log: Logger;
  now: () => number;
  /** The pause before asking a node again that refused while notes wait for their root. */
  retryMs: number;
}

const HASHES_PER_ADVANCE = 6;
const TRIES = 5;
/** A new root alone takes six of them, during which nothing else about the tree changes. */
const ADVANCES_IN_VAIN = 8;
const FIRST_REST_MS = 30_000;
const LONGEST_REST_MS = 10 * 60_000;
const ROOT_BYTES = 32;

/** The pool's tree. The pool leaves the hashing for later, and nobody can spend a note before it is done. */
export class Tree {
  private hashing: Promise<void> | undefined;
  /** Where the tree stood when hashing for it stopped helping. */
  private stuck: { stand: string; rest: number; until: number } | undefined;

  constructor(private readonly options: TreeOptions) {}

  async read(): Promise<TreeState> {
    const { rpc, pool } = this.options;
    const account = await rpc.account(pool.ref.tree, { offset: 0, length: TREE_HEAD_BYTES });
    if (!account) throw new SolanaNodeError('getAccountInfo: the node does not have the tree');
    return readTree(account.data);
  }

  async knows(root: bigint): Promise<boolean> {
    const { rpc, pool } = this.options;
    const ring = { offset: TREE_HEAD_BYTES, length: RECENT_ROOTS * ROOT_BYTES };
    const account = await rpc.account(pool.ref.tree, ring);
    if (!account || root === 0n) return false;
    const roots = Buffer.from(account.data);
    const wanted = numberToBytes(root, { size: ROOT_BYTES });
    for (let at = roots.indexOf(wanted); at >= 0; at = roots.indexOf(wanted, at + 1)) {
      if (at % ROOT_BYTES === 0) return true;
    }
    return false;
  }

  /**
   * Hashes until every waiting note is under a root. Safe to call at any time; calls made meanwhile share one run. It
   * never fails: what a node keeps it from doing is left to the next call.
   */
  finish(): Promise<void> {
    return (this.hashing ??= this.hashAll().finally(() => (this.hashing = undefined)));
  }

  private async hashAll(): Promise<void> {
    const { pool, sender, log, now, retryMs } = this.options;
    let failures = 0;
    let inVain = 0;
    let last = '';
    // Enough for a full queue.
    for (let sent = 0; sent < QUEUE_LENGTH; sent++) {
      try {
        const tree = await this.read();
        if (tree.rootLeaves === tree.queued) return;
        const stand = standOf(tree);
        if (stand === this.stuck?.stand && now() < this.stuck.until) return;
        inVain = stand === last ? inVain + 1 : 0;
        last = stand;
        if (inVain === ADVANCES_IN_VAIN) return this.rest(stand);
        await sender.send([advance(pool, HASHES_PER_ADVANCE)]);
      } catch (error) {
        log.warn('advance failed', { error: nameOf(error) });
        // Someone is waiting for this money, so not only when the next round comes.
        if (++failures === TRIES) return;
        // Longer each time: a node that is asked again at once keeps refusing.
        await sleep(retryMs * 2 ** (failures - 1));
      }
    }
  }

  /** A node that is behind, or lies, would have it pay for ever for a tree that seems to stand still. */
  private rest(stand: string): void {
    const again = this.stuck?.stand === stand;
    const rest = again ? Math.min(this.stuck!.rest * 2, LONGEST_REST_MS) : FIRST_REST_MS;
    this.stuck = { stand, rest, until: this.options.now() + rest };
    this.options.log.warn('the tree does not move', { restMs: rest });
  }
}

/** Everything about the tree that hashing changes. Notes that join the queue meanwhile do not count. */
const standOf = ({ inserted, rootLeaves, rootCount }: TreeState): string =>
  [inserted, rootLeaves, rootCount].join();
