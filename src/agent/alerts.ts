import type { AlertLevel, Finding } from './decide';

/**
 * One alert as printed and posted. Details carry chain ids, amounts, public addresses and transaction hashes only:
 * never request data, client addresses, RPC URLs (they often hold an API key) or keys.
 */
export interface Alert {
  level: AlertLevel;
  event: string;
  detail: string;
  at: string;
}

export type AlertSink = (alert: Alert) => void;

const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Prints every alert as one JSON line, then posts it to `webhook` when one is set. A webhook that fails is reported on
 * stdout without its URL, which may carry a token.
 */
export function alertSink(
  webhook: string | null,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  post: typeof fetch = fetch,
): AlertSink {
  return (alert) => {
    write(JSON.stringify({ source: 'agent', ...alert }));
    if (!webhook) return;
    post(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(alert),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    }).then(
      (response) => {
        if (!response.ok) failed(`status ${response.status}`);
      },
      // The error's name only: fetch messages can quote the URL.
      (error: unknown) => failed(error instanceof Error ? error.name : 'unknown error'),
    );

    function failed(reason: string) {
      write(
        JSON.stringify({
          source: 'agent',
          level: 'warn',
          event: 'alert_webhook_failed',
          detail: `${alert.event}: ${reason}`,
          at: new Date().toISOString(),
        }),
      );
    }
  };
}

/**
 * Turns each round's findings into alerts: a condition alerts when it starts and again when it clears, not on every
 * round in between.
 */
export class Alerts {
  private active = new Map<string, Finding>();

  constructor(
    private readonly sink: AlertSink,
    private readonly now: () => Date = () => new Date(),
  ) {}

  update(findings: readonly Finding[]): void {
    const current = new Map(findings.map((finding) => [finding.key, finding]));
    for (const [key, finding] of current) {
      if (!this.active.has(key)) this.event(finding.level, finding.event, finding.detail);
    }
    for (const [key, finding] of this.active) {
      if (!current.has(key)) this.event('info', `${finding.event}_resolved`, finding.detail);
    }
    this.active = current;
  }

  event(level: AlertLevel, event: string, detail: string): void {
    this.sink({ level, event, detail, at: this.now().toISOString() });
  }
}
