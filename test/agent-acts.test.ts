/** What the agent does on its own: the fee, the RPC order, the stake, trying again after a pause, and its reports. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseEther } from 'viem';
import type { Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Agent } from '../src/agent/agent';
import { Alerts } from '../src/agent/alerts';
import type { Alert } from '../src/agent/alerts';
import type { AgentConfig } from '../src/agent/config';
import type { Observation, StatsReading } from '../src/agent/decide';
import { FIRST_WAIT_MS, planFees, planRpc, planStake } from '../src/agent/plan';
import { rpcStates } from '../src/agent/observe';
import { Telegram, ownerOf } from '../src/agent/telegram';
import { RELAY_GAS, neededFee, nextFee } from '../src/fee';
import { NATIVE_FEE_KEY } from '../src/relayer';
import { CHAIN_ID, GWEI, RELAYER, chainConfig } from './helpers';

const MIN = parseEther('0.00001');
const MAX = parseEther('0.001');
const START = Date.UTC(2026, 11, 23, 7, 30);
const MOOR = 10n ** 18n;
const MIN_STAKE = 1_000n * MOOR;
const TX: Hex = `0x${'ab'.repeat(32)}`;

const stats: StatsReading = {
  relayer: RELAYER,
  fees: { [CHAIN_ID]: MIN },
  confirmed: 0,
  failed: 0,
  consecutiveFailures: 0,
  earned: 0n,
  gasPaid: 0n,
  stakedToday: 0n,
  lastConfirmed: null,
};
const registry = {
  registered: true,
  url: 'https://relay.example',
  staked: 2n * MIN_STAKE,
  pending: 0n,
  unlockAt: 0n,
  active: true,
  minStake: MIN_STAKE,
  keepStake: (MIN_STAKE * 9n) / 10n,
  held: 0n,
};

function quiet(changes: { stats?: Partial<StatsReading>; registry?: Partial<typeof registry> }) {
  const observation: Observation = {
    publicFees: { fees: { [String(CHAIN_ID)]: { [NATIVE_FEE_KEY]: MIN.toString() } } },
    stats: { ...stats, ...changes.stats },
    lastConfirmed: null,
    chains: [
      {
        chainId: CHAIN_ID,
        balance: parseEther('1'),
        gasPrice: GWEI / 50n,
        burnBps: 0,
        rpc: ['ok', 'ok'],
      },
    ],
    registry: { ...registry, ...changes.registry },
  };
  return observation;
}

const config = (dir: string): AgentConfig => ({
  publicUrl: 'https://relay.example',
  relayerAddress: RELAYER,
  maxFailedSubmissions: 3,
  allowUnstake: false,
  stakeDailyLimit: 600n * MOOR,
  chains: new Map([[CHAIN_ID, { ...chainConfig, fee: MIN, minFee: MIN, maxFee: MAX }]]),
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

describe('the fee', () => {
  const inputs = { gasPrice: GWEI / 50n, gasPerRelay: 1_030_000n, marginPercent: 10n, burnBps: 0 };

  it('covers the gas limit at the current price', () => {
    // 1.03M gas at 0.02 gwei, with 20% headroom on the gas.
    expect(neededFee(inputs)).toBe(25_000_000_000_000n);
  });

  it('carries the margin once that is the larger, and the stake burn on top', () => {
    expect(neededFee({ ...inputs, marginPercent: 100n })).toBe(42_000_000_000_000n);
    expect(neededFee({ ...inputs, burnBps: 5_000 })).toBe(50_000_000_000_000n);
  });

  it('stays under the price wallets pay while its node reads gas up to a tenth higher than theirs', () => {
    // What a wallet pays at 0.02 gwei: 2,000,000 gas with a fifth of headroom on the gas and a fifth on its price.
    const walletPays = 58_000_000_000_000n;
    const asked = (gasPrice: bigint) =>
      neededFee({ gasPrice, gasPerRelay: RELAY_GAS, marginPercent: 10n, burnBps: 0 });
    expect(asked(GWEI / 50n)).toBe(48_000_000_000_000n);
    expect(asked((GWEI / 50n) * 11n) / 10n).toBeLessThanOrEqual(walletPays);
    // The fee comes down only when it is a tenth too high, and that is still under what wallets pay.
    expect((asked(GWEI / 50n) * 11n) / 10n).toBeLessThanOrEqual(walletPays);
  });

  it('rises at once, falls only when clearly too high, and stays within the range', () => {
    expect(nextFee(100n, 101n, 1n, 1_000n)).toBe(101n);
    expect(nextFee(100n, 95n, 1n, 1_000n)).toBe(100n);
    expect(nextFee(100n, 90n, 1n, 1_000n)).toBe(90n);
    expect(nextFee(100n, 5_000n, 1n, 1_000n)).toBe(1_000n);
    expect(nextFee(100n, 1n, 50n, 1_000n)).toBe(50n);
  });

  it('says so when gas asks for more than the ceiling, and leaves a fixed fee alone', () => {
    const dear = quiet({});
    dear.chains[0]!.gasPrice = 5n * GWEI;
    const plan = planFees(dear, config('.'));
    expect(plan.fees.get(CHAIN_ID)).toBe(MAX);
    expect(plan.findings.map((f) => f.event)).toEqual(['fee_at_ceiling']);
    const fixed = { ...config('.'), chains: new Map([[CHAIN_ID, chainConfig]]) };
    expect(planFees(dear, fixed)).toEqual({ fees: new Map(), findings: [] });
  });

  it('keeps the last fee while the gas price is unknown', () => {
    const blind = quiet({ stats: { fees: { [CHAIN_ID]: 3n * MIN } } });
    blind.chains[0]!.gasPrice = null;
    expect(planFees(blind, config('.')).fees.get(CHAIN_ID)).toBe(3n * MIN);
  });
});

describe('the RPC order', () => {
  it('moves endpoints that are down, stuck or on another chain behind the rest', () => {
    const states = rpcStates([
      null,
      { timestamp: 1_000n },
      { timestamp: 1_050n },
      { timestamp: 900n },
      { timestamp: 0n },
    ]);
    expect(states).toEqual(['down', 'ok', 'ok', 'behind', 'behind']);
    const [reading] = quiet({}).chains;
    expect(planRpc([{ ...reading!, rpc: states }]).get(CHAIN_ID)).toEqual([1, 2, 0, 3, 4]);
  });
});

describe('the stake', () => {
  const plan = (r: Partial<typeof registry>, s: Partial<StatsReading> = {}, over = {}) =>
    planStake(quiet({ registry: r, stats: s }), { ...config('.'), ...over });

  it('is left alone while it covers the minimum', () => {
    expect(plan({ staked: 1_000n * MOOR, held: 900n * MOOR })).toBeNull();
  });

  it('is brought back to the target from what the wallet holds', () => {
    expect(plan({ staked: 950n * MOOR, held: 900n * MOOR })).toEqual({
      action: 'add',
      amount: 150n * MOOR,
    });
    expect(plan({ staked: 950n * MOOR, held: 20n * MOOR })).toMatchObject({ amount: 20n * MOOR });
  });

  it('stops at the daily limit and asks the owner', () => {
    const low = { staked: 950n * MOOR, held: 900n * MOOR };
    expect(plan(low, { stakedToday: 500n * MOOR })).toMatchObject({ amount: 100n * MOOR });
    expect(plan(low, { stakedToday: 600n * MOOR })).toMatchObject({
      finding: { level: 'error', event: 'stake_wanted' },
    });
    expect(plan({ ...low, held: 0n })).toMatchObject({ finding: { level: 'error' } });
  });

  it('registers once the wallet holds the minimum, and asks for the stake until then', () => {
    const absent = { registered: false, staked: 0n };
    expect(plan({ ...absent, held: 0n })).toMatchObject({
      finding: { level: 'warn', event: 'stake_wanted' },
    });
    expect(plan({ ...absent, held: 5_000n * MOOR })).toEqual({
      action: 'join',
      amount: 1_100n * MOOR,
    });
  });

  it('is never touched without a limit, during an unstake, or while the owner is leaving', () => {
    const low = { staked: 950n * MOOR, held: 900n * MOOR };
    expect(plan(low, {}, { stakeDailyLimit: 0n })).toBeNull();
    expect(plan(low, {}, { allowUnstake: true })).toBeNull();
    expect(plan({ ...low, pending: 1n })).toBeNull();
  });
});

describe('Agent', () => {
  let dir: string;
  let clock: number;
  let alerts: Alert[];
  let calls: unknown[];
  let reports: string[];
  let observation: Observation;
  let stake: () => Promise<Hex>;

  const start = () =>
    new Agent({
      config: config(dir),
      observe: () => Promise.resolve(observation),
      alerts: new Alerts(
        (alert) => alerts.push(alert),
        () => new Date(clock),
      ),
      relayer: {
        settings: (fees, rpc) => calls.push(['settings', [...fees], [...rpc]]),
        stake: (action, amount) => {
          calls.push(['stake', action, amount]);
          return stake();
        },
        restart: () => calls.push(['restart']),
      },
      report: (text) => reports.push(text),
      now: () => new Date(clock),
    });
  const told = () => alerts.filter((a) => a.level !== 'debug').map((a) => a.event);
  const paused = () => existsSync(join(dir, 'paused'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relayer-agent-acts-'));
    clock = START;
    alerts = [];
    calls = [];
    reports = [];
    observation = quiet({});
    stake = () => Promise.resolve(TX);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sends the fee and the RPC order every round, and logs a changed fee without an alert', async () => {
    observation = {
      ...observation,
      chains: [{ ...observation.chains[0]!, rpc: ['ok', 'ok', 'ok'] }],
    };
    await start().check();
    expect(calls).toEqual([
      ['settings', [[CHAIN_ID, 25_000_000_000_000n]], [[CHAIN_ID, [0, 1, 2]]]],
    ]);
    expect(told()).toEqual([]);
    expect(alerts.map((a) => a.event)).toEqual(['fee_changed']);
  });

  it('adds stake and says where, or says why it could not', async () => {
    observation = quiet({ registry: { staked: 950n * MOOR, held: 900n * MOOR } });
    const agent = start();
    await agent.check();
    expect(calls).toContainEqual(['stake', 'add', 150n * MOOR]);
    expect(alerts.find((a) => a.event === 'stake_added')?.detail).toBe(`150 MOOR staked in ${TX}`);

    stake = () => Promise.reject(new Error('over the daily limit'));
    await agent.check();
    expect(alerts.at(-1)).toMatchObject({ level: 'error', event: 'stake_failed' });
  });

  it('adds no stake while paused', async () => {
    observation = quiet({
      registry: { staked: 950n * MOOR, held: 900n * MOOR },
      stats: { relayer: '0x00000000000000000000000000000000000000dd' },
    });
    await start().check();
    expect(paused()).toBe(true);
    expect(calls.some((c) => (c as unknown[])[0] === 'stake')).toBe(false);
  });

  it('restarts a relayer that stops answering, after three rounds', async () => {
    observation.stats = 'unreachable';
    const agent = start();
    await agent.check();
    await agent.check();
    expect(calls).not.toContainEqual(['restart']);
    await agent.check();
    expect(calls).toContainEqual(['restart']);
  });

  it('tries again after failures, waits twice as long each time, and gives up after five', async () => {
    const agent = start();
    observation = quiet({ stats: { consecutiveFailures: 3 } });
    await agent.check();
    expect(paused()).toBe(true);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const from = clock;
      while (paused()) {
        clock += 60_000;
        await agent.check();
      }
      waits.push(Math.round((clock - from) / FIRST_WAIT_MS));
      // One more failure is enough to stop again.
      observation = quiet({ stats: { consecutiveFailures: 4 + attempt } });
      await agent.check();
      expect(paused()).toBe(true);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16]);
    clock += 100 * FIRST_WAIT_MS;
    await agent.check();
    expect(paused()).toBe(true);
    expect(agent.answer('/resume')).toBe('Taking transactions again.');
    await agent.check();
    expect(paused()).toBe(false);
  });

  it('does not pause again for the old failures, and forgets them once a transaction confirms', async () => {
    let agent = start();
    observation = quiet({ stats: { consecutiveFailures: 3 } });
    await agent.check();
    clock += FIRST_WAIT_MS;
    await agent.check();
    expect(paused()).toBe(false);
    // The trial outlives a restart of the agent.
    agent = start();
    await agent.check();
    expect(paused()).toBe(false);

    observation = quiet({
      stats: {
        confirmed: 1,
        consecutiveFailures: 0,
        lastConfirmed: { chainId: CHAIN_ID, txHash: TX },
      },
    });
    await agent.check();
    observation = quiet({ stats: { consecutiveFailures: 2 } });
    await agent.check();
    expect(paused()).toBe(false);
    observation = quiet({ stats: { consecutiveFailures: 3 } });
    await agent.check();
    expect(JSON.parse(readFileSync(join(dir, 'paused'), 'utf8'))).toMatchObject({ attempt: 0 });
  });

  it('waits longer while anything else is wrong', async () => {
    const agent = start();
    observation = quiet({ stats: { consecutiveFailures: 3 } });
    observation.publicFees = 'unreachable';
    await agent.check();
    clock += 2 * FIRST_WAIT_MS;
    await agent.check();
    expect(paused()).toBe(true);
  });

  it('never lifts a pause for a key that may be exposed, whoever asks', async () => {
    const agent = start();
    expect(agent.answer('/pause')).toMatch(/^Paused/);
    observation = quiet({ registry: { pending: 5n * MOOR, unlockAt: 2_000_000_000n } });
    await agent.check();
    clock += 1_000 * FIRST_WAIT_MS;
    await agent.check();
    expect(agent.answer('/resume')).toContain('only be lifted on the server');
    expect(paused()).toBe(true);
    expect(told()).toEqual(['unstake_started', 'paused']);
  });

  it('lets the owner pause and resume, and stays paused in between', async () => {
    const agent = start();
    agent.answer('/pause');
    clock += 1_000 * FIRST_WAIT_MS;
    await agent.check();
    expect(paused()).toBe(true);
    expect(agent.answer('/status')).toMatch(/^Paused: paused by the owner/);
    agent.answer('/resume');
    expect(paused()).toBe(false);
  });

  it('keeps the pause when the owner asks for one during its own', async () => {
    const agent = start();
    observation = quiet({ stats: { consecutiveFailures: 3 } });
    await agent.check();
    expect(agent.answer('/pause')).toMatch(/^Paused/);
    clock += 100 * FIRST_WAIT_MS;
    await agent.check();
    expect(paused()).toBe(true);
    agent.answer('/resume');
    await agent.check();
    expect(paused()).toBe(false);
  });

  it('pauses when the relayer names something that is not an address', async () => {
    observation = quiet({ stats: { relayer: 'nonsense' } });
    await start().check();
    expect(paused()).toBe(true);
  });

  it('reports the day at the hour asked for, across a restart of the relayer and of the agent', async () => {
    let agent = start();
    await agent.check();
    const relayed = (confirmed: number, staked: bigint) =>
      quiet({
        stats: {
          confirmed,
          earned: BigInt(confirmed) * parseEther('0.00003'),
          gasPaid: BigInt(confirmed) * parseEther('0.00002'),
        },
        registry: { staked },
      });
    observation = relayed(2, 1_998n * MOOR);
    await agent.check();
    observation = relayed(1, 1_997n * MOOR);
    await agent.check();
    agent = start();
    await agent.check();
    expect(reports).toEqual([]);
    clock = Date.UTC(2026, 11, 23, 8, 0);
    await agent.check();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('Sent: 3 confirmed, 0 failed');
    expect(reports[0]).toContain('Left after gas: 0.00003 ETH');
    expect(reports[0]).toContain('Stake burned: 3 MOOR');
    await agent.check();
    expect(reports).toHaveLength(1);
    expect(agent.answer('/report')).toContain('Sent: 0 confirmed');
  });
});

describe('Telegram', () => {
  const OWNER = 42;
  const message = (over: Record<string, unknown> = {}) => ({
    date: START / 1_000,
    text: '/status now',
    from: { id: OWNER },
    chat: { id: OWNER, type: 'private' },
    ...over,
  });

  function bot(updates: unknown[]) {
    const sent: unknown[] = [];
    const asked: unknown[] = [];
    const telegram = new Telegram({
      token: 'secret-token',
      owner: OWNER,
      answer: (command) => `answer to ${command}`,
      now: () => START,
      fetch: (url, init) => {
        const body = JSON.parse(init!.body as string) as unknown;
        const isPoll = (url as string).endsWith('/getUpdates');
        (isPoll ? asked : sent).push(body);
        const result = isPoll ? updates.map((m, i) => ({ update_id: 7 + i, message: m })) : {};
        return Promise.resolve(Response.json({ ok: true, result }));
      },
    });
    return { telegram, sent, asked };
  }

  it('answers the owner in their private chat, and asks for later messages next', async () => {
    const { telegram, sent, asked } = bot([message()]);
    await telegram.poll();
    await telegram.poll();
    expect(sent[0]).toEqual({ chat_id: OWNER, text: 'answer to /status' });
    expect(asked[1]).toMatchObject({ offset: 8 });
  });

  it('ignores strangers, groups and commands left over from long ago', async () => {
    const { telegram, sent } = bot([
      message({ from: { id: 43 }, chat: { id: 43, type: 'private' } }),
      message({ chat: { id: -5, type: 'group' } }),
      message({ date: START / 1_000 - 3_600 }),
      message({ text: undefined }),
    ]);
    await telegram.poll();
    expect(sent).toEqual([]);
  });

  it('finds the owner by the code the installer shows, in a private chat only', async () => {
    const messages = [
      message({ text: '/start 1234', chat: { id: -5, type: 'group' } }),
      message({ text: '/start 0000', from: { id: 43 } }),
      message({ text: '/start 1234' }),
    ];
    const post: typeof fetch = () =>
      Promise.resolve(
        Response.json({ ok: true, result: messages.map((m, i) => ({ update_id: i, message: m })) }),
      );
    expect(await ownerOf('secret-token', '1234', 1_000, post)).toBe(OWNER);
    expect(await ownerOf('secret-token', '1234', 0, post)).toBeNull();
  });

  it('never puts the token in an error', async () => {
    const telegram = new Telegram({
      token: 'secret-token',
      owner: OWNER,
      answer: () => '',
      fetch: (url) => Promise.reject(new TypeError(`fetch failed for ${url as string}`)),
    });
    await expect(telegram.send('hello')).rejects.toThrow(/^telegram sendMessage failed$/);
  });
});
