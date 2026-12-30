import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import type { Address, Hex, PublicClient } from 'viem';

import type { Logger } from '../log';
import { ShortList } from './format';
import type { KeptList, Statement } from './format';
import { TwoAnswersError, entriesOf, readLogs } from './reader';
import type { PoolLog } from './reader';

export interface ListKeeperOptions {
  chainId: number;
  pool: Address;
  forwarder: Address;
  /** The pool's first block. */
  firstBlock: number;
  /** Newer blocks than this many are left for later, since they can still change. */
  behind: number;
  /** The most blocks to ask for at once (default 100,000). */
  mostBlocks?: number;
  client: PublicClient;
  signer: { signMessage(args: { message: string }): Promise<Hex> };
  /** Where the list is written down. Null: it is read from the chain again after each start. */
  file: string | null;
  log: Logger;
}

export type SignedStatement = Statement & { signature: Hex };

interface Place {
  block: number;
  log: number;
}

const VERSION = 1;
const POLL_MS = 60_000;
/** Most blocks asked for at once, and the least before a node that fails is taken at its word. */
const MOST_BLOCKS = 100_000;
const LEAST_BLOCKS = 1_000;
/** After so many blocks without a payment it is written down how far the reading is. */
const SAVE_BLOCKS = 20_000;

/** Follows a pool, keeps its short list (format.ts) and signs for it. */
export class ListKeeper {
  private list = new ShortList();
  /** The last log that is in it. */
  private last: Place | null = null;
  private next: number;
  /** The same as the file has it. */
  private saved: number;
  private span: number;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private said = '';

  constructor(private readonly options: ListKeeperOptions) {
    this.next = options.firstBlock;
    this.span = this.most;
    this.load();
    this.saved = this.next;
  }

  private get most(): number {
    return this.options.mostBlocks ?? MOST_BLOCKS;
  }

  start(): void {
    const poll = async () => {
      try {
        await this.read();
        this.said = '';
      } catch (error) {
        const reason = error instanceof Error ? error.message.split('\n')[0]! : String(error);
        // Once, not every minute for as long as it lasts.
        if (reason !== this.said)
          this.options.log.warn('list_behind', { chain: this.options.chainId, reason });
        this.said = reason;
      }
      if (!this.stopped) this.timer = setTimeout(() => void poll(), POLL_MS).unref();
    };
    void poll();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** What this relayer says of the first so many groups, or of as many of them as it can speak for. */
  async statement(groups: number): Promise<SignedStatement | null> {
    const statement = this.list.statement(groups);
    if (statement === null) return null;
    const { chainId, pool, signer } = this.options;
    const message = [
      'Moor short list',
      `Version: ${VERSION}`,
      `Chain: ${chainId}`,
      `Pool: ${pool.toLowerCase()}`,
      `Groups: ${statement.groups}`,
      `Digest: ${statement.digest}`,
    ].join('\n');
    return { ...statement, signature: await signer.signMessage({ message }) };
  }

  /** Takes in everything up to the newest settled block. */
  async read(): Promise<void> {
    const { client, behind } = this.options;
    const settled = Number(await client.getBlockNumber({ cacheTime: 0 })) - behind;
    while (this.next <= settled && !this.stopped) {
      const to = Math.min(settled, this.next + this.span - 1);
      let logs: PoolLog[];
      try {
        logs = await readLogs(client, this.options, BigInt(this.next), BigInt(to));
      } catch (error) {
        if (error instanceof TwoAnswersError || this.span <= LEAST_BLOCKS) throw error;
        // Perhaps that was too much at once.
        this.span = Math.floor(this.span / 2);
        continue;
      }
      const isLonger = this.take(logs.filter((log) => this.isNew(log)));
      this.next = to + 1;
      if (isLonger || this.next - this.saved >= SAVE_BLOCKS) this.save();
      this.span = Math.min(this.most, 2 * this.span);
    }
  }

  private take(logs: PoolLog[]): boolean {
    const last = logs.at(-1);
    if (last === undefined) return false;
    try {
      this.list.add(entriesOf(logs, this.options));
    } catch (error) {
      // The node may have left something out of the blocks before, so the next round asks for them once more.
      this.next = this.last?.block ?? this.options.firstBlock;
      throw error;
    }
    this.last = { block: Number(last.blockNumber), log: Number(last.logIndex) };
    return true;
  }

  private isNew({ blockNumber, logIndex }: PoolLog): boolean {
    if (this.last === null) return true;
    const block = Number(blockNumber);
    return (
      block > this.last.block || (block === this.last.block && Number(logIndex) > this.last.log)
    );
  }

  private load() {
    const { file, pool, chainId, log } = this.options;
    if (file === null) return;
    try {
      const kept = JSON.parse(readFileSync(file, 'utf8')) as {
        version: number;
        pool: string;
        last: Place | null;
        next?: number;
        list: KeptList;
      };
      if (kept.version !== VERSION || kept.pool !== pool) return;
      this.list = ShortList.from(kept.list);
      this.last = kept.last;
      this.next = kept.next ?? kept.last?.block ?? this.next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log.warn('list_unreadable', { chain: chainId });
    }
  }

  private save() {
    const { file, pool } = this.options;
    if (file === null) return;
    const { last, next, list } = this;
    const kept = { version: VERSION, pool, last, next, list: list.kept() };
    writeFileSync(`${file}.new`, JSON.stringify(kept), { mode: 0o600 });
    renameSync(`${file}.new`, file);
    this.saved = next;
  }
}
