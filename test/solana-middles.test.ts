import { TOKEN_PROGRAM, WRAPPED_SOL, canPassThrough, solanaRpc } from '@moor/shielded/solana';
import type { Instruction, SolanaAddress } from '@moor/shielded/solana';
import { hexToBytes } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/log';
import { Middles } from '../src/solana/middles';
import { Sender } from '../src/solana/sender';
import { LocalChain, SOL, hasLocalChain } from './solana-chain';
import { USDC, keyOf } from './solana-node';

const POOL = keyOf('scratch').address;
const quiet = createLogger('error', () => undefined);
const MINUTE = 60_000;

let held: Map<SolanaAddress, { owner: SolanaAddress; data: Uint8Array }>;
let sent: (readonly Instruction[])[];
let isSilent: boolean;
let now: number;
let middles: Middles;

/** What the network has after such an account was made: a mint, an owner, nothing on it, and ready. */
function made(mint: SolanaAddress, owner = POOL, delegates = 0) {
  const data = new Uint8Array(165);
  data.set(hexToBytes(mint));
  data.set(hexToBytes(owner), 32);
  data[72] = delegates;
  data[108] = 1;
  return { owner: TOKEN_PROGRAM, data };
}
const accountOf = (instructions: readonly Instruction[]) => instructions[0]!.accounts[1]!.address;

beforeEach(() => {
  held = new Map();
  sent = [];
  isSilent = false;
  now = 1_000_000;
  middles = new Middles({
    rpc: {
      rent: () => Promise.resolve(2_039_280n),
      accounts: (addresses) => {
        if (isSilent) return Promise.reject(new Error('gone'));
        return Promise.resolve(
          addresses.map((a) => {
            const account = held.get(a);
            return account ? { lamports: 1n, ...account } : null;
          }),
        );
      },
    },
    sender: {
      address: keyOf('relayer').address,
      send: (instructions) => {
        sent.push(instructions);
        const mint = instructions[1]!.accounts[1]!.address;
        held.set(accountOf(instructions), made(mint));
        return Promise.resolve();
      },
    },
    authority: POOL,
    mints: [USDC],
    log: quiet,
    now: () => now,
  });
});

describe('the accounts for a token between two pools', () => {
  it('are made once, and named from then on, also after a new start', async () => {
    expect(middles.usable).toEqual(new Map());
    await middles.refresh();
    expect(sent).toHaveLength(1);
    const first = accountOf(sent[0]!);
    expect(middles.usable).toEqual(new Map([[USDC, [first]]]));
    now += 60 * MINUTE;
    await middles.refresh();
    expect(sent).toHaveLength(1);
  });

  it('are replaced when somebody spoiled one, but not faster than every ten minutes', async () => {
    await middles.refresh();
    const first = accountOf(sent[0]!);
    held.set(first, made(USDC, keyOf('thief').address));
    now += MINUTE;
    await middles.refresh();
    expect(middles.usable).toEqual(new Map());
    expect(sent).toHaveLength(1);
    now += 10 * MINUTE;
    await middles.refresh();
    expect(sent).toHaveLength(2);
    const second = accountOf(sent[1]!);
    expect(second).not.toBe(first);
    expect(middles.usable).toEqual(new Map([[USDC, [second]]]));
  });

  it('are looked for further on once the first ones are all spoiled', async () => {
    for (let i = 0; i < 12; i++) {
      await middles.refresh();
      for (const [address] of held) held.set(address, made(USDC, POOL, 1));
      now += 11 * MINUTE;
    }
    expect(sent).toHaveLength(12);
    expect(new Set(sent.map(accountOf)).size).toBe(12);
  });

  it('stay as they were when the node does not answer, and nothing is made then', async () => {
    await middles.refresh();
    const before = middles.usable;
    isSilent = true;
    await middles.refresh();
    expect(middles.usable).toEqual(before);
    expect(before.size).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe.skipIf(!hasLocalChain)('on a chain', () => {
  it('are accounts of the pool that a swap can pass through', { timeout: 60_000 }, async () => {
    const chain = await LocalChain.open('checked');
    try {
      const key = await chain.newKey('keeps accounts', SOL);
      const rpc = solanaRpc(chain.url);
      const real = new Middles({
        ...{ rpc, log: quiet, now: Date.now },
        sender: new Sender(rpc, key.secret, 0n),
        authority: chain.pool.scratch,
        mints: [WRAPPED_SOL, chain.usdc],
      });
      await real.refresh();
      expect([...real.usable.keys()]).toEqual([WRAPPED_SOL, chain.usdc]);
      for (const [mint, [address]] of real.usable) {
        expect(canPassThrough(await rpc.account(address!), mint, chain.pool.scratch)).toBe(true);
      }
    } finally {
      await chain.close();
    }
  });
});
