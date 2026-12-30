import {
  SYSTEM_PROGRAM,
  SolanaRpcError,
  TOKEN_2022_PROGRAM,
  decodePayload,
} from '@moor/shielded/solana';
import type { SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { zeroAddress } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import type { SolanaRelayerOptions } from '../src/solana/relayer';
import {
  FakeNode,
  NOW,
  USDC,
  another,
  changed,
  customError,
  isAdvance,
  isPayment,
  keyOf,
  longSwap,
  names,
  sample,
  samplePool,
} from './solana-node';

const MINUTE = 60_000;
const pool = samplePool();
let node: FakeNode;
let clock: number;
let proofHolds: boolean;
let relayer: SolanaRelayer;

const start = (options: Partial<SolanaRelayerOptions> = {}) =>
  new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool,
    secret: new Uint8Array(32).fill(9),
    price: () => Promise.resolve(undefined),
    checkProof: () => Promise.resolve(proofHolds),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 20_000_000n,
    log: createLogger('error', () => undefined),
    now: () => clock,
    retryMs: 1,
    ...options,
  });

beforeEach(() => {
  node = new FakeNode();
  clock = NOW;
  proofHolds = true;
  relayer = start();
});

/** Transactions about envelopes: written, or closed. */
const paidFor = () => node.sent.filter((t) => !isAdvance(t) && !isPayment(t));

describe('a deposit it is asked to write down', () => {
  it('is tried first, and costs nothing when the pool would refuse it', async () => {
    node.trial = () => customError(66);
    await expect(relayer.prepareDeposit(sample('deposit-sol'))).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: '66' },
    });
    expect(node.sent).toHaveLength(0);
  });

  it('is refused when it would be over before a wallet can sign it', async () => {
    const payload = changed('deposit-sol', { deadline: BigInt(NOW / 1000 + 10) });
    await expect(relayer.prepareDeposit(payload)).rejects.toMatchObject({
      code: 'deadline_too_soon',
    });
    expect(node.sent).toHaveLength(0);
  });

  it('is tried by the relayer itself when nobody says who pays, whose own money is no matter', async () => {
    node.trial = (t) => customError(1, names(t, USDC) ? 1 : 0);
    for (const payload of [another('deposit-sol'), another('deposit-sol', { mint: USDC })]) {
      await expect(relayer.prepareDeposit(payload)).resolves.toBeDefined();
    }
    // Making the token account fails before the pool has looked at anything.
    node.trial = () => customError(1, 0);
    await expect(
      relayer.prepareDeposit(another('deposit-sol', { mint: USDC })),
    ).rejects.toMatchObject({ code: 'simulation_failed' });
  });

  it('is refused when whoever pays has too little', async () => {
    const depositor = keyOf('depositor').address;
    const tried: Uint8Array[] = [];
    node.trial = (t) => {
      tried.push(t);
      return customError(1);
    };
    await expect(
      relayer.prepareDeposit(sample('deposit-sol'), { depositor }),
    ).rejects.toMatchObject({ code: 'simulation_failed', details: { reason: 'balance' } });
    expect(names(tried[0]!, depositor)).toBe(true);
    expect(node.sent).toHaveLength(0);
  });

  it('is tried with the token program it names', async () => {
    let seen = false;
    node.trial = (t) => ((seen = names(t, TOKEN_2022_PROGRAM)), null);
    await relayer.prepareDeposit(another('deposit-sol', { mint: USDC }), {
      depositor: keyOf('depositor').address,
      tokenProgram: TOKEN_2022_PROGRAM,
    });
    expect(seen).toBe(true);
  });

  it('is written down once, however often it is asked for', async () => {
    const asked = Array.from({ length: 3 }, () => relayer.prepareDeposit(sample('deposit-sol')));
    const [first, ...others] = await Promise.all(asked);
    others.push(await relayer.prepareDeposit(sample('deposit-sol')));
    expect(others.map((e) => e.address)).toEqual(Array(3).fill(first!.address));
    expect(paidFor()).toHaveLength(1);
  });

  it('asks the network as often as it has to, and in one go', async () => {
    await relayer.prepareDeposit(sample('deposit-sol'));
    node.calls.length = 0;
    let atOnce = 0;
    let most = 0;
    const slow =
      <A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        most = Math.max(most, ++atOnce);
        await new Promise((done) => setTimeout(done, 5));
        atOnce--;
        return ask(...args);
      };
    node.call = slow(node.call) as typeof node.call;
    node.balance = slow(node.balance);
    node.blockhash = slow(node.blockhash);
    await relayer.prepareDeposit(another('deposit-sol'));
    // The trial, the balance and the blockhash: nobody waits for one after the other.
    expect(most).toBe(3);
    expect(node.calls).toEqual(['simulateTransaction']);
  });
});

