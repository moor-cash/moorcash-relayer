import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import type { KeptRecord, SolanaSource, SolanaSourceOptions } from '@moor/shielded/solana';

import type { Logger } from '../log';
import { nameOf } from './refusal';

/** A record of the pool as it is handed on, and as a line of the file holds it. */
export interface HistoryRecord {
  /** The first of its notes, counted from the pool's beginning. */
  leaf: number;
  slot: number;
  signature: string;
  time: number | null;
  /** Base64. */
  data: string;
}

export interface HistoryOptions {
  /** A reader of the pool, which checks whatever it is handed against the pool itself. */
  open: (
    options: Required<Pick<SolanaSourceOptions, 'kept' | 'keepData'>>,
  ) => { refresh(): Promise<unknown> } & Pick<SolanaSource, 'transactions'>;
  /** Where to keep it over a restart. */
  file: string | null;
  log: Logger;
}

/** Half a megabyte or so. */
export const HISTORY_PAGE = 250;

/**
 * What every wallet reads to find its notes, ready to be handed on: a node gives it one transaction at a time. It is
 * the same for everyone, and a wallet checks it against the pool, so a wrong one costs it a moment and nothing else.
 */
export class History {
  private records: HistoryRecord[] = [];
  private saved: HistoryRecord[];
  private readonly source: ReturnType<HistoryOptions['open']>;
  private isInFile = false;
  private hasWarned = false;

  constructor(private readonly options: HistoryOptions) {
    this.saved = options.file === null ? [] : readLines(options.file);
    this.source = options.open({
      keepData: true,
      kept: (from) => Promise.resolve(this.saved.filter((r) => r.leaf >= from).map(keptRecord)),
    });
  }

  /** Reads what is new. Until it is through, `page` tells what was there before. */
  async refresh(): Promise<void> {
    await this.source.refresh();
    this.saved = [];
    const all = this.source.transactions();
    const count = this.records.length;
    // The chain can take back a transaction, and the reader then starts again.
    const goesOn = count > 0 && all[count - 1]?.signature === this.records[count - 1]!.signature;
    const added = all.slice(goesOn ? count : 0).map(({ record, slot, signature, time, data }) => ({
      leaf: Number(record.firstLeaf),
      slot: Number(slot),
      signature,
      time,
      data: Buffer.from(data!).toString('base64'),
    }));
    if (goesOn && added.length === 0) return;
    this.records = goesOn ? this.records.concat(added) : added;
    this.save(goesOn ? added : null);
  }

  /** From the transaction with this note on, or from the next one after it. */
  page(from: number): { records: HistoryRecord[]; next: number | null } {
    const { records } = this;
    let [low, high] = [0, records.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (records[middle]!.leaf < from) low = middle + 1;
      else high = middle;
    }
    const end = low + HISTORY_PAGE;
    return { records: records.slice(low, end), next: records[end]?.leaf ?? null };
  }

  /** Adds these to the file, or writes all of it anew. */
  private save(added: HistoryRecord[] | null) {
    const { file, log } = this.options;
    if (file === null) return;
    try {
      if (added && this.isInFile) appendFileSync(file, lines(added));
      else {
        writeFileSync(`${file}.new`, lines(this.records));
        renameSync(`${file}.new`, file);
      }
      this.isInFile = true;
    } catch (error) {
      this.isInFile = false;
      if (!this.hasWarned) log.warn('the history cannot be saved', { error: nameOf(error) });
      this.hasWarned = true;
    }
  }
}

const lines = (records: readonly HistoryRecord[]) =>
  records.map((r) => `${JSON.stringify(r)}\n`).join('');

const keptRecord = ({ slot, signature, time, data }: HistoryRecord): KeptRecord => ({
  ...{ slot, signature, time },
  data: Uint8Array.from(Buffer.from(data, 'base64')),
});

/** What the file holds up to the first line that is no record, such as one a crash cut short. */
function readLines(file: string): HistoryRecord[] {
  const found: HistoryRecord[] = [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return found;
  }
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as Partial<HistoryRecord> | null;
      if (typeof r?.signature !== 'string' || typeof r.data !== 'string') break;
      if (!Number.isSafeInteger(r.leaf) || !Number.isSafeInteger(r.slot)) break;
      if (r.time !== null && !Number.isSafeInteger(r.time)) break;
      found.push(r as HistoryRecord);
    } catch {
      break;
    }
  }
  return found;
}
