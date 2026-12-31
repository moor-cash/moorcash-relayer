import {
  PoolAccounts,
  SYSTEM_PROGRAM,
  decodePayload,
  encodePayload,
  tokenAccountOf,
} from '@moor/shielded/solana';
import type { SolanaRpc } from '@moor/shielded/solana';
import { zeroAddress } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import type { TokenPrice } from '../src/solana/fees';
import {
  FakeNode,
  NOW,
  USDC,
  another,
  fieldElement,
  isPayment,
  keyOf,
  samplePool,
  sampleSwap,
} from './solana-node';

/** Withdrawals of tokens, the accounts those need, and tokens the relayer knows nothing about. */

let node: FakeNode;
let pool: PoolAccounts;
let relayer: SolanaRelayer;

const risk = vi.fn<(mint: string, lamports: bigint) => boolean>();

function start(lamports = 9n) {
  const price = (mint: string): Promise<TokenPrice | undefined> =>
    Promise.resolve(mint === USDC ? { lamports, units: 1n } : undefined);
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool,
    secret: new Uint8Array(32).fill(9),
    price,
    risk,
    checkProof: () => Promise.resolve(true),
    marginBps: 0n,
    priorityFee: 0n,
    minBalance: 0n,
    log: createLogger('error', () => undefined),
    now: () => NOW,
    retryMs: 1,
  });
}

beforeEach(() => {
  node = new FakeNode();
  risk.mockReset().mockReturnValue(true);
  // A pool of its own, since it keeps the addresses of tokens.
  pool = new PoolAccounts(samplePool().ref);
  start();
});

const WITHDRAWAL = 'withdraw-usdc-fee-from-amount';
const pay = (terms = {}) => relayer.relay({ payload: another(WITHDRAWAL, terms), accounts: [] });

describe('a withdrawal of tokens', () => {
  const recipient = keyOf('recipient').address;
  const theirs = tokenAccountOf(recipient, USDC);
  const lastSize = () => node.payments.at(-1)!.length;

  it('always asks for the recipient’s account first, which fails when it was given away', async () => {
    node.holdTokens(theirs, recipient);
    node.holdTokens(tokenAccountOf(relayer.address, USDC), relayer.address);
    await pay({ recipient });
    const withAccount = lastSize();
    node.present.delete(theirs);
    await pay({ recipient });
    expect(lastSize()).toBe(withAccount);

    node.trial = () => ({ InstructionError: [0, 'IllegalOwner'] });
    node.holdTokens(theirs, keyOf('thief').address);
    await expect(pay({ recipient })).rejects.toMatchObject({
      code: 'simulation_failed',
      details: { reason: 'token_account' },
    });
    expect(node.payments).toHaveLength(2);
  });

  it('costs more when that account has to be made, also where somebody only left some SOL', async () => {
    // 5,000 units at 8 lamports pay for the transaction, and not for a new account on top.
    start(8n);
    node.holdTokens(theirs, recipient);
    await pay({ recipient });
    node.hold(theirs, new Uint8Array(0), SYSTEM_PROGRAM);
    await expect(pay({ recipient })).rejects.toMatchObject({ code: 'fee_too_low' });
    node.present.delete(theirs);
    await expect(pay({ recipient })).rejects.toMatchObject({ code: 'fee_too_low' });
    expect(node.payments).toHaveLength(1);
  });
});

describe('a payment whose fee is in a token', () => {
  const recipient = keyOf('recipient').address;
  const own = () => node.holdTokens(tokenAccountOf(relayer.address, USDC), relayer.address);

  it('is only sent while the relayer still risks what it costs', async () => {
    node.holdTokens(tokenAccountOf(recipient, USDC), recipient);
    own();
    await pay({ recipient });
    const [mint, plain] = risk.mock.calls[0]!;
    expect(mint).toBe(USDC);
    expect(plain).toBe((await relayer.fees(zeroAddress))!.transaction);
    risk.mockReturnValue(false);
    await expect(pay({ recipient })).rejects.toMatchObject({
      code: 'unsupported_transaction',
      details: { reason: 'fee_token' },
    });
    expect(node.payments).toHaveLength(1);
  });

  it('costs it the accounts it makes too, its own among them', async () => {
    start(100n);
    node.holdTokens(tokenAccountOf(recipient, USDC), recipient);
    own();
    await pay({ recipient });
    node.present.delete(tokenAccountOf(recipient, USDC));
    await pay({ recipient });
    node.present.delete(tokenAccountOf(relayer.address, USDC));
    node.present.delete(tokenAccountOf(recipient, USDC));
    await pay({ recipient });
    const [plain, theirs, both] = risk.mock.calls.map(([, lamports]) => lamports) as [
      bigint,
      bigint,
      bigint,
    ];
    const { tokenAccount } = (await relayer.fees(zeroAddress))!;
    expect(theirs - plain).toBe(tokenAccount);
    expect(both - theirs).toBe(tokenAccount);
  });

  it('costs nothing while it would fail, or when a fee in SOL covers it', async () => {
    node.trial = () => 'InvalidAccountForFee';
    await expect(pay({ recipient })).rejects.toBeDefined();
    node.trial = () => null;
    await pay({ recipient, relayerFee: 10_000_000n });
    expect(node.payments).toHaveLength(1);
    expect(risk).not.toHaveBeenCalled();
  });
});

