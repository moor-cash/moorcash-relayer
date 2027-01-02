import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RELAY_GAS } from '../src/fee';
import { createLogger } from '../src/log';
import { Relayer } from '../src/relayer';
import { SimulationError } from '../src/chain';
import { parseRelayRequest } from '../src/validate';
import { CHAIN_ID, FakeChain, chainConfig, relayBody } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setUp(chain: FakeChain) {
  const relayer = new Relayer({
    chains: new Map([[CHAIN_ID, { config: chainConfig, backend: chain }]]),
    ...{ minDeadlineSeconds: 60, confirmations: 1 },
    log: createLogger('error', () => undefined),
  });
  const ask = (n: number, canWait = true) =>
    relayer.relay(parseRelayRequest(relayBody({}, [`${n}1`, `${n}2`, `${n}3`])), 0, canWait);
  return { relayer, ask };
}

/** Fake time, in which everything that is due happens at once. */
function fastTime() {
  vi.useFakeTimers({ now: Date.now() });
  onTestFinished(() => void vi.useRealTimers());
}

/** A chain whose node takes `nodeMs` over every check and `mineMs` over every receipt. */
class SlowChain extends FakeChain {
  constructor(
    readonly nodeMs: number,
    readonly mineMs = 1_000,
  ) {
    super();
    this.wallet = 10n ** 21n;
  }
  override async simulate(...call: Parameters<FakeChain['simulate']>) {
    await sleep(this.nodeMs);
    return super.simulate(...call);
  }
  override async waitForReceipt() {
    await sleep(this.mineMs);
    return this.receipt as never;
  }
}

afterEach(() => vi.restoreAllMocks());

describe('a wallet that can wait', () => {
  it('has the hash at once when nobody is in front', async () => {
    const { ask } = setUp(new FakeChain());
    const { status, txHash } = await ask(1);
    expect(status).toBe('submitted');
    expect(txHash).toBeDefined();
  });

  it('is told after 3 s that it is in line, and is sent when its turn comes', async () => {
    fastTime();
    const { relayer, ask } = setUp(new SlowChain(10_000));
    const asked = ask(1);
    await vi.advanceTimersByTimeAsync(3_000);
    const ticket = await asked;
    expect(ticket).toMatchObject({ status: 'pending', queued: true });
    expect(ticket.txHash).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(relayer.job(ticket.id)).toMatchObject({ status: 'confirmed' });
  });

  it('is never turned away for the others in front of it', async () => {
    fastTime();
    const chain = new SlowChain(1_000);
    const { relayer, ask } = setUp(chain);
    const asked = Promise.all(Array.from({ length: 300 }, (_, i) => ask(i + 1)));
    await vi.advanceTimersByTimeAsync(3_000);
    const tickets = await asked;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tickets.map(({ id }) => relayer.job(id)?.status)).toEqual(Array(300).fill('confirmed'));
    expect(chain.sent).toHaveLength(300);
  });

  it('gets the same place in line when it asks again', async () => {
    fastTime();
    const chain = new SlowChain(10_000);
    const { ask } = setUp(chain);
    const asked = [ask(1), ask(1)];
    await vi.advanceTimersByTimeAsync(4_000);
    const [first, again] = await Promise.all(asked);
    expect(again!.id).toBe(first!.id);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(chain.sent).toHaveLength(1);
  });

  it('learns why it was not sent after all', async () => {
    fastTime();
    const chain = new SlowChain(10_000);
    const { relayer, ask } = setUp(chain);
    const asked = ask(1);
    await vi.advanceTimersByTimeAsync(3_000);
    const { id } = await asked;
    chain.revert = 'NullifierAlreadySpent';
    await vi.advanceTimersByTimeAsync(20_000);
    expect(relayer.job(id)).toMatchObject({ status: 'failed', code: 'dropped' });
    expect(relayer.job(id)?.refusal).toMatchObject({
      code: 'simulation_failed',
      details: { reason: 'NullifierAlreadySpent' },
    });
    expect(chain.sent).toHaveLength(0);
  });

  it('waits for the money that others tie up, where one that cannot wait is turned away', async () => {
    fastTime();
    const chain = new SlowChain(1, 2_000);
    const { relayer, ask } = setUp(chain);
    void ask(1);
    await vi.advanceTimersByTimeAsync(100);
    const { maxFeePerGas, gas } = chain.sent[0]!;
    await vi.advanceTimersByTimeAsync(5_000);
    // Enough for one and a half.
    const each = (gas > RELAY_GAS ? gas : RELAY_GAS) * maxFeePerGas;
    chain.wallet = chainConfig.minBalance + (each * 3n) / 2n;
    const jobs = Promise.all([ask(2), ask(3)]);
    await vi.advanceTimersByTimeAsync(100);
    await expect(ask(4, false)).rejects.toMatchObject({ code: 'insufficient_relayer_balance' });
    await vi.advanceTimersByTimeAsync(10_000);
    for (const { id } of await jobs) expect(relayer.job(id)?.status).toBe('confirmed');
  });

  it('outlasts a node that fails for a moment', async () => {
    fastTime();
    const chain = new SlowChain(1);
    const simulate = chain.simulate.bind(chain);
    let failures = 2;
    chain.simulate = (...call) =>
      failures-- > 0 ? Promise.reject(new Error('no endpoint to ask')) : simulate(...call);
    const { relayer, ask } = setUp(chain);
    const asked = ask(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(relayer.job((await asked).id)?.status).toBe('confirmed');
  });

  it('is turned away at once for what no waiting changes', async () => {
    const chain = new FakeChain();
    chain.simulate = () => Promise.reject(new SimulationError('InvalidProof'));
    await expect(setUp(chain).ask(1)).rejects.toThrow();
  });
});

describe('a crowd', () => {
  it('goes out side by side, while another use of the wallet has it to itself', async () => {
    fastTime();
    const chain = new SlowChain(1);
    const send = chain.send.bind(chain);
    let [now, most] = [0, 0];
    chain.send = async (...call) => {
      most = Math.max(most, ++now);
      await sleep(100);
      now--;
      return send(...call);
    };
    const { relayer, ask } = setUp(chain);
    const jobs = [1, 2, 3, 4, 5].map((n) => ask(n));
    await vi.advanceTimersByTimeAsync(20);
    expect(most).toBe(5);
    let alone: number | undefined;
    const staking = relayer.exclusive(CHAIN_ID, async () => {
      alone = now;
      await sleep(500);
      expect(now).toBe(0);
    });
    const late = ask(6);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([...jobs, staking, late]);
    expect(alone).toBe(0);
    expect(chain.sent).toHaveLength(6);
  });

  it('has no more on their way than a node keeps of one wallet', async () => {
    fastTime();
    const chain = new SlowChain(1, 30_000);
    const { ask } = setUp(chain);
    void Promise.all(Array.from({ length: 100 }, (_, i) => ask(i + 1)));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(chain.sent).toHaveLength(64);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(chain.sent).toHaveLength(100);
  });
});
