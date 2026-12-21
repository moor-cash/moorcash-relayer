/**
 * The agent (ADR-0048 D2): runs the relayer as a child process, keeps it running, checks it and its wallet every
 * minute, alerts, and pauses it when something looks wrong. It never signs or sends a transaction and never reads the
 * hot wallet key; top-ups and stake changes are a person's job, from a separate wallet.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '../config';
import { Agent } from './agent';
import { Alerts, alertSink } from './alerts';
import { loadAgentConfig } from './config';
import { createObserver } from './observe';
import { Supervisor } from './supervisor';

/** Time the relayer gets to start listening before the first round. */
const FIRST_CHECK_DELAY_MS = 15_000;
const RELAYER_ENTRY = fileURLToPath(new URL('../main.ts', import.meta.url));

function main(): void {
  let config;
  try {
    config = loadAgentConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
  const alerts = new Alerts(alertSink(config.alertWebhook));
  // The webhook URL may hold a token and the relayer has no use for it.
  const relayerEnv = { ...process.env };
  delete relayerEnv.AGENT_ALERT_WEBHOOK;

  const supervisor = new Supervisor({
    start: () =>
      spawn(process.execPath, ['--import', 'tsx', RELAYER_ENTRY], {
        env: relayerEnv,
        stdio: ['ignore', 'inherit', 'inherit'],
      }),
    onExit: ({ code, signal, restartInMs }) => {
      const how = signal ? `signal ${signal}` : `code ${code}`;
      if (restartInMs === null) {
        alerts.event(
          'error',
          'relayer_config_error',
          `the relayer exited with ${how}; fix its configuration and restart the service`,
        );
      } else {
        alerts.event(
          'warn',
          'relayer_restarting',
          `the relayer exited with ${how}; restarting in ${restartInMs / 1_000} s`,
        );
      }
    },
  });
  const agent = new Agent({ config, observe: createObserver(config), alerts });

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const round = async () => {
    try {
      await agent.check();
    } catch (error) {
      alerts.event('error', 'check_failed', error instanceof Error ? error.name : 'unknown error');
    }
    if (!stopping) timer = setTimeout(() => void round(), config.intervalMs);
  };

  alerts.event(
    'info',
    'agent_started',
    `watching ${config.relayerAddress} at ${config.publicUrl} on chains ${[...config.chains.keys()].join(',')}` +
      (config.registry ? '' : '; no registry configured, stake and unstake are not watched'),
  );
  supervisor.start();
  timer = setTimeout(() => void round(), FIRST_CHECK_DELAY_MS);

  const stop = (signal: string) => {
    stopping = true;
    clearTimeout(timer);
    alerts.event('info', 'agent_stopping', signal);
    void supervisor.stop().then(() => process.exit(0));
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

main();