describe('the places for envelopes', () => {
  it('are not used up by one client', async () => {
    const answers = [];
    for (let i = 0; i < 50; i++) {
      answers.push(
        await relayer
          .prepareDeposit(another('deposit-sol'), {}, `2001:db8:1:2::${i + 1}`)
          .catch((error: { code: string }) => error.code),
      );
    }
    expect(answers.filter((answer) => answer !== 'unavailable')).toHaveLength(8);
    await expect(
      relayer.prepareDeposit(another('deposit-sol'), {}, '198.51.100.7'),
    ).resolves.toBeDefined();
  });

  it('leave room for swaps when deposits have taken all of theirs', async () => {
    node.roots.push(5n);
    for (let i = 0; i < 60; i++) {
      await relayer
        .prepareDeposit(another('deposit-sol'), {}, `client ${i}`)
        .catch(() => undefined);
    }
    expect(paidFor()).toHaveLength(40);
    await expect(relayer.relay(longSwap({ root: 5n }))).resolves.toBeDefined();
  });

  it('are given back as soon as a deposit went through', async () => {
    for (let i = 0; i < 60; i++) {
      // The program closed the last one while it ran: the node has no such account.
      await relayer.prepareDeposit(another('deposit-sol'));
      clock += 1_000;
    }
    expect(paidFor()).toHaveLength(60);
  });

  it('are given back although somebody sends SOL to where an envelope was', async () => {
    for (let i = 0; i < 20; i++) {
      const { address } = await relayer.prepareDeposit(another('deposit-sol'));
      node.hold(address, new Uint8Array(0), SYSTEM_PROGRAM);
      clock += 1_000;
    }
    clock += 6 * MINUTE;
    await relayer.closeOld();
    expect(paidFor()).toHaveLength(20);
  });
});

describe('the rent of an envelope nobody used', () => {
  const prepared = async (payload = another('deposit-sol'), of = relayer) => {
    const envelope = await of.prepareDeposit(payload);
    node.holdEnvelope(envelope.address, of.address, payload);
    return envelope;
  };
  const isClosed = (address: SolanaAddress) =>
    // Its last transaction is a second one: the first wrote it.
    paidFor().filter((t) => names(t, address)).length === 2;

  it('comes back after a node that did not answer once', async () => {
    const { address } = await prepared();
    clock += 6 * MINUTE;
    node.silent = true;
    await relayer.closeOld();
    expect(isClosed(address)).toBe(false);
    node.silent = false;
    await relayer.closeOld();
    expect(isClosed(address)).toBe(true);
  });

  it('comes back when the first attempt to close it failed', async () => {
    const { address } = await prepared();
    clock += 6 * MINUTE;
    node.trouble = new SolanaRpcError('node is behind', -32005);
    const closing = relayer.closeOld();
    await vi.waitFor(() => expect(node.calls).toContain('getMultipleAccounts'));
    node.trouble = new SolanaRpcError('refused', -32002, { err: customError(80) });
    await closing;
    expect(isClosed(address)).toBe(false);
    node.trouble = undefined;
    await relayer.closeOld();
    expect(isClosed(address)).toBe(true);
  });

  it('comes back after a restart, and the deposit can still be made until then', async () => {
    const payload = another('deposit-sol');
    const { address } = await prepared(payload);
    await prepared();
    const restarted = start();
    await restarted.closeOld();
    expect((await restarted.prepareDeposit(payload)).address).toBe(address);
    expect(paidFor()).toHaveLength(2);
    clock += 6 * MINUTE;
    await restarted.closeOld();
    // One transaction closes both.
    expect(paidFor()).toHaveLength(3);
    expect(isClosed(address)).toBe(true);
  });

  it('is not written over by one that comes right after a restart', async () => {
    const seen = new Set<string>();
    // Each begins at a random place, so thirty of them would hardly miss each other by luck.
    for (let i = 0; i < 30; i++) {
      const { address } = await start().prepareDeposit(another('deposit-sol'));
      node.holdEnvelope(address, relayer.address, another('deposit-sol'));
      seen.add(address);
    }
    expect(seen.size).toBe(30);
  });

  it('comes back for one that is there although the node said it could not be written', async () => {
    const payload = another('deposit-sol');
    let ring: readonly SolanaAddress[] = [];
    const { accounts, send } = node;
    node.accounts = (addresses) => ((ring = addresses), accounts(addresses));
    node.send = async (transaction) => {
      await send(transaction);
      throw new SolanaRpcError('Transaction simulation failed', -32002, { err: 'refused' });
    };
    await expect(relayer.prepareDeposit(payload)).rejects.toBeDefined();
    Object.assign(node, { accounts, send });
    const address = ring.find((a) => names(node.sent[0]!, a))!;
    node.holdEnvelope(address, relayer.address, payload);
    clock += 3_000;
    await relayer.closeOld();
    expect(isClosed(address)).toBe(true);
  });
});

