import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { solanaChain } from '@moor/shielded';
import {
  KIND,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  accountKeys,
  createTokenAccount,
  decodePayload,
  depositInstructions,
  keyBytes,
  solanaSource,
  sponsoredTransaction,
  swapAccounts,
  toBase58,
  tokenAccountOf,
  transact,
  transactAccounts,
  transactEnvelope,
  transferSol,
} from '@moor/shielded/solana';
import type { SignatureStatus, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { bytesToHex, concatBytes, zeroAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import type { RelayError } from '../src/relayer';
import type { History } from '../src/solana/history';
import { SolanaRelayer } from '../src/solana/relayer';
import type { SolanaFees } from '../src/solana/fees';
import type { SolanaRelayRequest, SolanaRelayerOptions } from '../src/solana/relayer';
import { LocalChain, SOL, hasLocalChain } from './solana-chain';
import { keyOf, littleU64, signatureOf, startRelayer } from './solana-node';
import type { Key } from './solana-node';

/** The Solana relayer against the pool's own program on a chain on this computer: what it can be made to pay. */

const SETTINGS = { marginBps: 2_000n, priorityFee: 14_000n, minBalance: 20_000_000n };
const PER_TRANSACTION = 5_000n + SETTINGS.priorityFee;
/** What a million lamports buys of USDC, as the local setup prices it. */
const USDC_PRICE = { lamports: 1_000_000n, units: 60_000n };
const MINUTE = 60_000;

let chain: LocalChain;
let clock = 0;

function relayerOf(key: Key, options: Partial<SolanaRelayerOptions> = {}): SolanaRelayer {
  return new SolanaRelayer({
    rpc: chain.rpc,
    pool: chain.pool,
    secret: key.secret,
    price: (mint) => Promise.resolve(mint === chain.usdc ? USDC_PRICE : undefined),
    // This program takes any proof, and so does the relayer.
    checkProof: () => Promise.resolve(true),
    ...SETTINGS,
    log: createLogger('error', () => undefined),
    now: () => Date.now() + clock,
    retryMs: 5,
    ...options,
  });
}

/** Sends one and waits for all of it: the payment, and the tree work after it. */
async function through(relayer: SolanaRelayer, request: SolanaRelayRequest) {
  const { id } = await relayer.relay(request);
  const job = await vi.waitFor(
    () => {
      const now = relayer.job(id)!;
      expect(now.status).not.toBe('sending');
      return now;
    },
    { timeout: 10_000 },
  );
  await relayer.finish();
  return job;
}

const balance = (address: SolanaAddress) => chain.rpc.balance(address);
const inSol = async (relayer: SolanaRelayer) => (await relayer.fees(zeroAddress))!;
const isThere = async (address: SolanaAddress) => (await chain.rpc.account(address)) !== null;

/**
 * A node on which something else happens between the trial of a payment and its block, as on a real network. The local
 * chain does not take a transaction that fails, so those the relayer would have paid for are counted here.
 */
function racing(between: () => Promise<unknown>) {
  const failed = new Map<string, unknown>();
  const rpc: SolanaRpc = {
    ...chain.rpc,
    async call<T>(method: string, params: readonly unknown[]): Promise<T> {
      if (method !== 'sendTransaction') return chain.rpc.call<T>(method, params);
      await between();
      try {
        return await chain.rpc.call<T>(method, params);
      } catch (error) {
        const transaction = Buffer.from(params[0] as string, 'base64');
        const signature = signatureOf(new Uint8Array(transaction));
        failed.set(signature, (error as { data: { err: unknown } }).data.err);
        return signature as T;
      }
    },
    async statuses(signatures) {
      const found = await chain.rpc.statuses(signatures);
      return found.map((status, i): SignatureStatus | null => {
        const err = failed.get(signatures[i]!);
        return err ? { slot: 1, err, confirmationStatus: 'confirmed' } : status;
      });
    },
  };
  return { rpc, failed };
}

describe.skipIf(!hasLocalChain)(
  'the relayer on the pool’s own program',
  { timeout: 60_000 },
  () => {
    let relayer: SolanaRelayer;
    const depositor = keyOf('depositor');

    beforeAll(async () => {
      chain = await LocalChain.open('any');
      await chain.deposit(500n * SOL);
      await chain.deposit(10_000_000_000n, chain.usdc);
      const key = await chain.newKey('honest relayer', 100n * SOL);
      relayer = relayerOf(key);
      await relayer.finish();
      // Its own account for the token it takes fees in is made once.
      await chain.send([createTokenAccount(key.address, key.address, chain.usdc)], key);
    }, 60_000);
    afterAll(() => chain?.close());

    const deposit = (terms: object = {}) =>
      chain.payload({ kind: KIND.deposit, amount: SOL, ...terms });

    describe('a one-time key that holds a token and no SOL', () => {
      const AMOUNT = 5_000_000n;
      const PAID = 200_000n;
      const coin = () => ({ mint: chain.usdc, decimals: 6 });
      let made = 0;
      /** What a deposit takes: it is measured on one that somebody makes with their own SOL. */
      let takes: { tokens: bigint; lamports: bigint };

      beforeAll(async () => {
        const before = [await chain.tokens(depositor.address), await balance(depositor.address)];
        await chain.deposit(AMOUNT, chain.usdc);
        takes = {
          tokens: before[0]! - (await chain.tokens(depositor.address)),
          lamports: before[1]! - (await balance(depositor.address)) - 5_000n,
        };
        expect(takes.tokens).toBeGreaterThanOrEqual(AMOUNT);
      });

      async function arrived(paid = PAID): Promise<Key> {
        const key = keyOf(`one-time key ${made++}`);
        const move = {
          program: TOKEN_PROGRAM,
          accounts: [
            { address: tokenAccountOf(depositor.address, chain.usdc), writable: true },
            { address: tokenAccountOf(key.address, chain.usdc), writable: true },
            { address: depositor.address, signer: true },
          ],
          data: concatBytes([Uint8Array.of(3), littleU64(takes.tokens + paid)]),
        };
        await chain.send(
          [createTokenAccount(depositor.address, key.address, chain.usdc), move],
          depositor,
        );
        return key;
      }

      async function arrival(key: Key, payer: SolanaAddress, paid = PAID, lent = takes.lamports) {
        const payload = await deposit({ mint: chain.usdc, amount: AMOUNT });
        const accounts = transactAccounts(chain.pool, key.address, decodePayload(payload));
        return sponsoredTransaction({
          ...{ secret: key.secret, payer },
          instructions: depositInstructions({
            ...{ key: key.address, payer, fee: paid, token: coin() },
            ...{ held: takes.tokens + paid, lent, spent: takes.lamports },
            deposit: transact(chain.pool, accounts, payload),
          }),
          blockhash: (await chain.rpc.blockhash()).blockhash,
          limits: { units: 1_400_000, loadedBytes: 8 << 20 },
        });
      }

      const sponsored = async (by: SolanaRelayer, transaction: Uint8Array) => {
        const { id } = await by.sponsor(transaction);
        return vi.waitFor(
          () => {
            const job = by.job(id)!;
            expect(job.status).not.toBe('sending');
            return job;
          },
          { timeout: 10_000 },
        );
      };

      it('puts all of it into the pool, and the relayer earns on it', async () => {
        const key = await arrived();
        const [sol, usdc] = [await balance(relayer.address), await chain.tokens(relayer.address)];
        const { queued } = await chain.tree();
        const job = await sponsored(relayer, await arrival(key, relayer.address, PAID, SOL / 100n));
        expect(job.status).toBe('landed');
        expect((await chain.tree()).queued).toBeGreaterThan(queued);
        expect(await isThere(key.address)).toBe(false);
        expect(await isThere(tokenAccountOf(key.address, chain.usdc))).toBe(false);
        expect((await chain.tokens(relayer.address)) - usdc).toBe(PAID);
        const spent = sol - (await balance(relayer.address));
        expect((PAID * USDC_PRICE.lamports) / USDC_PRICE.units).toBeGreaterThan(spent);
      });

      it('is told what it has to pay before anything is sent', async () => {
        const before = await balance(relayer.address);
        const low = await arrival(await arrived(1n), relayer.address, 1n);
        const { details } = await relayer.sponsor(low).then(
          () => expect.unreachable(),
          (error: RelayError) => error,
        );
        const fee = details.requiredFee!;
        expect(fee).toBeGreaterThan(1n);
        expect(await balance(relayer.address)).toBe(before);
        const short = await arrival(await arrived(fee - 1n), relayer.address, fee - 1n);
        await expect(relayer.sponsor(short)).rejects.toMatchObject({ code: 'fee_too_low' });
        const exact = await arrival(await arrived(fee), relayer.address, fee);
        expect((await sponsored(relayer, exact)).status).toBe('landed');
      });

      it('costs the network’s fee alone when it takes the money away at the last moment', async () => {
        const thief = await chain.newKey('thief’s relayer', SOL);
        const key = await arrived();
        const away = {
          program: TOKEN_PROGRAM,
          accounts: [
            { address: tokenAccountOf(key.address, chain.usdc), writable: true },
            { address: tokenAccountOf(depositor.address, chain.usdc), writable: true },
            { address: key.address, signer: true },
          ],
          data: concatBytes([Uint8Array.of(3), littleU64(takes.tokens + PAID)]),
        };
        await chain.send([createTokenAccount(thief.address, thief.address, chain.usdc)], thief);
        const { rpc, failed } = racing(() => chain.send([away], depositor, key));
        const victim = relayerOf(thief, { rpc });
        const before = await balance(thief.address);
        const job = await sponsored(victim, await arrival(key, thief.address));
        expect(job).toMatchObject({ status: 'failed', error: { code: 'simulation_failed' } });
        expect(failed.size).toBe(1);
        expect(await balance(thief.address)).toBe(before);
      });
    });

    describe('deposits it is asked to write down', () => {
      it('cost nothing when the pool would refuse them', async () => {
        const before = await balance(relayer.address);
        const refused = (reason: string) => ({ code: 'simulation_failed', details: { reason } });
        await expect(relayer.prepareDeposit(await deposit({ root: 5n }))).rejects.toMatchObject(
          refused('55'),
        );
        await expect(relayer.prepareDeposit(await deposit({ moorFee: 1n }))).rejects.toMatchObject(
          refused('61'),
        );
        expect(await balance(relayer.address)).toBe(before);
      });

      it('are taken for a token the relayer has none of, and for more SOL than it has', async () => {
        const newcomer = relayerOf(await chain.newKey('relayer without tokens', SOL));
        const inTokens = await deposit({ mint: chain.usdc, amount: 5_000_000_000n });
        await expect(newcomer.prepareDeposit(inTokens)).resolves.toBeDefined();
        await expect(
          newcomer.prepareDeposit(await deposit({ amount: 300n * SOL })),
        ).resolves.toBeDefined();
      });

      it('are refused when the wallet that is to sign has too little', async () => {
        const { address } = await chain.newKey('almost empty wallet', SOL / 2n);
        const nobody = keyOf('wallet without anything').address;
        const before = await balance(relayer.address);
        for (const wallet of [address, nobody]) {
          await expect(
            relayer.prepareDeposit(await deposit(), { depositor: wallet }),
          ).rejects.toMatchObject({ code: 'simulation_failed', details: { reason: 'balance' } });
        }
        expect(await balance(relayer.address)).toBe(before);
        await expect(
          relayer.prepareDeposit(await deposit(), { depositor: depositor.address }),
        ).resolves.toBeDefined();
      });

      it('give their rent back as soon as they go through', async () => {
        // What the tests before left to hash is not part of what this one costs.
        await relayer.finish();
        const payload = await deposit();
        const before = await balance(relayer.address);
        const envelope = await relayer.prepareDeposit(payload);
        const accounts = transactAccounts(chain.pool, depositor.address, decodePayload(payload));
        await chain.send(
          [transactEnvelope(chain.pool, accounts, { ...envelope, payload })],
          depositor,
        );
        expect(before - (await balance(relayer.address))).toBe(PER_TRANSACTION);
        await relayer.finish();
        // Nobody pays it for a deposit: one transaction to write it and the tree's work.
        expect(before - (await balance(relayer.address))).toBeLessThanOrEqual(8n * PER_TRANSACTION);
      });

      it('leave it most of its SOL, and all of it but the fees once they are given up', async () => {
        const victim = relayerOf(await chain.newKey('relayer asked by many', SOL));
        const rent = await chain.rpc.rent(76 + 2_365);
        let prepared = 0;
        for (let i = 0; i < 40; i++) {
          const done = await victim
            .prepareDeposit(await deposit(), {}, `client ${i}`)
            .catch(() => undefined);
          if (done) prepared++;
        }
        expect(prepared).toBeGreaterThan(5);
        const locked = SOL - (await balance(victim.address));
        expect(locked).toBe(BigInt(prepared) * (rent + PER_TRANSACTION));
        expect(locked).toBeLessThan(SOL / 5n + BigInt(prepared) * PER_TRANSACTION);

        clock = 6 * MINUTE;
        await victim.closeOld();
        clock = 0;
        const closings = BigInt(Math.ceil(prepared / 8));
        expect(SOL - (await balance(victim.address))).toBe(
          (BigInt(prepared) + closings) * PER_TRANSACTION,
        );
      });

      it('give their rent back after a restart too', async () => {
        const key = await chain.newKey('relayer that restarts', SOL);
        const first = relayerOf(key);
        const envelopes = [];
        for (let i = 0; i < 5; i++) envelopes.push(await first.prepareDeposit(await deposit()));
        const restarted = relayerOf(key);
        await restarted.closeOld();
        clock = 6 * MINUTE;
        await restarted.closeOld();
        clock = 0;
        const open = await Promise.all(envelopes.map(({ address }) => isThere(address)));
        expect(open.filter(Boolean)).toHaveLength(0);
      });

      it('are not begun with the last SOL, which the tree’s work needs', async () => {
        const envelope = await chain.rpc.rent(76 + 2_365);
        const own = await chain.rpc.rent(0);
        const poor = relayerOf(
          await chain.newKey('poor relayer', envelope + own + PER_TRANSACTION + 5_000n),
        );
        await expect(poor.prepareDeposit(await deposit())).rejects.toMatchObject({
          code: 'insufficient_relayer_balance',
        });
      });
    });

    describe('swaps with a long route', () => {
      const longSwap = async (terms: object = {}) =>
        chain.swapPayload(SOL, 60_000_000n, {
          relayerFee: (await inSol(relayer)).transaction,
          extra: 14,
          ...terms,
        });

      it('are sent while strangers ask for deposits', async () => {
        const victim = relayerOf(await chain.newKey('relayer flooded before a swap', 5n * SOL));
        for (let i = 0; i < 50; i++) {
          await victim.prepareDeposit(await deposit(), {}, `client ${i}`).catch(() => undefined);
        }
        await expect(through(victim, await longSwap())).resolves.toMatchObject({
          status: 'landed',
        });
      });

      it('cost nothing when the pool refuses them', async () => {
        const victim = relayerOf(await chain.newKey('relayer of long routes', 5n * SOL));
        await expect(victim.relay(await longSwap({ root: 5n }))).rejects.toMatchObject({
          code: 'simulation_failed',
          details: { reason: '55' },
        });
        const again = await longSwap();
        const { signature } = await through(relayer, again);
        // This one went through already, and is not paid for a second time.
        expect(await victim.relay(again)).toMatchObject({ status: 'landed', signature });
        expect(await balance(victim.address)).toBe(5n * SOL);
      });

      it('give the rent back at once when only the pool can tell that they fail', async () => {
        const key = await chain.newKey('relayer of a swap that fails', 5n * SOL);
        const victim = relayerOf(key);
        // Moor's fee is wrong, which nothing but the program looks at.
        await victim.relay(await longSwap({ moorFee: 1n })).catch(() => undefined);
        await vi.waitFor(
          async () => expect(5n * SOL - (await balance(key.address))).toBe(2n * PER_TRANSACTION),
          { timeout: 10_000 },
        );
      });
    });

    describe('what it earns', () => {
      const withdrawal = async (terms: object) => ({
        payload: await chain.payload({
          kind: KIND.withdraw,
          recipient: keyOf(`payee ${people++}`).address,
          ...terms,
        }),
        accounts: [],
      });
      const tokens = () => ({ mint: chain.usdc, amount: 5_000_000n });
      const cases: [
        string,
        (inSol: SolanaFees, inUsdc: SolanaFees) => Promise<SolanaRelayRequest>,
      ][] = [
        [
          'a send',
          async ({ transaction }) => ({
            payload: await chain.payload({ kind: KIND.send, relayerFee: transaction }),
            accounts: [],
          }),
        ],
        [
          'a withdrawal of SOL',
          ({ transaction }) => withdrawal({ amount: SOL, relayerFee: transaction }),
        ],
        [
          'one that pays out of the amount',
          ({ transaction }) => withdrawal({ amount: SOL, feeFromAmount: transaction }),
        ],
        [
          'a withdrawal of a token to a wallet that has no account for it',
          ({ transaction, tokenAccount }) =>
            withdrawal({ ...tokens(), relayerFee: transaction + tokenAccount }),
        ],
        [
          'the same, paid in the token',
          (_, { transaction, tokenAccount }) =>
            withdrawal({ ...tokens(), feeFromAmount: transaction + tokenAccount }),
        ],
        [
          'a withdrawal of a token to a wallet that has one',
          ({ transaction }) =>
            withdrawal({ ...tokens(), recipient: depositor.address, relayerFee: transaction }),
        ],
        [
          'a swap',
          ({ transaction }) => chain.swapPayload(SOL, 60_000_000n, { relayerFee: transaction }),
        ],
        [
          'a swap with a route so long that it needs an envelope',
          ({ transaction }) =>
            chain.swapPayload(SOL, 60_000_000n, { relayerFee: transaction, extra: 14 }),
        ],
      ];
      let people = 0;

      beforeAll(async () => {
        // Its own account for the token it takes fees in is made once.
        const key = keyOf('honest relayer');
        await chain.send([createTokenAccount(key.address, key.address, chain.usdc)], key);
      });

      it.each(cases)('is more than %s costs it', async (_, make) => {
        const held = async () => {
          const usdc = await chain.tokens(relayer.address);
          return (await balance(relayer.address)) + (usdc * USDC_PRICE.lamports) / USDC_PRICE.units;
        };
        const before = await held();
        const request = await make(
          (await relayer.fees(zeroAddress))!,
          (await relayer.fees(chain.usdc))!,
        );
        expect(await through(relayer, request)).toMatchObject({ status: 'landed' });
        expect((await held()) - before).toBeGreaterThan(0n);
      });

      it('is nothing at all from a token it does not take', async () => {
        const mint = await chain.newToken('worthless token', 1_000_000n);
        const { transaction, tokenAccount } = await inSol(relayer);
        const terms = { mint, amount: 1_000n, relayerFee: transaction + tokenAccount };
        const before = await balance(relayer.address);
        await expect(
          relayer.relay(await withdrawal({ ...terms, feeFromAmount: 1n })),
        ).rejects.toMatchObject({ details: { reason: 'fee_token' } });
        expect(await balance(relayer.address)).toBe(before);
        await through(relayer, await withdrawal(terms));
        expect(await balance(relayer.address)).toBeGreaterThan(before);
      });
    });

    it('does not pay tokens into an account that was given away', async () => {
      const victim = await chain.newKey('victim', SOL);
      const thief = keyOf('thief of accounts').address;
      const theirs = tokenAccountOf(victim.address, chain.usdc);
      await chain.send(
        [
          createTokenAccount(victim.address, victim.address, chain.usdc),
          {
            // `SetAuthority`: who owns the account, from now on somebody else.
            program: TOKEN_PROGRAM,
            accounts: [
              { address: theirs, writable: true },
              { address: victim.address, signer: true },
            ],
            data: concatBytes([Uint8Array.of(6, 2, 1), keyBytes(thief)]),
          },
        ],
        victim,
      );
      const payload = await chain.payload({
        kind: KIND.withdraw,
        mint: chain.usdc,
        amount: 5_000_000n,
        recipient: victim.address,
        relayerFee: (await inSol(relayer)).transaction,
      });
      await expect(relayer.relay({ payload, accounts: [] })).rejects.toMatchObject({
        code: 'simulation_failed',
        details: { reason: 'token_account' },
      });
      expect(await chain.tokens(victim.address)).toBe(0n);
    });

    describe('payments', () => {
      let someone: SolanaAddress;
      let people = 0;
      const withdrawal = async (terms: object = {}) => {
        someone = keyOf(`person ${people++}`).address;
        const relayerFee = (await inSol(relayer)).transaction;
        return chain.payload({
          kind: KIND.withdraw,
          amount: SOL,
          recipient: someone,
          relayerFee,
          ...terms,
        });
      };
      const spentRecord = (payload: Uint8Array) =>
        isThere(chain.pool.spent(decodePayload(payload).nullifiers[0]!));

      it('cost nothing when their trial fails', async () => {
        const before = await balance(relayer.address);
        const refuse = async (terms: object, reason: string) =>
          expect(
            relayer.relay({ payload: await withdrawal(terms), accounts: [] }),
          ).rejects.toMatchObject({ code: 'simulation_failed', details: { reason } });
        await refuse({ root: 5n }, '55');
        await refuse({ relayerFee: 10n * SOL }, '52');
        await refuse({ moorFee: 1n }, '61');
        await refuse({ amount: 100_000n * SOL }, '70');
        // Less than an empty account needs.
        await refuse({ amount: 1_000n }, 'rent');
        expect(await balance(relayer.address)).toBe(before);
      });

      it('leave a deadline its slow clock missed to the program', async () => {
        const slow = relayerOf(keyOf('honest relayer'), { now: () => Date.now() - 60 * MINUTE });
        const deadline = BigInt(Math.floor(Date.now() / 1000) - 30);
        await expect(
          slow.relay({ payload: await withdrawal({ deadline }), accounts: [] }),
        ).rejects.toMatchObject({ details: { reason: '54' } });
      });

      it('that were sent before a restart are known after it, and cost nothing more', async () => {
        const key = keyOf('honest relayer');
        const payload = await withdrawal();
        const { signature } = await relayer.relay({ payload, accounts: [] });
        // The process ends here, with the answer still on its way.
        const restarted = relayerOf(key);
        await vi.waitFor(async () => expect(await spentRecord(payload)).toBe(true));
        await relayer.finish();
        const before = await balance(key.address);
        expect(await restarted.relay({ payload, accounts: [] })).toMatchObject({
          status: 'landed',
          signature,
        });
        expect(await balance(key.address)).toBe(before);
        expect(await balance(someone)).toBe(SOL);
      });

      // The program as it ships refuses a stranger that sends a payment naming this relayer (solana-honesty.test.ts). The
      // next tests ask what it would cost if somebody could.
      it('have landed when a stranger was faster, for one lost fee', async () => {
        const rival = await chain.newKey('faster relayer', 10n * SOL);
        const payload = await withdrawal();
        const theirs: string[] = [];
        const { rpc, failed } = racing(async () => {
          if (theirs.length > 0) return;
          const accounts = transactAccounts(chain.pool, rival.address, decodePayload(payload));
          theirs.push(
            (await chain.send([transact(chain.pool, accounts, payload)], rival)).signature,
          );
        });
        const slower = relayerOf(keyOf('honest relayer'), { rpc });
        const job = await through(slower, { payload, accounts: [] });
        expect(job).toMatchObject({ status: 'landed', signature: theirs[0] });
        expect(await balance(someone)).toBe(SOL);
        expect(failed.size).toBe(1);
        // Asked once more, by somebody who did not get the answer.
        expect((await slower.relay({ payload, accounts: [] })).id).toBe(job.id);
        expect(failed.size).toBe(1);
      });

      it('are not paid for again and again when somebody makes each of them fail', async () => {
        const trickster = await chain.newKey('recipient that empties itself', SOL);
        const other = keyOf('second pocket');
        // Too little for an empty account, so it only arrives while the recipient holds something already.
        const payload = await withdrawal({ amount: 1_000n, recipient: trickster.address });
        const { rpc, failed } = racing(async () => {
          const all = (await balance(trickster.address)) - 5_000n;
          await chain.send([transferSol(trickster.address, other.address, all)], trickster);
        });
        const victim = relayerOf(keyOf('honest relayer'), { rpc });
        for (let i = 0; i < 10; i++) {
          await through(victim, { payload, accounts: [] }).catch(() => undefined);
          const back = await balance(other.address);
          if (back > 5_000n) {
            await chain.send([transferSol(other.address, trickster.address, back - 5_000n)], other);
          }
        }
        expect(await spentRecord(payload)).toBe(false);
        expect(failed.size).toBe(3);
      });

      it('lose a stranger’s race for their fee and nothing of the person’s', async () => {
        const thief = await chain.newKey('thief', 10n * SOL);
        const fee = (await inSol(relayer)).transaction;
        const request = await chain.swapPayload(SOL, 60_000_000n, { relayerFee: fee, extra: 14 });
        const thiefHad = await balance(thief.address);
        const key = await chain.newKey('relayer that is robbed', 5n * SOL);
        const read = decodePayload(request.payload);
        let theirs: string | undefined;
        const { rpc } = racing(async () => {
          if (theirs) return;
          // Everything it needs is public the moment the envelope is there.
          const { route, mintOut } = read.swap!;
          const accounts = swapAccounts(chain.pool, thief.address, read, {
            mintOut,
            program: route.program,
            accounts: request.accounts,
          });
          const envelope = { address: written!, writer: key.address, payload: request.payload };
          const run = transactEnvelope(chain.pool, accounts, envelope, true);
          theirs = (await chain.send([run], thief)).signature;
        });
        let written: SolanaAddress | undefined;
        const watching = {
          ...rpc,
          send: (transaction: Uint8Array) => {
            // The writer, the pool, the envelope and two programs: only one of them is new.
            const known = [
              key.address,
              chain.pool.ref.pool,
              chain.pool.ref.program,
              SYSTEM_PROGRAM,
            ];
            written ??= accountKeys(transaction).find((a) => !known.includes(a));
            return rpc.send(transaction);
          },
        };
        const robbed = relayerOf(key, { rpc: watching });
        const job = await through(robbed, request);
        expect(job).toMatchObject({ status: 'landed', signature: theirs });
        expect((await balance(thief.address)) - thiefHad).toBeGreaterThan(0n);
        expect(await spentRecord(request.payload)).toBe(true);
      });
    });

    it('cannot be emptied by asking for deposits and trying to stop it in turn', async () => {
      const { address } = keyOf('relayer');
      const had = await balance(address);
      const service = await startRelayer({
        SOLANA_RPC_URL: chain.url,
        MOOR_SOLANA_PROGRAM: toBase58(chain.pool.ref.program),
        MOOR_SOLANA_POOL: toBase58(chain.pool.ref.pool),
        SOLANA_KEY_FILE: chain.relayerKeyFile,
      });
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 15; i++) {
          await fetch(`${service.url}/v1/solana/deposit`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ payload: bytesToHex(await deposit({ root: 5n })) }),
          });
        }
        await fetch(`${service.url}//`).catch(() => undefined);
        expect(service.running).toBe(true);
      }
      await service.stop();
      expect(await balance(address)).toBe(had);
    });

    it('hands a wallet the pool’s history, which is right, and has it at once after a restart', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'moor-relayer-test-'));
      const start = () =>
        startRelayer({
          SOLANA_RPC_URL: chain.url,
          MOOR_SOLANA_PROGRAM: toBase58(chain.pool.ref.program),
          MOOR_SOLANA_POOL: toBase58(chain.pool.ref.pool),
          SOLANA_KEY_FILE: chain.relayerKeyFile,
          SOLANA_HISTORY_FILE: join(folder, 'history.jsonl'),
        });
      const { queued } = await chain.tree();
      const told = async (url: string) => {
        const answer = await fetch(`${url}/v1/solana/history?from=0`);
        return (await answer.json()) as ReturnType<History['page']>;
      };
      const inFull = (url: string) =>
        vi.waitFor(
          async () => {
            const page = await told(url);
            expect(page.records.at(-1)!.leaf).toBeGreaterThanOrEqual(Number(queued) - 10);
            return page;
          },
          { timeout: 20_000, interval: 100 },
        );
      const service = await start();
      const page = await inFull(service.url);
      await service.stop();

      const transaction = vi.fn((signature: string) => chain.rpc.transaction(signature));
      const wallet = solanaSource({ ...chain.rpc, transaction }, chain.pool, {
        ...{ chain: solanaChain(104), domain: chain.state.domain },
        kept: () =>
          Promise.resolve(
            page.records.map((r) => ({
              ...r,
              data: Uint8Array.from(Buffer.from(r.data, 'base64')),
            })),
          ),
      });
      expect((await wallet.refresh()).queued).toBe(queued);
      expect(wallet.transactions()).toHaveLength(page.records.length);
      expect(transaction).not.toHaveBeenCalled();

      const again = await start();
      expect(await inFull(again.url)).toEqual(page);
      await again.stop();
      rmSync(folder, { recursive: true, force: true });
    });
  },
);
