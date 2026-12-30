import { moorPoolAbi, moorRelayFeesAbi } from '@moor/contracts';
import { numberToHex, parseEventLogs } from 'viem';
import type { Address, Hex, Log, PublicClient } from 'viem';

import type { Entry, Transaction } from './format';

/** A log as a node tells it. */
export interface PoolLog {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: Hex;
  logIndex: Hex;
  transactionHash: Hex;
}

export interface Source {
  pool: Address;
  /** Where withdrawals to a one-time address are paid out from. */
  forwarder: Address;
}

const EVENTS = [...moorPoolAbi, ...moorRelayFeesAbi];
const isAt = (address: Address, log: { address: Address }) =>
  log.address.toLowerCase() === address.toLowerCase();

/** The pool's transactions and the payouts in whole blocks of logs, in order. */
export function entriesOf(logs: readonly PoolLog[], { pool, forwarder }: Source): Entry[] {
  const entries: Entry[] = [];
  let nullifiers: Hex[] = [];
  let open: Transaction | undefined;
  const close = () => {
    if (open && open.outputs.length < 5) throw new Error('a transaction lacks outputs');
    open = undefined;
  };
  for (const log of parseEventLogs({ abi: EVENTS, logs: logs as unknown as Log[] })) {
    const block = BigInt(log.blockNumber);
    if (isAt(forwarder, log)) {
      if (log.eventName !== 'Released' && log.eventName !== 'Claimed') continue;
      close();
      entries.push({ block, paidOut: log.args.account });
    } else if (!isAt(pool, log)) {
      continue;
    } else if (log.eventName === 'NullifierSpent') {
      close();
      nullifiers.push(numberToHex(log.args.nullifier, { size: 32 }));
    } else if (log.eventName === 'NoteCommitted' || log.eventName === 'SurplusNoteCommitted') {
      if (open === undefined) {
        if (nullifiers.length !== 3) throw new Error('a transaction lacks nullifiers');
        const firstLeaf = Number(log.args.leafIndex);
        open = { block, nullifiers, firstLeaf, outputs: [] };
        entries.push(open);
        nullifiers = [];
      }
      const { commitment } = log.args;
      const ciphertext = Buffer.from(log.args.ciphertext.slice(2), 'hex');
      open.outputs.push(
        log.eventName === 'NoteCommitted'
          ? { commitment, ciphertext }
          : { commitment, known: [log.args.value, log.args.assetId], ciphertext },
      );
    }
  }
  close();
  if (nullifiers.length > 0) throw new Error('the log ends inside a transaction');
  return entries;
}

/**
 * The logs of these blocks, asked for in two ways that have to give the same: a node behind a gateway can leave some out
 * without a word, and for a payout nothing later would tell.
 */
export async function readLogs(
  client: PublicClient,
  { pool, forwarder }: Source,
  from: bigint,
  to: bigint,
): Promise<PoolLog[]> {
  const ask = async (address: Address | Address[]) => {
    const range = { fromBlock: numberToHex(from), toBlock: numberToHex(to) };
    const logs = await client.request({ method: 'eth_getLogs', params: [{ address, ...range }] });
    return (logs as PoolLog[]).sort(byPlace);
  };
  const each = [...(await ask(pool)), ...(await ask(forwarder))].sort(byPlace);
  const both = await ask([pool, forwarder]);
  if (JSON.stringify(each.map(wordsOf)) !== JSON.stringify(both.map(wordsOf)))
    throw new TwoAnswersError('the node gave two answers about the same blocks');
  return both;
}

export class TwoAnswersError extends Error {}

const wordsOf = ({ blockNumber, logIndex, address, topics, data }: PoolLog) =>
  [Number(blockNumber), Number(logIndex), address, ...topics, data].join().toLowerCase();

export const byPlace = (a: PoolLog, b: PoolLog): number =>
  Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
