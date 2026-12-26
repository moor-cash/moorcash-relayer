import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import { emptyLedger } from './ledger';
import type { Ledger } from './ledger';

/** What the agent must still know after a restart. */
export interface Memory {
  ledger: Ledger;
  reportAt: number;
  /** Set after the agent lifts a pause by itself, until the next transaction confirms. */
  trial: Trial | null;
}

export interface Trial {
  attempt: number;
  /** Failures in a row that led to the pause; one more ends the trial. */
  forgiven: number;
  lastConfirmed: string | null;
}

const LEDGER_AMOUNTS = ['earned', 'gasPaid', 'burned', 'stakeAdded'] as const;

/** A missing or damaged file starts over: it holds bookkeeping, nothing that moves money. */
export function recall(file: string, now: number, reportAt: number): Memory {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Memory;
    const ledger = { ...emptyLedger(now), ...saved.ledger };
    for (const key of LEDGER_AMOUNTS) ledger[key] = BigInt(ledger[key]);
    const trial = saved.trial ?? null;
    if (!Number.isFinite(saved.reportAt) || (trial && !isSound(trial))) throw new Error('damaged');
    return { ledger, reportAt: saved.reportAt, trial };
  } catch {
    return { ledger: emptyLedger(now), reportAt, trial: null };
  }
}

function isSound({ attempt, forgiven }: Trial): boolean {
  return Number.isSafeInteger(attempt) && Number.isSafeInteger(forgiven);
}

export function remember(file: string, memory: Memory): void {
  const text = JSON.stringify(memory, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  renameSync(`${file}.new`, file);
}
