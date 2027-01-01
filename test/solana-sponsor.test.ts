import { BRIDGE_SOURCES } from '@moor/shielded/bridges';
import {
  ASSOCIATED_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  VENUE_PROGRAMS,
  createTokenAccount,
  fromBase58,
  depositInstructions,
  messageOf,
  orderInstructions,
  payersCost,
  readMessage,
  saleInstructions,
  sponsoredTransaction,
  toBase58,
  tokenAccountOf,
  transferSol,
} from '@moor/shielded/solana';
import type { Instruction, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, zeroAddress } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { booksOf } from '../src/solana/books';
import { SolanaRelayer } from '../src/solana/relayer';
import { FakeNode, NOW, USDC, samplePool } from './solana-node';

const KEY_SECRET = new Uint8Array(32).fill(7);
const KEY = bytesToHex(ed25519.getPublicKey(KEY_SECRET));
const someone = (seed: number) => bytesToHex(new Uint8Array(32).fill(seed));
const [PROGRAM] = BRIDGE_SOURCES as [SolanaAddress];
/** What FakeNode says an account costs, and what the two signatures of a transaction do. */
const TOKEN_RENT = 1_000n + 165n * 10n;
const SIGNATURES = 10_000n;

let node: FakeNode;
let relayer: SolanaRelayer;
let clock: number;
let risks: [SolanaAddress, bigint][];
let allowed: boolean;

function start(marginBps = 0n) {
  relayer = new SolanaRelayer({
    rpc: node as unknown as SolanaRpc,
    pool: samplePool(),
    secret: new Uint8Array(32).fill(9),
    // One unit of USDC is worth 10 lamports here.
    price: (mint) => Promise.resolve(mint === USDC ? { lamports: 10n, units: 1n } : undefined),
    ...{ marginBps, priorityFee: 0n, minBalance: 0n, retryMs: 5 },
    risk: (mint, lamports) => (risks.push([mint, lamports]), allowed),
    checkProof: () => Promise.resolve(true),
    log: createLogger('error', () => undefined),
    now: () => clock,
  });
  node.present.set(tokenAccountOf(relayer.address, USDC, TOKEN_PROGRAM), {
    ...{ lamports: 1n, owner: TOKEN_PROGRAM, data: new Uint8Array(165) },
  });
}

beforeEach(() => {
  [node, clock, risks, allowed] = [new FakeNode(), NOW, [], true];
  node.concerns = () => true;
  start();
});

const bridge: Instruction = {
  program: PROGRAM,
  accounts: [{ address: KEY, signer: true, writable: true }],
  data: Uint8Array.of(1),
};
const signed = (instructions: Instruction[], priorityFee = 0n, secret = KEY_SECRET) =>
  sponsoredTransaction({
    ...{ secret, payer: relayer.address, instructions },
    blockhash: new Uint8Array(32).fill(3),
    limits: { units: 200_000, priorityFee },
  });
const order = (fee: bigint, more: Instruction[] = [bridge]) =>
  orderInstructions({
    ...{ key: KEY, payer: relayer.address, fee, held: fee + 1_000_000n, order: more },
    token: { mint: USDC, decimals: 6 },
  });
const settled = (id: string, status: string) =>
  vi.waitFor(() => expect(relayer.job(id)?.status).toBe(status), { timeout: 3_000 });

