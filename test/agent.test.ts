import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Agent } from '../src/agent/agent';
import type { AgentOptions } from '../src/agent/agent';
import { Alerts, alertSink } from '../src/agent/alerts';
import type { Alert } from '../src/agent/alerts';
import { loadAgentConfig } from '../src/agent/config';
import type { AgentConfig } from '../src/agent/config';
import { balanceState, evaluate, pauseTrigger, stakeState } from '../src/agent/decide';
import type { ChainReading, DecideConfig, Observation, StatsReading } from '../src/agent/decide';
import { asStats } from '../src/agent/observe';
import {
  CONFIG_ERROR_EXIT,
  RESTART_CAP_MS,
  STABLE_RUN_MS,
  Supervisor,
  restartDelay,
} from '../src/agent/supervisor';
import type { Child, ExitInfo } from '../src/agent/supervisor';
import { ConfigError } from '../src/config';
import { NATIVE_FEE_KEY } from '../src/relayer';
import { CHAIN_ID, FEE, GWEI, POOL, RELAYER, chainConfig } from './helpers';

const PUBLIC_URL = 'https://relay.example';
const OTHER = getAddress('0x00000000000000000000000000000000000000dd');
const MIN_BALANCE = 10n ** 16n;
const MIN_STAKE = 1_000n;

const decideConfig: DecideConfig = {
  publicUrl: PUBLIC_URL,
  relayerAddress: RELAYER,
  maxFailedSubmissions: 3,
  allowUnstake: false,
  stakeDailyLimit: 0n,
  chains: new Map([[CHAIN_ID, { ...chainConfig, minBalance: MIN_BALANCE }]]),
};

const healthyStats: StatsReading = {
  relayer: RELAYER,
  fees: { [CHAIN_ID]: FEE },
  confirmed: 0,
  failed: 0,
  consecutiveFailures: 0,
  earned: 0n,
  gasPaid: 0n,
  stakedToday: 0n,
  lastConfirmed: null,
};
const healthyChain: ChainReading = {
  chainId: CHAIN_ID,
  balance: 10n * MIN_BALANCE,
  gasPrice: 2n * GWEI,
  burnBps: 0,
  rpc: ['ok'],
};

/** Everything in order: the state the agent sees on a quiet day. */
function healthy(): Observation {
  return {
    publicFees: { fees: { [String(CHAIN_ID)]: { [NATIVE_FEE_KEY]: FEE.toString() } } },
    stats: healthyStats,
    lastConfirmed: null,
    chains: [{ ...healthyChain }],
    registry: {
      registered: true,
      url: `${PUBLIC_URL}/`,
      staked: 2n * MIN_STAKE,
      pending: 0n,
      unlockAt: 0n,
      active: true,
      minStake: MIN_STAKE,
      keepStake: (MIN_STAKE * 9n) / 10n,
      held: 0n,
    },
  };
}

const events = (obs: Observation, config = decideConfig) =>
  evaluate(obs, config).map((f) => f.event);

/** Limits off, as in a setup where a person does everything but watch. */
const agentConfig = (dir: string): AgentConfig => ({
  ...decideConfig,
  alertWebhook: null,
  intervalMs: 60_000,
  pauseFile: join(dir, 'paused'),
  memoryFile: join(dir, 'agent.json'),
  statsUrl: 'http://127.0.0.1:1/stats',
  registry: null,
  feeMarginPercent: 10,
  gasPerRelay: 1_030_000,
  stakeTargetPercent: 110,
  telegram: null,
  reportHourUtc: 8,
});
const idleRelayer: AgentOptions['relayer'] = {
  settings: () => undefined,
  stake: () => Promise.reject(new Error('not expected')),
  restart: () => undefined,
};

describe('restart backoff', () => {
  it('doubles from one second and stops at a minute', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 20].map(restartDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ]);
    expect(restartDelay(1_000)).toBe(RESTART_CAP_MS);
  });
});

