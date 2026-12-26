/** Exit code the relayer uses for a configuration error (main.ts); restarting cannot fix it. */
export const CONFIG_ERROR_EXIT = 2;
export const RESTART_BASE_MS = 1_000;
export const RESTART_CAP_MS = 60_000;
/** A run this long counts as healthy, and the next crash starts the backoff over. */
export const STABLE_RUN_MS = 5 * 60_000;
const STOP_GRACE_MS = 10_000;

/** 1 s, 2 s, 4 s ... up to a minute, by the number of quick crashes in a row before this one. */
export function restartDelay(quickCrashes: number): number {
  return Math.min(RESTART_CAP_MS, RESTART_BASE_MS * 2 ** quickCrashes);
}

/** The part of a ChildProcess the supervisor uses, so tests can hand it a fake. */
export interface Child {
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** How long until the next start; null when the supervisor will not restart it. */
  restartInMs: number | null;
}

export interface SupervisorOptions {
  start: () => Child;
  onExit: (info: ExitInfo) => void;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
}

/**
 * Keeps the relayer process running: restarts it whenever it exits, waiting longer after each quick crash so a
 * relayer that cannot start does not spin. A configuration error is left stopped, since it fails the same way every
 * time; the agent's checks keep reporting the relayer as unreachable until a person fixes it.
 */
export class Supervisor {
  private child: Child | null = null;
  private startedAt = 0;
  private quickCrashes = 0;
  private stopped = false;
  private cancelRestart: (() => void) | null = null;
  private readonly now: () => number;
  private readonly schedule: (run: () => void, ms: number) => () => void;

  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.schedule =
      options.schedule ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
  }

  start(): void {
    if (this.stopped || this.child) return;
    this.cancelRestart = null;
    this.startedAt = this.now();
    const child = this.options.start();
    this.child = child;
    child.once('exit', (code, signal) => this.exited(code, signal));
  }

  /** Ends a relayer that hangs, so that it is started again like one that crashed. */
  restart(): void {
    const child = this.child;
    if (!child || this.stopped) return;
    const forceKill = this.schedule(() => child.kill('SIGKILL'), STOP_GRACE_MS);
    child.once('exit', forceKill);
    child.kill('SIGTERM');
  }

  /** Stops the relayer and does not restart it; resolves once it has exited. */
  stop(): Promise<void> {
    this.stopped = true;
    this.cancelRestart?.();
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const forceKill = this.schedule(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      child.once('exit', () => {
        forceKill();
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.child = null;
    if (this.stopped) return;
    if (code === CONFIG_ERROR_EXIT) {
      this.options.onExit({ code, signal, restartInMs: null });
      return;
    }
    if (this.now() - this.startedAt >= STABLE_RUN_MS) this.quickCrashes = 0;
    const delay = restartDelay(this.quickCrashes);
    this.quickCrashes += 1;
    this.options.onExit({ code, signal, restartInMs: delay });
    this.cancelRestart = this.schedule(() => this.start(), delay);
  }
}
