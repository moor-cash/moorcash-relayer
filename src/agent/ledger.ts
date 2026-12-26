/** What the relayer earned and spent since the last daily report. Kept on disk, so a restart does not lose the day. */
import type { Observation } from './decide';
import { eth, moor, utc } from './format';

export interface Ledger {
  since: number;
  confirmed: number;
  failed: number;
  earned: bigint;
  gasPaid: bigint;
  burned: bigint;
  stakeAdded: bigint;
}

export function emptyLedger(since: number): Ledger {
  return {
    since,
    confirmed: 0,
    failed: 0,
    earned: 0n,
    gasPaid: 0n,
    burned: 0n,
    stakeAdded: 0n,
  };
}

/**
 * Adds what changed between two rounds, `added` being the stake put in between them. The relayer counts from zero again
 * after a restart.
 */
export function advance(
  ledger: Ledger,
  before: Observation | null,
  now: Observation,
  added = 0n,
): Ledger {
  const next = { ...ledger, stakeAdded: ledger.stakeAdded + added };
  if (now.stats !== 'unreachable') {
    const last = before && before.stats !== 'unreachable' ? before.stats : null;
    const restarted =
      last !== null && (now.stats.confirmed < last.confirmed || now.stats.failed < last.failed);
    const from = last === null || restarted ? null : last;
    // The first round after the agent starts only sets the mark: those counts may already be in the ledger.
    if (last !== null) {
      next.confirmed += now.stats.confirmed - (from?.confirmed ?? 0);
      next.failed += now.stats.failed - (from?.failed ?? 0);
      next.earned += now.stats.earned - (from?.earned ?? 0n);
      next.gasPaid += now.stats.gasPaid - (from?.gasPaid ?? 0n);
    }
  }
  const stakeBefore = before && typeof before.registry === 'object' ? before.registry : null;
  const stakeNow = typeof now.registry === 'object' ? now.registry : null;
  // The stake falls by itself only through the burn; an unstake moves it to pending.
  if (stakeBefore && stakeNow && stakeBefore.pending === stakeNow.pending) {
    const fell = stakeBefore.staked + added - stakeNow.staked;
    if (fell > 0n) next.burned += fell;
  }
  return next;
}

export function reportText(ledger: Ledger, now: number): string {
  const result = ledger.earned - ledger.gasPaid;
  return [
    `Since ${utc(ledger.since)}`,
    `Sent: ${ledger.confirmed} confirmed, ${ledger.failed} failed`,
    `Fees earned: ${eth(ledger.earned)}`,
    `Gas paid: ${eth(ledger.gasPaid)}`,
    `Left after gas: ${eth(result)}`,
    `Stake burned: ${moor(ledger.burned)}`,
    ...(ledger.stakeAdded > 0n ? [`Stake added: ${moor(ledger.stakeAdded)}`] : []),
    `Until ${utc(now)}`,
  ].join('\n');
}

/** The next time the clock reads `hour`:00 UTC after `now`. */
export function nextReportAt(now: number, hour: number): number {
  const at = new Date(now);
  at.setUTCHours(hour, 0, 0, 0);
  return at.getTime() > now ? at.getTime() : at.getTime() + 24 * 60 * 60_000;
}
