/**
 * The agent (ADR-0051): runs the relayer as a child process and looks after it the way its owner would. Every minute it
 * checks the relayer, its wallet, its stake and its RPCs, then sets the fee, moves to a backup RPC, adds stake, restarts,
 * pauses or tries again, all within limits the owner set, and tells the owner. It never reads the hot wallet key: the
 * relayer process signs, and refuses anything over those limits.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '../config';
import { Agent } from './agent';
import { Alerts, alertSink } from './alerts';
import { loadAgentConfig } from './config';
import { RelayerLink } from './link';
import { createObserver } from './observe';
import { Supervisor } from './supervisor';
import { Telegram } from './telegram';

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
  const telegram: Telegram | null =
    config.telegram &&
    new Telegram({
      ...config.telegram,
      answer: (command) => agent.answer(command),
      // Printed only: an alert about Telegram would go to Telegram.
      onState: (up) => alerts.note(up ? 'telegram_back' : 'telegram_down', 'commands and alerts'),
    });
  const alerts: Alerts = new Alerts(
    alertSink({
      webhook: config.alertWebhook,
      chat: telegram && ((text) => telegram.send(text)),
    }),
  );
  const link = new RelayerLink();
  // The webhook URL may hold a token and the relayer has no use for it, nor for the chat.
  const relayerEnv = { ...process.env };
  delete relayerEnv.AGENT_ALERT_WEBHOOK;
  delete relayerEnv.AGENT_TELEGRAM_TOKEN_FILE;

  const supervisor = new Supervisor({
    start: () => {
      const child = spawn(process.execPath, ['--import', 'tsx', RELAYER_ENTRY], {
        env: relayerEnv,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      link.attach(child);
      return child;
    },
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
  const agent: Agent = new Agent({
    config,
    observe: createObserver(config),
    alerts,
    relayer: {
      settings: (fees, rpc) => link.settings(fees, rpc),
      stake: (action, amount) => link.stake(action, amount),
      restart: () => supervisor.restart(),
    },
    report: (text) => {
      alerts.note('daily_report', text.replaceAll('\n', '; '));
      telegram?.send(text).catch(() => alerts.note('telegram_failed', 'daily report'));
    },
  });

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
  void telegram?.listen();
  timer = setTimeout(() => void round(), FIRST_CHECK_DELAY_MS);

  const stop = (signal: string) => {
    stopping = true;
    clearTimeout(timer);
    telegram?.stop();
    alerts.event('info', 'agent_stopping', signal);
    void supervisor.stop().then(() => process.exit(0));
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

main();
