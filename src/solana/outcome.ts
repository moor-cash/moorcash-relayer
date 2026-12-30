import { EVENT_TAG, SolanaNodeError, decodeRecord } from '@moor/shielded/solana';
import type { DecodedPayload, PoolAccounts, SolanaRpc } from '@moor/shielded/solana';

import { ownedBy } from './envelopes';

/** `spent` is a payment whose notes went into another one: it can never land any more. */
export type Outcome =
  { status: 'landed'; signature: string; slot: number } | { status: 'spent' | 'unspent' };

/** Transactions looked at for the one that spent a note. It is the first that worked, unless a node leaves some out. */
const LOOKED_AT = 3;

/**
 * What became of a payment, whoever sent it: a payload names no relayer, so anybody who sees one can run it. Throws when
 * the nodes do not say, which is not the same as `unspent`.
 */
export async function outcomeOf(
  rpc: SolanaRpc,
  pool: PoolAccounts,
  payload: DecodedPayload,
): Promise<Outcome> {
  const { program } = pool.ref;
  const records = payload.nullifiers.map((n) => pool.spent(n));
  const spent = (await ownedBy(rpc, program, records)).indexOf(true);
  if (spent < 0) return { status: 'unspent' };

  // The newest come first. Later ones name the record as well, and nearly all of those have failed.
  const worked = (await rpc.signatures(records[spent]!)).filter(({ err }) => err === null);
  for (const { signature } of worked.reverse().slice(0, LOOKED_AT)) {
    const transaction = await rpc.transaction(signature);
    const record = transaction?.inner
      .filter((call) => call.program === program && call.data[0] === EVENT_TAG)
      .map(({ data }) => decodeRecord(data))
      .find(({ nullifiers }) => nullifiers.includes(payload.nullifiers[spent]!));
    if (!transaction || !record) continue;
    const same =
      payload.nullifiers.every((n, i) => record.nullifiers[i] === n) &&
      // A swap that brings more than its least makes one note more.
      payload.commitments.every((c, i) => record.commitments[i] === c);
    return same ? { status: 'landed', signature, slot: transaction.slot } : { status: 'spent' };
  }
  throw new SolanaNodeError('no node shows what spent these notes');
}