class FakeChild extends EventEmitter implements Child {
  signals: (NodeJS.Signals | undefined)[] = [];
  kill(signal?: NodeJS.Signals) {
    this.signals.push(signal);
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit('exit', code, signal);
  }
}

describe('Supervisor', () => {
  let clock: number;
  let children: FakeChild[];
  let exits: ExitInfo[];
  let pending: { run: () => void; ms: number; cancelled: boolean }[];
  let supervisor: Supervisor;

  beforeEach(() => {
    clock = 0;
    children = [];
    exits = [];
    pending = [];
    supervisor = new Supervisor({
      start: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      onExit: (info) => exits.push(info),
      now: () => clock,
      schedule: (run, ms) => {
        const entry = { run, ms, cancelled: false };
        pending.push(entry);
        return () => (entry.cancelled = true);
      },
    });
  });

  /** Lets the latest scheduled restart happen. */
  const fire = () => pending.at(-1)!.run();

  it('restarts a crashing relayer with a growing delay, and starts over after a stable run', () => {
    supervisor.start();
    for (let i = 0; i < 8; i++) {
      clock += 100;
      children.at(-1)!.exit(1);
      fire();
    }
    expect(exits.map((e) => e.restartInMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(children).toHaveLength(9);

    clock += STABLE_RUN_MS;
    children.at(-1)!.exit(null, 'SIGKILL');
    expect(exits.at(-1)).toEqual({ code: null, signal: 'SIGKILL', restartInMs: 1_000 });
  });

  it('leaves a relayer with a configuration error stopped', () => {
    supervisor.start();
    children[0]!.exit(CONFIG_ERROR_EXIT);
    expect(exits).toEqual([{ code: CONFIG_ERROR_EXIT, signal: null, restartInMs: null }]);
    expect(pending).toHaveLength(0);
  });

  it('stops the relayer on request and does not restart it', async () => {
    supervisor.start();
    const stopped = supervisor.stop();
    expect(children[0]!.signals).toEqual(['SIGTERM']);
    children[0]!.exit(0);
    await stopped;
    expect(exits).toEqual([]);
    expect(pending.every((p) => p.cancelled)).toBe(true);
    supervisor.start();
    expect(children).toHaveLength(1);
  });

  it('cancels a scheduled restart when stopped between runs', async () => {
    supervisor.start();
    children[0]!.exit(1);
    await supervisor.stop();
    expect(pending[0]!.cancelled).toBe(true);
  });
});

describe('thresholds', () => {
  it('warns under twice the balance floor and alarms at or below it', () => {
    expect(balanceState(2n * MIN_BALANCE, MIN_BALANCE)).toBe('ok');
    expect(balanceState(2n * MIN_BALANCE - 1n, MIN_BALANCE)).toBe('low');
    expect(balanceState(MIN_BALANCE + 1n, MIN_BALANCE)).toBe('low');
    expect(balanceState(MIN_BALANCE, MIN_BALANCE)).toBe('below_minimum');
    expect(balanceState(0n, 0n)).toBe('below_minimum');
  });

  it('warns once burns took the stake under the minimum, and alarms once the registry dropped it', () => {
    const state = (staked: bigint, active = true) =>
      stakeState({ staked, active, minStake: MIN_STAKE });
    expect(state(MIN_STAKE)).toBe('ok');
    expect(state(999n)).toBe('burned_down');
    expect(state(899n, false)).toBe('not_listed');
    // Dropped once, a relayer needs the whole minimum again.
    expect(state(950n, false)).toBe('not_listed');
  });
});

describe('evaluate', () => {
  it('finds nothing on a quiet day', () => {
    expect(evaluate(healthy(), decideConfig)).toEqual([]);
  });

  it('reports wallet, gas, stake, URL and reachability problems without pausing', () => {
    const obs: Observation = {
      ...healthy(),
      publicFees: { fees: { [String(CHAIN_ID)]: { [NATIVE_FEE_KEY]: '1' } } },
      chains: [{ ...healthyChain, balance: MIN_BALANCE + 1n, gasPrice: 51n * GWEI }],
      registry: {
        registered: true,
        url: 'https://elsewhere.example',
        staked: 950n,
        pending: 0n,
        unlockAt: 0n,
        active: true,
        minStake: MIN_STAKE,
        keepStake: (MIN_STAKE * 9n) / 10n,
        held: 0n,
      },
    };
    const findings = evaluate(obs, decideConfig);
    expect(findings.map((f) => f.event)).toEqual([
      'public_fees_mismatch',
      'balance_low',
      'gas_above_limit',
      'stake_burned_down',
      'registry_url_mismatch',
    ]);
    expect(pauseTrigger(findings)).toBeUndefined();

    expect(
      events({
        ...healthy(),
        publicFees: 'unreachable',
        stats: 'unreachable',
        registry: 'unreachable',
      }),
    ).toEqual(['public_url_down', 'relayer_unreachable', 'registry_unreachable']);
    expect(
      events({ ...healthy(), chains: [{ ...healthyChain, balance: null, gasPrice: 1n }] }),
    ).toEqual(['rpc_unreachable']);
  });

  it('alarms when a confirmed transaction has no receipt on the agent RPC', () => {
    const txHash = `0x${'ab'.repeat(32)}` as const;
    expect(
      events({ ...healthy(), lastConfirmed: { chainId: CHAIN_ID, txHash, onChain: false } }),
    ).toEqual(['confirmed_tx_missing']);
    expect(
      events({ ...healthy(), lastConfirmed: { chainId: CHAIN_ID, txHash, onChain: true } }),
    ).toEqual([]);
  });

  it('pauses when the relayer signs with a key it is not registered with', () => {
    const findings = evaluate(
      { ...healthy(), stats: { ...healthyStats, relayer: OTHER, consecutiveFailures: 0 } },
      decideConfig,
    );
    expect(pauseTrigger(findings)).toMatchObject({ event: 'config_mismatch' });
    expect(pauseTrigger(findings)!.pause).toMatch(/^config_mismatch/);
  });

  it('pauses after the configured number of failed submissions in a row', () => {
    const at = (failures: number) =>
      pauseTrigger(
        evaluate(
          {
            ...healthy(),
            stats: { ...healthyStats, relayer: RELAYER, consecutiveFailures: failures },
          },
          decideConfig,
        ),
      );
    expect(at(2)).toBeUndefined();
    expect(at(3)).toMatchObject({
      event: 'failed_submissions',
      pause: 'failed_submissions: 3 in a row',
    });
  });

  it('pauses on an unstake nobody announced, and only warns while one is expected', () => {
    const unstaking: Observation = {
      ...healthy(),
      registry: {
        registered: true,
        url: PUBLIC_URL,
        staked: 2n * MIN_STAKE,
        pending: 500n,
        unlockAt: 1_900_000_000n,
        active: true,
        minStake: MIN_STAKE,
        keepStake: (MIN_STAKE * 9n) / 10n,
        held: 0n,
      },
    };
    const unexpected = pauseTrigger(evaluate(unstaking, decideConfig));
    expect(unexpected).toMatchObject({ event: 'unstake_started', level: 'error' });
    expect(unexpected!.pause).toMatch(/^unexpected_unstake/);

    const expected = evaluate(unstaking, { ...decideConfig, allowUnstake: true });
    expect(expected).toMatchObject([{ event: 'unstake_started', level: 'warn' }]);
    expect(pauseTrigger(expected)).toBeUndefined();
  });

  it('alarms when the registry stops listing the relayer or it is not registered', () => {
    const registry = healthy().registry as Exclude<Observation['registry'], string>;
    expect(
      events({ ...healthy(), registry: { ...registry, staked: 899n, active: false } }),
    ).toEqual(['stake_below_minimum']);
    expect(events({ ...healthy(), registry: { ...registry, registered: false } })).toEqual([
      'not_registered',
    ]);
  });
});

describe('Agent.check', () => {
  let dir: string;
  let pauseFile: string;
  let alerts: Alert[];
  let observation: Observation;
  let agent: Agent;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relayer-agent-'));
    pauseFile = join(dir, 'paused');
    alerts = [];
    observation = healthy();
    agent = new Agent({
      config: agentConfig(dir),
      relayer: idleRelayer,
      observe: () => Promise.resolve(observation),
      alerts: new Alerts(
        (alert) => alerts.push(alert),
        () => new Date(0),
      ),
      now: () => new Date(0),
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('pauses once with the reason, alerts once, and keeps the pause until its wait is over', async () => {
    await agent.check();
    expect(alerts).toEqual([]);
    expect(existsSync(pauseFile)).toBe(false);

    observation = {
      ...healthy(),
      stats: { ...healthyStats, relayer: RELAYER, consecutiveFailures: 3 },
    };
    await agent.check();
    expect(JSON.parse(readFileSync(pauseFile, 'utf8'))).toEqual({
      reason: 'failed_submissions: 3 in a row',
      at: '1970-01-01T00:00:00.000Z',
      attempt: 0,
    });
    expect(alerts.map((a) => [a.level, a.event])).toEqual([
      ['error', 'failed_submissions'],
      ['error', 'paused'],
    ]);

    // A restart resets the relayer's counter, which alone does not end the pause.
    observation = healthy();
    await agent.check();
    await agent.check();
    expect(existsSync(pauseFile)).toBe(true);
    expect(alerts.map((a) => a.event)).toEqual([
      'failed_submissions',
      'paused',
      'failed_submissions_resolved',
    ]);

    rmSync(pauseFile);
    await agent.check();
    expect(alerts.at(-1)).toMatchObject({ level: 'info', event: 'paused_resolved' });
  });

  it('keeps the first reason when a second one turns up', async () => {
    observation = {
      ...healthy(),
      stats: { ...healthyStats, relayer: OTHER, consecutiveFailures: 0 },
    };
    await agent.check();
    observation = {
      ...healthy(),
      stats: { ...healthyStats, relayer: RELAYER, consecutiveFailures: 5 },
    };
    await agent.check();
    expect(readFileSync(pauseFile, 'utf8')).toContain('config_mismatch');
  });

  it('reports a pause file a person made by hand', async () => {
    writeFileSync(pauseFile, '');
    await agent.check();
    expect(alerts.map((a) => a.event)).toEqual(['paused']);
    expect(alerts[0]!.detail).toContain('pause file present');
  });

  it('says so when it cannot write the pause file', async () => {
    agent = new Agent({
      config: { ...agentConfig(dir), pauseFile: join(dir, 'missing', 'paused') },
      relayer: idleRelayer,
      observe: () =>
        Promise.resolve({
          ...healthy(),
          stats: { ...healthyStats, relayer: OTHER, consecutiveFailures: 0 },
        }),
      alerts: new Alerts((alert) => alerts.push(alert)),
    });
    await agent.check();
    expect(alerts.map((a) => a.event)).toEqual(['config_mismatch', 'pause_failed']);
  });
});

describe('alertSink', () => {
  const alert: Alert = {
    level: 'warn',
    event: 'balance_low',
    detail: 'chain 1',
    at: '1970-01-01T00:00:00.000Z',
  };

  it('prints one JSON line and posts the alert to the webhook', async () => {
    const lines: string[] = [];
    const posts: { url: string; body: unknown }[] = [];
    const post: typeof fetch = (url, init) => {
      posts.push({ url: url as string, body: JSON.parse(init!.body as string) as unknown });
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    alertSink({
      webhook: 'https://hooks.example/secret-token',
      write: (l) => lines.push(l),
      post,
    })(alert);
    await new Promise((r) => setTimeout(r, 0));
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ source: 'agent', ...alert }]);
    expect(posts).toEqual([{ url: 'https://hooks.example/secret-token', body: alert }]);
  });

  it('reports a failing webhook without its URL', async () => {
    const lines: string[] = [];
    const post: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed for https://hooks.example/secret-token'));
    alertSink({
      webhook: 'https://hooks.example/secret-token',
      write: (l) => lines.push(l),
      post,
    })(alert);
    await new Promise((r) => setTimeout(r, 0));
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({
      event: 'alert_webhook_failed',
      detail: 'balance_low: TypeError',
    });
    expect(lines.join('\n')).not.toContain('secret-token');
  });
});

describe('loadAgentConfig', () => {
  const env = () => ({
    RELAYER_CHAINS: String(CHAIN_ID),
    RELAYER_31337_RPC_URL: 'http://127.0.0.1:8545',
    RELAYER_31337_POOLS: POOL,
    RELAYER_31337_FEE: FEE.toString(),
    RELAYER_31337_MAX_GAS_PRICE: '50000000000',
    RELAYER_PRIVATE_KEY_FILE: '/run/secrets/relayer-key',
    RELAYER_PAUSE_FILE: '/var/lib/moor-relayer/paused',
    RELAYER_STATS_PORT: '8081',
    AGENT_PUBLIC_URL: 'https://relay.example/',
    AGENT_RELAYER_ADDRESS: RELAYER.toLowerCase(),
  });

  it('reads the relayer settings it shares and its own', () => {
    const config = loadAgentConfig(env());
    expect(config).toMatchObject({
      publicUrl: 'https://relay.example',
      relayerAddress: RELAYER,
      alertWebhook: null,
      intervalMs: 60_000,
      maxFailedSubmissions: 3,
      allowUnstake: false,
      statsUrl: 'http://127.0.0.1:8081/stats',
      registry: null,
    });
    expect(config.chains.get(CHAIN_ID)?.fee).toBe(FEE);
  });

  it.each([
    [{ RELAYER_PRIVATE_KEY: `0x${'42'.repeat(32)}` }, /RELAYER_PRIVATE_KEY_FILE/],
    [{ AGENT_PUBLIC_URL: 'http://relay.example' }, /https/],
    [{ AGENT_ALERT_WEBHOOK: 'http://hooks.example' }, /https/],
    [{ AGENT_RELAYER_ADDRESS: '0x1234' }, /not an address/],
    [{ REGISTRY_RPC_URL: 'https://rpc.example' }, /both/],
    [{ AGENT_ALLOW_UNSTAKE: 'yes' }, /true or false/],
    [{ RELAYER_STATS_PORT: '' }, /RELAYER_STATS_PORT is required/],
  ])('refuses %o', (override, message) => {
    expect(() => loadAgentConfig({ ...env(), ...override })).toThrow(ConfigError);
    expect(() => loadAgentConfig({ ...env(), ...override })).toThrow(message);
  });
});

describe('asStats', () => {
  it('reads the stats document and treats anything else as unreachable', () => {
    const body = {
      relayer: RELAYER,
      fees: { [CHAIN_ID]: FEE.toString() },
      confirmed: 4,
      failed: 1,
      consecutiveFailures: 1,
      earned: '12',
      gasPaid: '5',
      stakedToday: '7',
      lastConfirmed: null,
    };
    expect(asStats(body)).toEqual({
      ...body,
      fees: { [CHAIN_ID]: FEE },
      earned: 12n,
      gasPaid: 5n,
      stakedToday: 7n,
    });
    expect(asStats(undefined)).toBe('unreachable');
    expect(asStats({ error: { code: 'not_found' } })).toBe('unreachable');
  });
});
