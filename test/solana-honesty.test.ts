import {
  KIND,
  createTokenAccount,
  decodePayload,
  keyBytes,
  legacyMessage,
  sendAndConfirm,
  signedTransaction,
  solanaAddress,
  swapAccounts,
  transact,
  transactAccounts,
  transactEnvelope,
  writeEnvelope,
} from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { hexToBytes, zeroAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log';
import { proofCheck } from '../src/solana/proof';
import { SolanaRelayer } from '../src/solana/relayer';
import { LocalChain, SOL, hasLocalChain } from './solana-chain';
import { keyOf, littleU64 } from './solana-node';
import type { Key } from './solana-node';

/** Offsets in a payload. */
const AT = { commitment: 320, recipient: 512, relayerFee: 585, feeFromAmount: 617, minOut: 2_397 };
const ROUTE_FROM = 24;
const NAMES = [
  '01-deposit-sol',
  '02-deposit-sol-small',
  '03-send-sol-own-fee',
  '04-withdraw-sol-fee-lane',
  '05-deposit-usdc',
  '06-withdraw-usdc-fee-from-amount',
  '07-send-usdc-fee-lane',
  '08-withdraw-usdc-refund',
  '09-swap-sol-usdc',
  '10-swap-usdc-sol',
  '11-swap-exact',
];

/** Real proofs on the program as it ships: the relayer sends them as they are, and could not send them otherwise. */
describe.skipIf(!hasLocalChain)('real payments', { timeout: 120_000 }, () => {
  let chain: LocalChain;
  let relayer: SolanaRelayer;
  let thief: Key;
  const key = keyOf('relayer');
  const depositor = keyOf('depositor');

  beforeAll(async () => {
    chain = await LocalChain.open('checked');
    thief = await chain.newKey('thief', SOL);
    relayer = new SolanaRelayer({
      // These were proved with fees from when nothing had been measured yet.
      rpc: { ...chain.rpc, rent: () => Promise.resolve(0n) },
      pool: chain.pool,
      secret: key.secret,
      price: (mint) =>
        Promise.resolve(mint === chain.usdc ? { lamports: 9n, units: 1n } : undefined),
      checkProof: proofCheck(chain.state),
      marginBps: 0n,
      priorityFee: 0n,
      minBalance: 0n,
      log: createLogger('error', () => undefined),
    });
  }, 60_000);
  afterAll(() => chain?.close());

  const routeOf = (name: string) =>
    chain
      .fixture(name)
      .accounts.slice(ROUTE_FROM)
      .map(({ address, writable }) => ({ address: solanaAddress(address), writable }));

  /** The deposit goes through as the wallet signed it, whatever the relayer puts into the envelope meanwhile. */
  async function deposit(payload: Uint8Array) {
    const envelope = await relayer.prepareDeposit(payload, { depositor: depositor.address });
    const { blockhash, lastValidBlockHeight } = await chain.rpc.blockhash();
    const accounts = transactAccounts(chain.pool, depositor.address, decodePayload(payload));
    const message = legacyMessage({
      payer: depositor.address,
      blockhash,
      limits: { units: 700_000, loadedBytes: 8 << 20 },
      instructions: [transactEnvelope(chain.pool, accounts, { ...envelope, payload })],
    });
    const signed = signedTransaction(message, [ed25519.sign(message, depositor.secret)]);
    const { nonce, writer } = envelope;
    const put = (bytes: Uint8Array) => {
      const part = { writer, nonce, totalLength: bytes.length, offset: 0, bytes };
      return chain.send([writeEnvelope(chain.pool, part)], key);
    };
    await put(payload.slice().fill(1, AT.commitment, AT.commitment + 32));
    await expect(sendAndConfirm(chain.rpc, signed, lastValidBlockHeight)).rejects.toMatchObject({
      data: { err: { InstructionError: [expect.any(Number), { Custom: 83 }] } },
    });
    await put(payload);
    await sendAndConfirm(chain.rpc, signed, lastValidBlockHeight);
    await relayer.finish();
  }

  /** A payment as `sender` would send it: with its own key, and the accounts the terms ask for. */
  function sending(name: string, payload: Uint8Array, sender: Key) {
    const read = decodePayload(payload);
    const { swap } = read;
    const accounts = swap
      ? swapAccounts(chain.pool, sender.address, read, {
          mintOut: swap.mintOut,
          program: swap.route.program,
          accounts: routeOf(name).map((a, i) => ({ ...a, ...swap.route.flags[i]! })),
        })
      : transactAccounts(chain.pool, sender.address, read);
    const before =
      read.kind === KIND.withdraw && read.mint !== zeroAddress
        ? [createTokenAccount(sender.address, read.recipient, read.mint)]
        : [];
    const payment = transact(chain.pool, accounts, payload, swap !== undefined);
    return { at: before.length, sent: chain.send([...before, payment], sender) };
  }

  /** What a relayer gets that changes the terms and sends them itself. */
  async function cheat(
    name: string,
    original: Uint8Array,
    change: (payload: Uint8Array) => void,
    reason = 66,
  ) {
    const payload = original.slice();
    change(payload);
    const { at, sent } = sending(name, payload, key);
    await expect(sent, `${name}, changed`).rejects.toMatchObject({
      data: { err: { InstructionError: [at, { Custom: reason }] } },
    });
  }

  async function pay(name: string, payload: Uint8Array) {
    const { kind, recipient, amount, feeFromAmount, mint, bound } = decodePayload(payload);
    const set = (offset: number, bytes: Uint8Array) => (p: Uint8Array) => p.set(bytes, offset);
    await cheat(name, payload, set(AT.relayerFee, littleU64(90_000_000n)));
    if (kind !== KIND.send) {
      // More than all of it is refused before anybody looks at the proof.
      const reason = feeFromAmount === amount ? 63 : 66;
      await cheat(name, payload, set(AT.feeFromAmount, littleU64(feeFromAmount + 1n)), reason);
    }
    if (recipient !== zeroAddress) {
      await cheat(name, payload, set(AT.recipient, keyBytes(thief.address)));
    }
    if (kind === KIND.swap) await cheat(name, payload, set(AT.minOut, littleU64(1n)));
    await cheat(name, payload, set(AT.commitment, new Uint8Array(32).fill(1)));

    const had = await chain.rpc.balance(recipient);
    const accounts = kind === KIND.swap ? routeOf(name) : [];
    if (bound) {
      const { at, sent } = sending(name, payload, thief);
      await expect(sent, `${name}, sent by a stranger`).rejects.toMatchObject({
        data: { err: { InstructionError: [at, { Custom: 66 }] } },
      });
      const { id } = await relayer.relay({ payload, accounts });
      const job = await vi.waitFor(
        () => {
          const now = relayer.job(id)!;
          expect(now.status).not.toBe('sending');
          return now;
        },
        { timeout: 10_000 },
      );
      expect(job, name).toMatchObject({ status: 'landed' });
    } else {
      // Whoever sends this one first is paid, so the relayer leaves it alone, and it goes in from outside.
      await expect(relayer.relay({ payload, accounts }), name).rejects.toMatchObject({
        code: 'bad_request',
      });
      await sending(name, payload, key).sent;
    }
    await relayer.finish();
    if (recipient !== zeroAddress && mint === zeroAddress) {
      expect((await chain.rpc.balance(recipient)) - had).toBe(amount);
    }
  }

  it('go through as they are, or not at all', async () => {
    for (const name of NAMES) {
      const payload = hexToBytes(chain.fixture(name).payload);
      if (decodePayload(payload).kind === KIND.deposit) await deposit(payload);
      else await pay(name, payload);
    }
    expect(await chain.rpc.balance(thief.address)).toBe(SOL);
    expect(await chain.tokens(thief.address)).toBe(0n);
  });
});
