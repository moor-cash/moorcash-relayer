import {
  ASSOCIATED_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  tokenAccountOf,
} from '@moor/shielded/solana';
import type { ReadMessage, SolanaAddress } from '@moor/shielded/solana';

import { RelayError } from '../relayer';
import { SIGNATURE_LAMPORTS } from './sender';

/** What a transaction costs its payer and brings it, whatever else happens in the block it lands in. */
export interface Books {
  /** Signatures and the place in the block, which are paid for a failed transaction too. */
  fees: bigint;
  lent: bigint;
  givenBack: bigint;
  /** Token accounts paid for, less those closed in the payer's favour. */
  accounts: bigint;
  /** By token, what the payer's own account gets. */
  paid: ReadonlyMap<SolanaAddress, { amount: bigint; program: SolanaAddress }>;
}

const SYSTEM = { transfer: 2 } as const;
const TOKEN = { close: 9, transferChecked: 12 } as const;
const ASSOCIATED = { create: 0, createIfMissing: 1 } as const;
const isToken = (program: SolanaAddress) =>
  program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM;

const touches = () =>
  new RelayError('unsupported_transaction', 'the relayer signs for nothing but what it pays', {
    reason: 'touches_relayer',
  });
const strange = () =>
  new RelayError('unsupported_transaction', 'it calls a program that no crossing needs', {
    reason: 'program',
  });

const numberAt = (data: Uint8Array, at: number, bytes: number): bigint => {
  let value = 0n;
  for (let i = bytes - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[at + i] ?? 0);
  return value;
};

/**
 * Keeps the payer's books of a transaction by its own instructions alone. The payer's signature counts in every
 * instruction that names it, and whatever program gets it can spend with it. So it may be named in four places, where
 * Solana's own programs do a known thing with it: as who pays for a token account, as whose account that is, in a
 * transfer of SOL, and as who gets the SOL of a closed account.
 *
 * A trial would show the same numbers, but between it and the block somebody can close an account the payer then makes
 * again. Here every account counts as one that has to be made.
 *
 * Besides Solana's own programs only the `known` ones may be called. Some charge the payer for what they are asked: the
 * network's signature checks cost it as much for each signature as a signature of its own.
 */
export function booksOf(
  { instructions, limits, signers }: ReadMessage,
  known: ReadonlySet<SolanaAddress>,
): Books {
  const payer = signers[0]!;
  const books = { lent: 0n, givenBack: 0n, accounts: 0n };
  const paid = new Map<SolanaAddress, { amount: bigint; program: SolanaAddress }>();
  for (const { program, accounts, data } of instructions) {
    const named = accounts.flatMap(({ address }, at) => (address === payer ? [at] : []));
    const only = (...places: number[]) => {
      if (named.some((at) => !places.includes(at))) throw touches();
    };
    if (program === SYSTEM_PROGRAM) {
      // Also keeps out a nonce, with which the transaction could be held back and sent whenever it suits somebody.
      if (numberAt(data, 0, 4) !== BigInt(SYSTEM.transfer)) throw touches();
      only(0, 1);
      const amount = numberAt(data, 4, 8);
      if (named.includes(0)) books.lent += amount;
      if (named.includes(1)) books.givenBack += amount;
    } else if (program === ASSOCIATED_TOKEN_PROGRAM) {
      const kind = data[0] ?? ASSOCIATED.create;
      if (kind !== ASSOCIATED.create && kind !== ASSOCIATED.createIfMissing) only();
      only(0, 2);
      if (!named.includes(0)) continue;
      // An account of the newer token program can be larger, and one of a made-up program as large as it likes.
      if (accounts[5]?.address !== TOKEN_PROGRAM) throw touches();
      books.accounts += 1n;
    } else if (isToken(program) && data[0] === TOKEN.close) {
      only(1);
      if (named.includes(1)) books.accounts -= 1n;
    } else {
      only();
      if (!isToken(program)) {
        if (!known.has(program)) throw strange();
        continue;
      }
      if (data[0] !== TOKEN.transferChecked) continue;
      const mint = accounts[1]?.address;
      if (!mint || accounts[2]?.address !== tokenAccountOf(payer, mint, program)) continue;
      paid.set(mint, { amount: (paid.get(mint)?.amount ?? 0n) + numberAt(data, 1, 8), program });
    }
  }
  const fees = SIGNATURE_LAMPORTS * BigInt(signers.length) + (limits.priorityFee ?? 0n);
  return { fees, ...books, paid };
}
