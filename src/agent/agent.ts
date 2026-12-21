import { pauseReason, pauseRelayer } from '../pause';
import type { Alerts } from './alerts';
import type { AgentConfig } from './config';
import { evaluate, pauseTrigger } from './decide';
import type { Finding, Observation } from './decide';

export interface AgentOptions {
  config: Pick<
    AgentConfig,
    | 'publicUrl'
    | 'relayerAddress'
    | 'maxFailedSubmissions'
    | 'allowUnstake'
    | 'chains'
    | 'pauseFile'
  >;
  observe: () => Promise<Observation>;
  alerts: Alerts;
  now?: () => Date;
}

/**
 * One round of checks: read, decide, pause when a reason calls for it, alert on what changed. It only ever creates the
 * pause file; clearing it is left to a person, who should know why it was set before relaying resumes.
 */
export class Agent {
  constructor(private readonly options: AgentOptions) {}

  async check(): Promise<void> {
    const { config, alerts } = this.options;
    const findings = evaluate(await this.options.observe(), config);
    const trigger = pauseTrigger(findings);
    if (trigger?.pause) {
      try {
        pauseRelayer(config.pauseFile, trigger.pause, this.options.now?.() ?? new Date());
      } catch (error) {
        findings.push({
          key: 'pause_failed',
          level: 'error',
          event: 'pause_failed',
          detail: `could not write the pause file (${(error as NodeJS.ErrnoException).code ?? 'unknown'}); stop the relayer by hand`,
        });
      }
    }
    const reason = pauseReason(config.pauseFile);
    if (reason) findings.push(pausedFinding(reason));
    alerts.update(findings);
  }
}

function pausedFinding(reason: string): Finding {
  return {
    key: 'paused',
    level: 'error',
    event: 'paused',
    detail: `new relay requests are refused (${reason}); delete the pause file once this is dealt with`,
  };
}