describe('what the library says a transaction costs its payer', () => {
  const rent = 754_475n;
  const coin = { mint: USDC, decimals: 6 };
  const sol = { mint: zeroAddress, decimals: 9 };
  const call = {
    program: PROGRAM,
    accounts: [{ address: KEY, signer: true }],
    data: new Uint8Array(9),
  };
  const route = {
    program: PROGRAM,
    accounts: call.accounts.map((a) => ({ writable: false, ...a })),
    data: call.data,
  };
  const payer = someone(3);
  const base = { key: KEY, payer, fee: 0n };
  const order = (lent: bigint) =>
    orderInstructions({
      ...{ ...base, token: coin, held: 9n },
      order: [createTokenAccount(payer, PROGRAM, USDC), transferSol(payer, KEY, lent), call],
    });
  const sale = (token: typeof coin, middle?: SolanaAddress) =>
    saleInstructions({
      ...{ ...base, token, amount: 5n, into: coin, minimum: 4n, route },
      ...(middle && { middle }),
    });

  it.each([
    ['a sale of a token', sale({ mint: someone(5), decimals: 6 })],
    ['a sale of SOL', sale(sol)],
    ['a sale through a third coin', sale({ mint: someone(5), decimals: 6 }, someone(6))],
    ['an order', order(17_000_000n)],
    [
      'a deposit of a token',
      depositInstructions({
        ...{ ...base, token: coin, held: 9n, lent: 988_800n, spent: 988_800n, deposit: call },
      }),
    ],
    [
      'a deposit of SOL',
      depositInstructions({ ...base, token: sol, held: 9n, lent: 0n, spent: 9n, deposit: call }),
    ],
  ])('is what the relayer finds for %s', (_, instructions) => {
    const limits = { units: 1_000, priorityFee: 14_000n };
    const transaction = sponsoredTransaction({
      ...{ secret: KEY_SECRET, payer, instructions, limits, blockhash: new Uint8Array(32) },
    });
    const { fees, lent, givenBack, accounts } = booksOf(
      readMessage(messageOf(transaction)),
      new Set([PROGRAM]),
    );
    expect(fees + lent - givenBack + accounts * rent).toBe(
      payersCost({ instructions, payer, rent, priorityFee: 14_000n }),
    );
  });
});

