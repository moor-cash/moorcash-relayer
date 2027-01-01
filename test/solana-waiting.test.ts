import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BRIDGE_SOURCES } from '@moor/shielded/bridges';
import {
  TOKEN_PROGRAM,
  advanceNonce,
  messageOf,
  readMessage,
  sponsoredTransaction,
  tokenAccountOf,
  transferSol,
} from '@moor/shielded/solana';
import type { Instruction, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { RelayError } from '../src/relayer';
import { SolanaRelayer } from '../src/solana/relayer';
import type { SolanaRelayerOptions } from '../src/solana/relayer';
import { MAX_NONCES } from '../src/solana/waiting';
import { NOW, NonceNode, USDC, littleU64, samplePool } from './solana-node';

const SECRET = new Uint8Array(32).fill(7);
const KEY = bytesToHex(ed25519.getPublicKey(SECRET));
const AT = tokenAccountOf(KEY, USDC, TOKEN_PROGRAM);
const DEPARTED = 'ab'.repeat(16);
/** What two signatures cost, which is all these transactions do. */
const PRICE = 10_000n;

let node: NonceNode;
let clock: number;
beforeEach(() => {
  [node, clock] = [new NonceNode(), NOW];
  node.concerns = () => true;
});
const open = (options: Partial<SolanaRelayerOptions> = {}) =>
  new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    price: () => Promise.resolve(undefined),
    ...{ marginBps: 0n, priorityFee: 0n, minBalance: 0n, retryMs: 5 },
    checkProof: () => Promise.resolve(true),
    departed: (from, job) => Promise.resolve(from === 8453 && job === DEPARTED),
    log: createLogger('error', () => undefined),
    now: () => clock,
    ...options,
  });
type Lent = Awaited<ReturnType<SolanaRelayer['waiting']['lend']>>;
const lend = (relayer: SolanaRelayer, job = DEPARTED) => relayer.waiting.lend({ from: 8453, job });

const signed = (
  relayer: SolanaRelayer,
  { nonce, value }: Lent,
  fee = PRICE,
  before: Instruction[] = [advanceNonce(nonce, relayer.address)],
  secret = SECRET,
) =>
  sponsoredTransaction({
    ...{ secret, payer: relayer.address, blockhash: value, limits: { units: 9_000 } },
    instructions: [
      ...before,
      transferSol(bytesToHex(ed25519.getPublicKey(secret)), relayer.address, fee),
    ],
  });
const keep = (relayer: SolanaRelayer, lent: Lent, fee = PRICE, amount = 50n) =>
  relayer.waiting.add({
    ...{ nonce: lent.nonce, transaction: signed(relayer, lent, fee) },
    waitsFor: { account: AT, amount },
  });
const arrive = (amount: number) => {
  const data = new Uint8Array(165);
  data.set(littleU64(amount), 64);
  node.hold(AT, data);
};
/** Those of the key, without the ones that make a nonce. */
const sent = () => node.sent.filter((t) => readMessage(messageOf(t)).signers.length === 2);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const look = async (relayer: SolanaRelayer, later = 2_000) => {
  clock += later;
  await relayer.waiting.look();
  await settle();
};
const reasonOf = (work: Promise<unknown>) =>
  work.then(
    () => 'taken',
    (e: unknown) => (e instanceof RelayError ? (e.details.reason ?? e.code) : String(e)),
  );