describe('a token the relayer takes no fee in', () => {
  it('buys no account for it, however good the fee in SOL is', async () => {
    const mint = keyOf('worthless token').address;
    await expect(pay({ mint, relayerFee: 10_000_000n, feeFromAmount: 1n })).rejects.toMatchObject({
      code: 'unsupported_transaction',
      details: { reason: 'fee_token' },
    });
    expect(node.sent).toHaveLength(0);
    // The same withdrawal is fine when all of its fee is in SOL.
    await pay({ mint, relayerFee: 10_000_000n, feeFromAmount: 0n });
    expect(node.payments).toHaveLength(1);
  });

  it('is remembered only once a payment in it has landed', async () => {
    const { vaults } = pool as unknown as { vaults: Map<string, unknown> };
    const terms = (i: number) => ({
      mint: keyOf(`made-up token ${i}`).address,
      relayerFee: 10_000_000n,
      feeFromAmount: 0n,
    });
    node.trial = (transaction) => (isPayment(transaction) ? 'InvalidAccountForFee' : null);
    for (let i = 0; i < 30; i++) await expect(pay(terms(i))).rejects.toBeDefined();
    expect(vaults.size).toBe(0);

    node.trial = () => null;
    await pay(terms(1));
    await pay(terms(1));
    expect([...vaults.keys()].filter((mint) => mint !== zeroAddress)).toEqual([terms(1).mint]);
  });

  it('is not remembered from a deposit that is never sent, nor from a swap’s other side', async () => {
    const { vaults } = pool as unknown as { vaults: Map<string, unknown> };
    await relayer.prepareDeposit(another('deposit-sol', { mint: keyOf('a token').address }));
    node.trial = () => 'InvalidAccountForFee';
    await expect(relayer.relay(sampleSwap())).rejects.toBeDefined();
    expect(vaults.size).toBe(0);
  });
});

describe('a token the pool has not had before', () => {
  const vault = samplePool().vault(USDC);
  const swap = (terms = {}) => {
    const { payload, accounts } = sampleSwap();
    const { swap: sides, ...rest } = decodePayload(payload);
    const { route } = sides!;
    const whole = {
      ...{ ...route },
      accounts: accounts.map(({ address }, i) => ({ address, ...route.flags[i]! })),
    };
    const changed = encodePayload({
      ...{ ...rest, nullifiers: Array.from({ length: 3 }, fieldElement), ...terms },
      swap: { ...sides!, route: whole },
    });
    return relayer.relay({ payload: changed, accounts });
  };

  it('gets its vault in front of the first swap that buys it, and that swap pays for it', async () => {
    await swap();
    const usual = node.payments.at(-1)!.length;
    node.present.delete(vault.vault);
    start();
    const { transaction, vault: extra } = (await relayer.fees(zeroAddress))!;
    expect(extra).toBe((await node.rent(152)) + (await node.rent(165)));
    await expect(
      swap({ relayerFee: transaction + extra - 1n, feeFromAmount: 0n }),
    ).rejects.toMatchObject({
      code: 'fee_too_low',
      details: { requiredFee: transaction + extra },
    });
    expect(node.payments).toHaveLength(1);
    await swap({ relayerFee: transaction + extra, feeFromAmount: 0n });
    // One more instruction, whose accounts but one are in the swap anyway.
    const more = node.payments.at(-1)!.length - usual;
    expect(more).toBeGreaterThan(8);
    expect(more).toBeLessThan(80);
  });

  it('gets it from the first deposit too, which the wallet pays for', async () => {
    const tried: number[] = [];
    node.trial = (transaction) => (tried.push(transaction.length), null);
    const deposit = () => another('deposit-sol', { mint: USDC });
    const depositor = keyOf('a wallet').address;
    await relayer.prepareDeposit(deposit(), { depositor });
    node.present.delete(vault.vault);
    await relayer.prepareDeposit(deposit(), { depositor });
    expect(tried[1]).toBeGreaterThan(tried[0]!);
  });
});
