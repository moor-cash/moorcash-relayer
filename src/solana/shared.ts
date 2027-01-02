import { SolanaNodeError } from '@moor/shielded/solana';
import type { SolanaRpc } from '@moor/shielded/solana';

/** The most signatures a node tells the end of in one answer. */
const STATUSES_AT_ONCE = 256;
/** While one such question is open, the next waits this long for others to join it. */
const GATHER_MS = 50;

type Status = Awaited<ReturnType<SolanaRpc['statuses']>>[number];

export interface SharedRpc extends SolanaRpc {
  /** How many questions no node has answered so far. */
  turnedAway: () => number;
}

/** The same node for many payments at once: what all of them ask is asked once. */
export function shareQuestions(rpc: SolanaRpc): SharedRpc {
  let turnedAway = 0;
  const counted = <T>(answer: Promise<T>): Promise<T> =>
    answer.catch((error: unknown) => {
      if (error instanceof SolanaNodeError) turnedAway++;
      throw error;
    });

  /** Whoever asks while an answer is on its way gets that one. */
  const together = <T>(ask: () => Promise<T>) => {
    let asking: Promise<T> | undefined;
    return () => (asking ??= counted(ask()).finally(() => (asking = undefined)));
  };

  let open = 0;
  let gathered: { signature: string; tell: (answer: Promise<Status>) => void }[] = [];
  const askGathered = () => {
    const all = gathered;
    gathered = [];
    for (let from = 0; from < all.length; from += STATUSES_AT_ONCE) {
      const some = all.slice(from, from + STATUSES_AT_ONCE);
      const answer = counted(rpc.statuses(some.map(({ signature }) => signature)));
      open++;
      const close = () => void open--;
      answer.then(close, close);
      some.forEach(({ tell }, i) => tell(answer.then((statuses) => statuses[i] ?? null)));
    }
  };
  const statusOf = (signature: string) =>
    new Promise<Status>((tell) => {
      gathered.push({ signature, tell });
      if (gathered.length > 1) return;
      if (open > 0) setTimeout(askGathered, GATHER_MS);
      else setImmediate(askGathered);
    });

  return {
    call: <T>(method: string, params: readonly unknown[]) => counted(rpc.call<T>(method, params)),
    slot: () => counted(rpc.slot()),
    blockhash: together(() => rpc.blockhash()),
    blockHeight: together(() => rpc.blockHeight()),
    genesisHash: () => counted(rpc.genesisHash()),
    balance: (address) => counted(rpc.balance(address)),
    account: (address, slice) => counted(rpc.account(address, slice)),
    accounts: (addresses) => counted(rpc.accounts(addresses)),
    rent: (bytes) => counted(rpc.rent(bytes)),
    tokenBalances: (owner, program) => counted(rpc.tokenBalances(owner, program)),
    signatures: (address, options) => counted(rpc.signatures(address, options)),
    transaction: (signature) => counted(rpc.transaction(signature)),
    send: (transaction) => counted(rpc.send(transaction)),
    statuses: (signatures) => Promise.all(signatures.map(statusOf)),
    onSpare: () => rpc.onSpare(),
    turnedAway: () => turnedAway,
  };
}
