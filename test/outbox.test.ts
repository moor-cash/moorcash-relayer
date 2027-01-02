import { RpcRequestError, TransactionNotFoundError, parseTransaction } from 'viem';
import type { Hex, PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Outbox } from '../src/outbox';
import type { Unnumbered } from '../src/outbox';

const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const tx = (data: Hex): Unnumbered => ({
  ...{ type: 'eip1559', chainId: 1, to: account.address, data, value: 0n, gas: 21_000n },
  ...{ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n },
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refusal = (message: string, code = -32000) =>
  new RpcRequestError({ body: {}, url: 'http://node', error: { code, message } });

/** A node that takes its time, holds what comes too early, and mines on demand. */
class Node {
  readonly has = new Map<number, Hex>();
  readonly came: number[] = [];
  mined = 0;
  counts = 0;
  busy = 0;
  most = 0;
  refuses: (nonce: number, data: Hex) => Error | undefined = () => undefined;

  readonly client = {
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      const { nonce = 0, data = '0x' } = parseTransaction(serializedTransaction);
      this.most = Math.max(this.most, ++this.busy);
      // Later ones are faster, so they overtake.
      await sleep(Math.max(1, 20 - nonce));
      this.busy--;
      this.came.push(nonce);
      const no = this.refuses(nonce, data);
      if (no) throw no;
      if (nonce < this.mined) throw refusal('nonce too low');
      this.has.set(nonce, data);
    },
    getTransactionCount: ({ blockTag }: { blockTag: string }) => {
      this.counts++;
      let next = this.mined;
      while (blockTag !== 'latest' && this.has.has(next)) next++;
      return Promise.resolve(next);
    },
    getTransaction: () => Promise.reject(new TransactionNotFoundError({})),
  } as unknown as PublicClient;
}

describe('a crowd of transactions', () => {
  it('goes out side by side, each with a number of its own', async () => {
    const node = new Node();
    const outbox = new Outbox(node.client, account);
    await outbox.send(tx('0x00'));
    const hashes = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        outbox.send(tx(`0x${(i + 1).toString(16).padStart(2, '0')}`)),
      ),
    );
    expect(new Set(hashes).size).toBe(40);
    expect([...node.has.keys()].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 41 }, (_, i) => i),
    );
    // In the order they were asked for.
    expect(node.has.get(7)).toBe('0x07');
    expect(node.most).toBeGreaterThan(8);
    expect(node.most).toBeLessThanOrEqual(16);
  });

  it('waits for the first one after a start, which may fill a gap', async () => {
    const node = new Node();
    node.has.set(1, '0xaa');
    const outbox = new Outbox(node.client, account);
    await Promise.all([outbox.send(tx('0x01')), outbox.send(tx('0x02'))]);
    expect(node.has.get(0)).toBe('0x01');
    expect(node.has.get(1)).toBe('0xaa');
    expect(node.has.get(2)).toBe('0x02');
  });

  it('is handed in again when it came before the ones it follows', async () => {
    const node = new Node();
    node.refuses = (nonce) =>
      nonce > node.mined && !node.has.has(nonce - 1) ? refusal('nonce too high') : undefined;
    const outbox = new Outbox(node.client, account);
    await outbox.send(tx('0x00'));
    await Promise.all(Array.from({ length: 10 }, () => outbox.send(tx('0x01'))));
    expect(node.has.size).toBe(11);
  });

  it('keeps its number when the node has too many questions, as others follow it', async () => {
    const node = new Node();
    let turnedAway = 0;
    node.refuses = (nonce) =>
      nonce === 3 && turnedAway++ < 2 ? refusal('too many requests', 429) : undefined;
    const outbox = new Outbox(node.client, account);
    await outbox.send(tx('0x00'));
    await Promise.all(Array.from({ length: 6 }, (_, i) => outbox.send(tx(`0x0${i + 1}`))));
    expect(node.has.get(3)).toBe('0x03');
    expect(node.has.size).toBe(7);
  });

  it('leaves no number out for long when one of them is refused', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const node = new Node();
    node.refuses = (_, data) => (data === '0x03' ? refusal('intrinsic gas too low') : undefined);
    const outbox = new Outbox(node.client, account);
    await outbox.send(tx('0x00'));
    const sent = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => outbox.send(tx(`0x0${i + 1}`))),
    );
    expect(sent.map(({ status }) => status === 'fulfilled')).toEqual([
      ...[true, true, false, true, true, true],
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect([...node.has.keys()].sort((a, b) => a - b).slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('is asked about with one question, however many wait', async () => {
    const node = new Node();
    const outbox = new Outbox(node.client, account);
    const hashes = [await outbox.send(tx('0x00'))];
    hashes.push(...(await Promise.all([1, 2, 3, 4, 5].map((n) => outbox.send(tx(`0x0${n}`))))));
    node.counts = 0;
    let passed = 0;
    const all = hashes.map((hash) => outbox.passed(hash).then(() => passed++));
    await sleep(30);
    expect(passed).toBe(0);
    expect(node.counts).toBe(1);
    node.mined = 4;
    await Promise.all(all.slice(0, 4));
    expect(passed).toBe(4);
    node.mined = 6;
    await Promise.all(all);
    expect(node.counts).toBeLessThan(6);
  });
});