describe('a signed deposit whose money is still on its way to Solana', () => {
  it('goes out by itself once the money is there, long after its blocks', async () => {
    const relayer = open();
    const lent = await lend(relayer);
    const { id } = keep(relayer, lent);
    expect(relayer.job(id)).toMatchObject({ id, status: 'waiting' });
    await look(relayer);
    arrive(49);
    await look(relayer);
    expect(sent()).toEqual([]);
    arrive(50);
    node.height = 10_000n;
    await look(relayer, 3_600_000);
    expect(sent()).toHaveLength(1);
    expect(relayer.job(id)).toMatchObject({ id, status: 'landed' });
    await look(relayer);
    expect(sent()).toHaveLength(1);
  });

  it('goes at the lowest of its fees that pays for it', async () => {
    const relayer = open();
    const lent = await lend(relayer);
    const low = keep(relayer, lent, PRICE - 1n);
    const high = keep(relayer, lent, PRICE + 7n);
    keep(relayer, lent, PRICE + 9n);
    arrive(50);
    await look(relayer);
    expect(sent().map(messageOf)).toEqual([messageOf(signed(relayer, lent, PRICE + 7n))]);
    expect(relayer.job(high.id)).toMatchObject({ status: 'landed' });
    await look(relayer);
    expect(relayer.job(low.id)).toBeUndefined();
  });

  it('goes for the most that is there at the lowest fee, in whatever order they came', async () => {
    const relayer = open();
    const lent = await lend(relayer);
    const dear = keep(relayer, lent, PRICE + 9n, 50n);
    const most = keep(relayer, lent, PRICE + 1n, 90n);
    const least = keep(relayer, lent, PRICE + 2n, 50n);
    const fits = keep(relayer, lent, PRICE + 3n, 60n);
    arrive(70);
    await look(relayer);
    const states = [dear, most, least, fits].map(({ id }) => relayer.job(id)?.status);
    expect(states).toEqual([undefined, undefined, 'landed', undefined]);
  });

  it('waits for one account with each nonce', async () => {
    const relayer = open();
    const lent = await lend(relayer);
    keep(relayer, lent);
    const waitsFor = { account: KEY, amount: 50n };
    const transaction = signed(relayer, lent, PRICE + 1n);
    const ask = () => relayer.waiting.add({ nonce: lent.nonce, transaction, waitsFor });
    expect(ask).toThrow('one account');
  });

  it('gets a nonce only for a swap that left through this operator', async () => {
    const relayer = open();
    expect(await reasonOf(lend(relayer, 'cd'.repeat(16)))).toBe('no_departure');
    expect(await reasonOf(relayer.waiting.lend({ job: DEPARTED }))).toBe('no_departure');
    const order = { program: BRIDGE_SOURCES[2]!, accounts: [], data: new Uint8Array(1) };
    const { id } = await relayer.sponsor(
      signed(relayer, { nonce: KEY, value: new Uint8Array(32).fill(3) }, PRICE, [order]),
    );
    await relayer.waiting.lend({ job: id });
    await relayer.waiting.lend({ job: id });
    expect(await reasonOf(relayer.waiting.lend({ job: id }))).toBe('too_many');
    const mute = open({ departed: () => Promise.reject(new Error('no answer')) });
    expect(await reasonOf(lend(mute))).toBe('unavailable');
  });

  it('is taken only for the nonce it was lent, and by no other way', async () => {
    const relayer = open();
    const [mine, other] = [await lend(relayer), await lend(relayer)];
    expect(mine.nonce).not.toBe(other.nonce);
    const waitsFor = { account: AT, amount: 50n };
    const ask = (nonce: SolanaAddress, transaction: Uint8Array) =>
      reasonOf(Promise.resolve().then(() => relayer.waiting.add({ nonce, transaction, waitsFor })));
    expect(await ask(other.nonce, signed(relayer, mine))).toBe('bad_request');
    const [first, another] = [mine, other].map((n) => advanceNonce(n.nonce, relayer.address));
    const late = [transferSol(KEY, relayer.address, 1n), first!];
    expect(await ask(mine.nonce, signed(relayer, mine, PRICE, late))).toBe('bad_request');
    expect(await ask(mine.nonce, signed(relayer, mine, PRICE, [first!, another!]))).toBe(
      'touches_relayer',
    );
    expect(await ask(mine.nonce, signed(relayer, mine, PRICE, []))).toBe('bad_request');
    expect(await ask(KEY, signed(relayer, mine))).toBe('no_nonce');
    // Sent as an ordinary one it could be held back and sent whenever it suits somebody.
    expect(await reasonOf(relayer.sponsor(signed(relayer, mine)))).toBe('touches_relayer');
  });

  it('lends the same nonce again once the transaction is through or nobody used it', async () => {
    const relayer = open();
    const first = await lend(relayer);
    keep(relayer, first);
    arrive(50);
    await look(relayer);
    await look(relayer);
    const again = await lend(relayer);
    expect(again.nonce).toBe(first.nonce);
    expect(again.value).not.toEqual(first.value);
    await look(relayer, 4 * 60_000);
    const third = await lend(relayer);
    expect(third).toEqual(again);
    // One made the account there is, and one was the deposit.
    expect(node.sent).toHaveLength(2);
  });

  it('is given up when it failed on chain, since its nonce has moved on', async () => {
    const relayer = open();
    const { id } = keep(relayer, await lend(relayer));
    arrive(50);
    node.fails = true;
    await look(relayer);
    await look(relayer, 60_000);
    await look(relayer, 600_000);
    expect(sent()).toHaveLength(1);
    expect(relayer.job(id)).toMatchObject({ status: 'failed' });
  });

  it('outlives a restart of the relayer', async () => {
    const waitingFile = join(mkdtempSync(join(tmpdir(), 'moor-')), 'solana-waiting.json');
    const before = open({ waitingFile });
    const lent = await lend(before);
    const { id } = keep(before, lent);
    const after = open({ waitingFile });
    expect(after.job(id)).toMatchObject({ status: 'waiting' });
    expect((await lend(after)).nonce).not.toBe(lent.nonce);
    arrive(50);
    await look(after);
    expect(sent()).toHaveLength(1);
    expect(after.job(id)).toMatchObject({ status: 'landed' });
  });

  it('goes again when the network lost it, for it is as good as before', async () => {
    const relayer = open();
    const { id } = keep(relayer, await lend(relayer));
    arrive(50);
    [node.loses, node.height] = [true, 10_000n];
    await look(relayer);
    expect(relayer.job(id)).toMatchObject({ status: 'failed', error: { code: 'unavailable' } });
    node.loses = false;
    await look(relayer);
    expect(relayer.job(id)).toMatchObject({ status: 'landed' });
    expect(sent()).toHaveLength(2);
  });

  it('is known to be through after a restart in the middle of sending it', async () => {
    const waitingFile = join(mkdtempSync(join(tmpdir(), 'moor-')), 'solana-waiting.json');
    const before = open({ waitingFile });
    const { id } = keep(before, await lend(before));
    arrive(50);
    let kept = '';
    const { statuses } = node;
    node.statuses = (signatures) => {
      kept ||= readFileSync(waitingFile, 'utf8');
      return statuses(signatures);
    };
    await look(before);
    // What the file said while the transaction was on its way, which is all the next process has.
    writeFileSync(waitingFile, kept);
    const after = open({ waitingFile });
    arrive(0);
    await look(after);
    expect(sent()).toHaveLength(1);
    expect((await lend(after)).nonce).toBeDefined();
    expect(after.job(id)?.status).not.toBe('waiting');
  });

  it('is asked about with no more accounts at once than a node takes', async () => {
    const relayer = open({ departed: () => Promise.resolve(true) });
    for (let i = 0; i < 70; i++) {
      const lent = await lend(relayer, `swap ${i}`);
      keep(relayer, lent, PRICE, BigInt(50 + i));
    }
    const asked = vi.spyOn(node, 'accounts');
    await look(relayer);
    const sizes = asked.mock.calls.map(([addresses]) => addresses.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(sizes.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(140);
  });

  it('does not hold up the others while one is being sent', async () => {
    const relayer = open({ departed: () => Promise.resolve(true) });
    const slow = keep(relayer, await lend(relayer, 'one'));
    const secret = new Uint8Array(32).fill(8);
    const lent = await lend(relayer, 'two');
    const quick = relayer.waiting.add({
      ...{ nonce: lent.nonce, transaction: signed(relayer, lent, PRICE, undefined, secret) },
      waitsFor: { account: AT, amount: 51n },
    });
    expect([slow.id, quick.id].map((id) => relayer.job(id)?.status)).toEqual([
      'waiting',
      'waiting',
    ]);
    let go!: () => void;
    const send = node.send.bind(node);
    vi.spyOn(node, 'send').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (go = resolve));
      return send(...args);
    });
    arrive(50);
    const first = relayer.waiting.look();
    await vi.waitFor(() => expect(go).toBeDefined());
    clock += 2_000;
    arrive(51);
    await relayer.waiting.look();
    expect(relayer.job(quick.id)?.status).not.toBe('waiting');
    go();
    await first;
  });

  it('gives way to a newer swap only when all are in use and it waited long', async () => {
    const relayer = open({ departed: () => Promise.resolve(true) });
    const first = await lend(relayer, 'the first');
    const { id } = keep(relayer, first);
    clock += 60_000;
    for (let i = 1; i < MAX_NONCES; i++) {
      const lent = await lend(relayer, `swap ${i}`);
      keep(relayer, lent, PRICE, BigInt(50 + i));
    }
    expect(await reasonOf(lend(relayer, 'one more'))).toBe('unavailable');
    clock += 30 * 60_000;
    expect((await lend(relayer, 'one more')).nonce).toBe(first.nonce);
    expect(relayer.job(id)).toBeUndefined();
  });
});