describe('what it keeps of its SOL', () => {
  it('is at least four fifths while deposits are open', async () => {
    node.emptyRent = 329_600n;
    node.byteRent = 2_575n;
    const each = await node.rent(76 + 2_365);
    node.funds = 200_000_000n;
    for (let i = 0; i < 40; i++) {
      const before = paidFor().length;
      await relayer
        .prepareDeposit(another('deposit-sol'), {}, `client ${i}`)
        .catch(() => undefined);
      if (paidFor().length > before) node.funds -= each + 5_000n;
    }
    expect(paidFor().length).toBeGreaterThan(2);
    expect(200_000_000n - node.funds).toBeLessThan(40_000_000n);
  });

  it('covers the tree’s work: with less it takes nothing on', async () => {
    node.funds = 20_000_000n;
    const refused = { code: 'insufficient_relayer_balance' };
    await expect(relayer.prepareDeposit(another('deposit-sol'))).rejects.toMatchObject(refused);
    const payload = sample('withdraw-sol-fee-lane');
    await expect(relayer.relay({ payload, accounts: [] })).rejects.toMatchObject(refused);
    node.roots.push(5n);
    await expect(relayer.relay(longSwap({ root: 5n }))).rejects.toMatchObject(refused);
    expect(node.sent).toHaveLength(0);
    node.queued = 5n;
    await relayer.finish();
    expect(node.hashed).toBe(5n);
  });
});

describe('a swap too long for one transaction', () => {
  const root = 5n;
  beforeEach(() => {
    node.roots.push(1n, root);
  });

  it('is written down and sent when everything about it is right', async () => {
    const { id } = await relayer.relay(longSwap({ root }));
    await vi.waitFor(() => expect(relayer.job(id)?.status).toBe('landed'));
    expect(node.own).toHaveLength(2);
  });

  it('costs nothing when its root, a note or its proof is wrong', async () => {
    const refusal = (reason: string) => ({ code: 'simulation_failed', details: { reason } });
    await expect(relayer.relay(longSwap({ root: 7n }))).rejects.toMatchObject(refusal('55'));

    proofHolds = false;
    await expect(relayer.relay(longSwap({ root }))).rejects.toMatchObject(refusal('66'));
    proofHolds = true;

    const spent = longSwap({ root });
    const read = decodePayload(spent.payload);
    node.hasLanded(spent.payload, 'other', 9, { ...read, commitments: [1n, 2n, 3n, 4n, 5n] });
    await expect(relayer.relay(spent)).rejects.toMatchObject(refusal('67'));
    expect(node.sent).toHaveLength(0);
  });

  it('is not taken for spent because somebody sent SOL to where its record will be', async () => {
    const swap = longSwap({ root });
    const [first] = decodePayload(swap.payload).nullifiers;
    node.hold(pool.spent(first!), new Uint8Array(0), SYSTEM_PROGRAM);
    await expect(relayer.relay(swap)).resolves.toBeDefined();
  });

  it('has its envelope closed at once when the pool refuses it after all', async () => {
    node.trial = () => customError(98);
    node.send = ((send) => (t: Uint8Array) => {
      // The one that would run the swap; the others write and close.
      if (t.length < 4_000 && isPayment(t)) {
        return Promise.reject(new SolanaRpcError('failed', -32002, { err: customError(98) }));
      }
      return send(t);
    })(node.send);
    const open = relayer.relay(longSwap({ root })).catch(() => undefined);
    await vi.waitFor(() => expect(paidFor()).toHaveLength(2), { timeout: 4_000 });
    await open;
  });

  it('gives its place back when it is through', async () => {
    for (let i = 0; i < 30; i++) {
      const { id } = await relayer.relay(longSwap({ root }));
      await vi.waitFor(() => expect(relayer.job(id)?.status).toBe('landed'));
    }
    expect(node.payments).toHaveLength(30);
  }, 30_000);
});

it('a deposit in SOL names no mint', () => {
  expect(decodePayload(sample('deposit-sol')).mint).toBe(zeroAddress);
});
