export interface Widening {
  most: number;
  /** How many questions the node has turned away so far. */
  turnedAway: () => number;
}

/**
 * Runs tasks side by side, at most `start` at a time, in the order they came. With `widening` there is room for more
 * with every task that ends well, and for half as many once the node turns questions away.
 */
export class Lanes {
  private width: number;
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  /** How often the lanes were narrowed. A task from before that says nothing about the width since. */
  private narrowed = 0;
  private turnedAway: number;

  constructor(
    private readonly start: number,
    private readonly widening?: Widening,
  ) {
    this.width = start;
    this.turnedAway = widening?.turnedAway() ?? 0;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running < this.width) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    const { narrowed } = this;
    try {
      return await task();
    } finally {
      this.adapt(narrowed);
      this.running--;
      while (this.waiting.length > 0 && this.running < Math.floor(this.width)) {
        this.running++;
        this.waiting.shift()!();
      }
    }
  }

  private adapt(narrowedBefore: number): void {
    if (!this.widening) return;
    const turnedAway = this.widening.turnedAway();
    if (turnedAway > this.turnedAway && narrowedBefore === this.narrowed) {
      this.width = Math.max(this.start, Math.floor(this.width / 2));
      this.narrowed++;
    } else if (narrowedBefore === this.narrowed) {
      // Twice as wide with every round at first, and with care once the node has said where its limit is.
      const step = this.narrowed === 0 ? 1 : 1 / this.width;
      this.width = Math.min(this.widening.most, this.width + step);
    }
    this.turnedAway = turnedAway;
  }
}
