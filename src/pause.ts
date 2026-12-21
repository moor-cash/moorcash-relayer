import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * The pause switch (ADR-0048 D2). While the file exists the relayer refuses new relay requests with `paused`; fees,
 * health and job status keep answering, so wallets move on to the next relayer and jobs already sent can still be
 * followed. The agent creates the file and never removes it: a person finds out why, then deletes it.
 */
export function isPaused(file: string | null): boolean {
  return file !== null && existsSync(file);
}

/**
 * Creates the pause file with the reason in it, for the person who clears it. Returns false when the relayer was
 * already paused; the first reason is kept, since it is usually the one that explains the rest.
 */
export function pauseRelayer(file: string, reason: string, at: Date = new Date()): boolean {
  try {
    writeFileSync(file, `${JSON.stringify({ reason, at: at.toISOString() })}\n`, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** Why the relayer is paused, or null when it is not. A file a person made by hand has no reason in it. */
export function pauseReason(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { reason } = JSON.parse(text) as { reason?: unknown };
    if (typeof reason === 'string' && reason) return reason;
  } catch {
    // Not written by the agent.
  }
  return 'pause file present';
}
