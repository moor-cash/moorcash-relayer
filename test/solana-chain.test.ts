import {
  KIND,
  createTokenAccount,
  decodePayload,
  toBase58,
  transactAccounts,
  transactEnvelope,
} from '@moor/shielded/solana';
import type { SolanaAddress } from '@moor/shielded/solana';
import { bytesToHex, zeroAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { SolanaRelayer } from '../src/solana/relayer';
import type { SolanaRelayRequest, SolanaRelayerOptions } from '../src/solana/relayer';
import { LocalChain, SOL, hasLocalChain } from './solana-chain';
import { keyOf, startRelayer } from './solana-node';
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
        await through(relayer, again);
        await expect(victim.relay(again)).rejects.toMatchObject({ details: { reason: '67' } });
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
  },
);
