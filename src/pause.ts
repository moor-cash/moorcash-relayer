import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

/**
 * The pause switch (ADR-0048 D2). While the file exists the relayer refuses new relay requests with `paused`; fees,
 * health and job status keep answering, so wallets move on to the next relayer and jobs already sent can still be
 * followed.
 */
export function isPaused(file: string | null): boolean {
  return file !== null && existsSync(file);
}

export interface Pause {
  reason: string;
  /** When it began, in milliseconds; null when a person made the file by hand. */
  at: number | null;
  /** Set when the agent may lift this pause itself: how many times in a row it has had to. */
  attempt: number | null;
  /** Set when the owner asked for it, so the owner can lift it from a chat as well. */
  byOwner: boolean;
}

/**
 * Creates the pause file with the reason in it. Returns false when the relayer was already paused; the first reason is
 * kept, since it is usually the one that explains the rest.
 */
export function pauseRelayer(
  file: string,
  reason: string,
  at: Date = new Date(),
  who: { attempt?: number; byOwner?: true } = {},
): boolean {
  try {
    writeFileSync(file, `${JSON.stringify({ reason, at: at.toISOString(), ...who })}\n`, {
      flag: 'wx',
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** Replaces the pause that is there: one that needs a person takes over from one the agent could lift. */
export function escalatePause(
  file: string,
  reason: string,
  at: Date = new Date(),
  who: { byOwner?: true } = {},
): void {
  writeFileSync(file, `${JSON.stringify({ reason, at: at.toISOString(), ...who })}\n`);
}

export function resumeRelayer(file: string): void {
  rmSync(file, { force: true });
}

/** Why the relayer is paused, or null when it is not. A file a person made by hand has no reason in it. */
export function readPause(file: string): Pause | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const byHand: Pause = { reason: 'pause file present', at: null, attempt: null, byOwner: false };
  try {
    const { reason, at, attempt, byOwner } = JSON.parse(text) as Record<string, unknown>;
    if (typeof reason !== 'string' || !reason) return byHand;
    const began = typeof at === 'string' ? Date.parse(at) : NaN;
    return {
      reason,
      at: Number.isNaN(began) ? null : began,
      attempt: Number.isSafeInteger(attempt) ? (attempt as number) : null,
      byOwner: byOwner === true,
    };
  } catch {
    return byHand;
  }
}