describe('a transaction of a one-time key', () => {
  it('is signed by the relayer as it is, and sent', async () => {
    const transaction = signed(order(1_000n));
    const job = await relayer.sponsor(transaction);
    await settled(job.id, 'landed');
    expect(node.sent).toHaveLength(1);
    const [sent] = node.sent;
    const message = messageOf(transaction);
    expect(messageOf(sent!)).toEqual(message);
    expect(ed25519.verify(sent!.slice(1, 65), message, relayer.address.slice(2))).toBe(true);
    expect(sent!.slice(65, 129)).toEqual(transaction.slice(65, 129));
    // The same one again gets the same job.
    expect((await relayer.sponsor(transaction)).id).toBe(job.id);
    expect(node.sent).toHaveLength(1);
  });

  it('pays for its signatures, its place in the block and the accounts it has made', async () => {
    // The account it closes brings its own rent back, which here is more than half the cost.
    const due = (more: bigint) => (SIGNATURES + more - TOKEN_RENT + 9n) / 10n;
    await expect(relayer.sponsor(signed(order(due(0n) - 1n)))).rejects.toMatchObject({
      ...{ code: 'fee_too_low', details: { requiredFee: due(0n) } },
    });
    const dear = signed(order(due(7_000n) - 1n), 7_000n);
    await expect(relayer.sponsor(dear)).rejects.toMatchObject({
      details: { requiredFee: due(7_000n) },
    });
    const vault = createTokenAccount(relayer.address, someone(41), USDC);
    const made = signed(order(due(TOKEN_RENT) - 1n, [vault, bridge]));
    await expect(relayer.sponsor(made)).rejects.toMatchObject({
      details: { requiredFee: due(TOKEN_RENT) },
    });
    expect(node.sent).toEqual([]);
    await relayer.sponsor(signed(order(due(TOKEN_RENT), [vault, bridge])));
    expect(node.sent).toHaveLength(1);
  });

  it('pays for SOL that it is lent and does not give back, with the margin', async () => {
    start(1_000n);
    const lent = transferSol(relayer.address, KEY, 50_000n);
    const due = ((SIGNATURES - TOKEN_RENT + 50_000n) * 11n + 99n) / 100n;
    await expect(relayer.sponsor(signed(order(due - 1n, [lent, bridge])))).rejects.toMatchObject({
      details: { requiredFee: due },
    });
    await relayer.sponsor(signed(order(due, [lent, bridge])));
    expect(node.sent).toHaveLength(1);
  });

  it('can give a loan back in the same transaction, and pay in SOL', async () => {
    const loan = { lent: 400_000n, spent: 300_000n, deposit: bridge };
    const token = { mint: USDC, decimals: 6 };
    const base = { key: KEY, payer: relayer.address, token, held: 1_000_000n, ...loan };
    await relayer.sponsor(signed(depositInstructions({ ...base, fee: 40_000n })));
    expect(node.sent).toHaveLength(1);
    await expect(
      relayer.sponsor(signed([bridge, transferSol(KEY, relayer.address, SIGNATURES - 1n)])),
    ).rejects.toMatchObject({ details: { requiredFee: SIGNATURES } });
    await relayer.sponsor(signed([bridge, transferSol(KEY, relayer.address, SIGNATURES)]));
    expect(node.sent).toHaveLength(2);
  });

  it('may use the relayer’s signature for nothing but that', async () => {
    const own = tokenAccountOf(relayer.address, USDC, TOKEN_PROGRAM);
    const me = { address: relayer.address, signer: true, writable: true };
    const at = (address: SolanaAddress) => ({ address, writable: true });
    const token = (data: number[], accounts: Instruction['accounts']): Instruction => ({
      ...{ program: TOKEN_PROGRAM, accounts, data: Uint8Array.from(data) },
    });
    const amount = [1, 0, 0, 0, 0, 0, 0, 0];
    const system = (data: number[], accounts: Instruction['accounts']): Instruction => ({
      ...{ program: SYSTEM_PROGRAM, accounts, data: Uint8Array.from(data) },
    });
    const bad: [string, Instruction][] = [
      ['a program of its own choice', { ...bridge, accounts: [...bridge.accounts, me] }],
      ['its name alone', { ...bridge, accounts: [...bridge.accounts, { address: me.address }] }],
      ['its tokens', token([3, ...amount], [at(own), at(KEY), me])],
      ['a right to its tokens', token([4, ...amount], [at(own), at(KEY), me])],
      ['its account’s owner', token([6, 2, 1], [at(own), me])],
      ['closing its account', token([9], [at(own), at(KEY), me])],
      ['closing it to itself', token([9], [at(own), me, me])],
      ['a new account of the network', system([0, 0, 0, 0, ...amount], [me, at(KEY)])],
      ['another owner', system([1, 0, 0, 0], [me])],
      ['an account of any size', createTokenAccount(me.address, KEY, USDC, PROGRAM)],
      [
        'an account inside an account',
        {
          program: ASSOCIATED_TOKEN_PROGRAM,
          accounts: [at(own), at(USDC), at(KEY), at(own), at(USDC), me, at(TOKEN_PROGRAM)],
          data: Uint8Array.of(2),
        },
      ],
    ];
    for (const [what, instruction] of bad) {
      await expect(
        relayer.sponsor(signed(order(90_000n, [bridge, instruction]))),
        what,
      ).rejects.toMatchObject({
        code: 'unsupported_transaction',
        details: { reason: 'touches_relayer' },
      });
    }
    // A blockhash that never runs out would let it be sent when it suits somebody.
    const nonce = system([4, 0, 0, 0], [at(someone(42)), at(KEY), at(KEY)]);
    await expect(relayer.sponsor(signed([nonce, ...order(90_000n)]))).rejects.toMatchObject({
      code: 'unsupported_transaction',
    });
    expect(node.sent).toEqual([]);
    expect(node.calls).not.toContain('simulateTransaction');
  });

  it('may call only the programs a crossing needs', async () => {
    // The network charges the payer for every signature that one of these looks at, whatever the relayer adds up itself.
    const checks = [
      'Ed25519SigVerify111111111111111111111111111',
      'KeccakSecp256k11111111111111111111111111111',
      'Secp256r1SigVerify1111111111111111111111111',
    ].map(fromBase58);
    for (const program of [...checks, someone(46)]) {
      const extra = { program, accounts: [], data: Uint8Array.of(1, 0) };
      await expect(relayer.sponsor(signed(order(90_000n, [bridge, extra])))).rejects.toMatchObject({
        code: 'unsupported_transaction',
        details: { reason: 'program' },
      });
    }
    for (const program of [...BRIDGE_SOURCES, ...VENUE_PROGRAMS, samplePool().ref.program]) {
      await relayer.sponsor(signed(order(1_000n, [{ ...bridge, program }])));
    }
    expect(node.sent).toHaveLength(8);
  });

  it('gets no more SOL out of the relayer than a bridge asks for', async () => {
    const lend = (amount: bigint) =>
      relayer.sponsor(signed(order(900_000n, [transferSol(relayer.address, KEY, amount), bridge])));
    // However well that is paid: it would leave the relayer with tokens and nothing to work with.
    await expect(
      relayer.sponsor(
        signed(order(900_000_000n, [transferSol(relayer.address, KEY, 40_000_000n), bridge])),
      ),
    ).rejects.toMatchObject({ code: 'unsupported_transaction', details: { reason: 'cost' } });
    await lend(5_000_000n);
    expect(node.sent).toHaveLength(1);
  });

  it('is refused when it outbids everybody at the relayer’s risk', async () => {
    await expect(relayer.sponsor(signed(order(90_000n), 20_000n))).rejects.toMatchObject({
      code: 'unsupported_transaction',
    });
    expect(node.sent).toEqual([]);
  });

  it('is refused without the key’s own signature, or with others', async () => {
    const transaction = signed(order(1_000n));
    transaction[70]! ^= 1;
    await expect(relayer.sponsor(transaction)).rejects.toMatchObject({ code: 'bad_request' });
    const other = sponsoredTransaction({
      ...{ secret: KEY_SECRET, payer: someone(43), blockhash: new Uint8Array(32) },
      ...{ instructions: order(1_000n).slice(0, 2), limits: { units: 1 } },
    });
    await expect(relayer.sponsor(other)).rejects.toMatchObject({ code: 'bad_request' });
    for (const junk of [new Uint8Array(0), new Uint8Array(200), transaction.slice(0, 180)]) {
      await expect(relayer.sponsor(junk)).rejects.toMatchObject({ code: 'bad_request' });
    }
  });

  it('is refused when it would fail, and nobody pays for that', async () => {
    node.trial = () => ({ InstructionError: [1, { Custom: 6 }] });
    await expect(relayer.sponsor(signed(order(1_000n)))).rejects.toMatchObject({
      ...{ code: 'simulation_failed', details: { reason: '1:6' } },
    });
    node.trial = () => 'BlockhashNotFound';
    await expect(relayer.sponsor(signed(order(1_000n)))).rejects.toMatchObject({
      details: { reason: 'blockhash' },
    });
    expect(node.sent).toEqual([]);
  });

  it('is paid in tokens it can use, as far as it trusts them', async () => {
    const token = { mint: someone(44), decimals: 6 };
    const odd = orderInstructions({
      ...{ key: KEY, payer: relayer.address, fee: 90_000n, held: 1_000_000n, order: [bridge] },
      token,
    });
    await expect(relayer.sponsor(signed(odd))).rejects.toMatchObject({
      details: { reason: 'fee_token' },
    });
    await relayer.sponsor(signed(order(1_000n)));
    expect(risks).toEqual([[USDC, SIGNATURES - TOKEN_RENT]]);
    allowed = false;
    await expect(relayer.sponsor(signed(order(1_001n)))).rejects.toMatchObject({
      details: { reason: 'fee_token' },
    });
  });

  it('gets an account for its fee when it has none', async () => {
    node.present.delete(tokenAccountOf(relayer.address, USDC, TOKEN_PROGRAM));
    await relayer.sponsor(signed(order(1_000n)));
    expect(node.sent).toHaveLength(2);
    await relayer.sponsor(signed(order(1_001n)));
    expect(node.sent).toHaveLength(3);
  });

  it('goes one at a time for a key, and waits once it has failed on chain too often', async () => {
    node.outcome = 'never';
    const first = relayer.sponsor(signed(order(1_000n)));
    await expect(relayer.sponsor(signed(order(1_001n)))).rejects.toMatchObject({
      code: 'conflict',
    });
    node.outcome = 'fails';
    await settled((await first).id, 'failed');
    for (const fee of [1_002n, 1_003n]) {
      await settled((await relayer.sponsor(signed(order(fee)))).id, 'failed');
    }
    await expect(relayer.sponsor(signed(order(1_004n)))).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });

  it('is not taken on when the relayer is short of SOL', async () => {
    node.funds = 30_000n;
    const lent = transferSol(relayer.address, KEY, 50_000n);
    await expect(relayer.sponsor(signed(order(90_000n, [lent, bridge])))).rejects.toMatchObject({
      code: 'insufficient_relayer_balance',
    });
  });
});

it('says what one SOL of cost comes to in each token', async () => {
  start(1_000n);
  expect(await relayer.perSol(USDC)).toBe(110_000_000n);
  expect(await relayer.perSol(zeroAddress)).toBe(1_100_000_000n);
  expect(await relayer.perSol(someone(45))).toBeUndefined();
  expect(toBase58(relayer.address)).toHaveLength(44);
});
