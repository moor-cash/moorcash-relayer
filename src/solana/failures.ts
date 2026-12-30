/** Failures on chain that notes may have before they wait: bad luck happens to honest payments too. */
const FREE = 3;
const FIRST_WAIT_MS = 20_000;
const LONGEST_WAIT_MS = 60 * 60_000;
const FORGOTTEN_AFTER_MS = 24 * 60 * 60_000;
const MOST = 10_000;

/**
 * Remembers notes whose transactions cost the relayer money and brought none. Whoever arranges for a payment to pass its
 * trial and then fail in the block, by emptying the recipient's account for example, could have it sent for ever: the
 * notes stay unspent, so they and not the payload are what is counted. Each further failure doubles the wait.
 */
export class Failures {
  private readonly seen = new Map<string, { count: number; at: number }>();

  constructor(private readonly now: () => number) {}

  add(notes: readonly string[]): void {
    const at = this.now();
    const count = Math.max(...notes.map((note) => this.count(note))) + 1;
    for (const note of notes) {
      // Set anew, so the first ones in the map are always those that failed longest ago.
      this.seen.delete(note);
      this.seen.set(note, { count, at });
    }
    for (const [note, { at: last }] of this.seen) {
      if (this.seen.size <= MOST && last + FORGOTTEN_AFTER_MS > at) break;
      this.seen.delete(note);
    }
  }

  /** Seconds until these notes are taken again, or 0. */
  wait(notes: readonly string[]): number {
    const until = Math.max(...notes.map((note) => this.until(note)));
    return Math.max(0, Math.ceil((until - this.now()) / 1_000));
  }

  private count(note: string): number {
    const found = this.seen.get(note);
    return found && found.at + FORGOTTEN_AFTER_MS > this.now() ? found.count : 0;
  }

  private until(note: string): number {
    const count = this.count(note);
    if (count < FREE) return 0;
    return this.seen.get(note)!.at + Math.min(FIRST_WAIT_MS * 2 ** (count - FREE), LONGEST_WAIT_MS);
  }
}
