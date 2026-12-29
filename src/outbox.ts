import { TransactionNotFoundError, keccak256 } from 'viem';
import type { Hex, PublicClient, TransactionSerializableEIP1559 } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { isEndpointFailure, mayHaveActed } from './rpc';

/** How long a node may take to count a transaction it has just taken in. */
const COUNTED_WITHIN_MS = 10_000;
/** Transactions in a row take the next number without asking the node, which is asked again after this long. */
const COUNT_AGAIN_MS = 2_000;
/** A number is given to another transaction once the one that had it could not be handed in for this long. */
const GIVEN_UP_MS = 60_000;
/** When a transaction whose receipt is awaited is handed in again, each pause counted from the one before. */
const HAND_IN_AGAIN_MS = [2_000, 4_000, 8_000, 16_000, 32_000];

export type Unnumbered = Omit<TransactionSerializableEIP1559, 'nonce'>;

interface Sent {
  hash: Hex;
  signed: Hex;
  first: number;
  /** When a node last took it in. */
  at: number;
  /** False while no node has said that it has the transaction. */
  sure: boolean;
}

/**
 * Numbers the transactions of one wallet and hands them to the node. A number whose transaction got lost holds up every
 * later one, so what was sent is kept until the node counts it, and is handed in again when it does not.
 */
export class Outbox {
  private readonly sent = new Map<number, Sent>();
  private next = 0;
  private countedAt = -Infinity;

  constructor(
    private readonly client: PublicClient,
    private readonly account: PrivateKeyAccount,
  ) {}

  /** Returns the hash of `tx` once it is, or may be, on its way. Callers take turns. */
  async send(tx: Unnumbered): Promise<Hex> {
    const inARow = Date.now() - this.countedAt < COUNT_AGAIN_MS;
    const nonce = inARow ? this.next : await this.count();
    try {
      return await this.sendAs(nonce, tx);
    } catch (error) {
      if (!inARow) throw error;
      // Refused, and perhaps only for its number: the wallet can have sent something from elsewhere.
      const counted = await this.count();
      if (counted === nonce) throw error;
      return this.sendAs(counted, tx);
    }
  }

  /** Hands a transaction in again now and then, until the returned function is called. */
  follow(hash: Hex): () => void {
    const one = [...this.sent.values()].find((s) => s.hash === hash);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = !one;
    const wait = (turn: number) => {
      const pause = HAND_IN_AGAIN_MS[turn];
      if (done || pause === undefined) return;
      timer = setTimeout(() => {
        void this.handIn(one!)
          .catch(() => undefined)
          .then(() => wait(turn + 1));
      }, pause);
    };
    wait(0);
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }

  private async sendAs(nonce: number, tx: Unnumbered): Promise<Hex> {
    const signed = await this.account.signTransaction({ ...tx, nonce });
    const hash = keccak256(signed);
    let sure = true;
    try {
      await this.client.sendRawTransaction({ serializedTransaction: signed });
    } catch (error) {
      // A node can take a transaction in and lose the answer.
      const known = mayHaveActed(error) ? undefined : await this.isKnown(hash);
      if (known === false) throw error;
      sure = known === true;
    }
    const now = Date.now();
    this.sent.set(nonce, { hash, signed, first: now, at: now, sure });
    this.next = this.afterAll();
    if (!sure) this.countedAt = -Infinity;
    return hash;
  }

  /** The number of the next transaction, by the node's count and by what it may not have counted yet. */
  private async count(): Promise<number> {
    const counted = await this.client.getTransactionCount({
      address: this.account.address,
      blockTag: 'pending',
    });
    for (const [nonce, { at }] of this.sent) {
      if (nonce < counted && Date.now() - at > COUNTED_WITHIN_MS) this.sent.delete(nonce);
    }
    this.next = (await this.isHeldUp(counted)) ? counted : Math.max(counted, this.afterAll());
    this.countedAt = Date.now();
    return this.next;
  }

  /** Whether the node will count no further than `counted` unless that number is used again. */
  private async isHeldUp(counted: number): Promise<boolean> {
    const uncounted = [...this.sent.keys()].filter((nonce) => nonce >= counted);
    if (!uncounted.length) return false;
    const nonce = Math.min(...uncounted);
    const one = this.sent.get(nonce)!;
    if (one.sure && Date.now() - one.at < COUNTED_WITHIN_MS) return false;
    // The number before it was used elsewhere, and that transaction is lost.
    if (nonce > counted) return true;
    try {
      return !(await this.handIn(one));
    } catch (error) {
      // Nothing may follow it before it is known to have arrived.
      if (Date.now() - one.first < GIVEN_UP_MS) throw error;
      return true;
    }
  }

  /** Hands in the same signed transaction again, which cannot pay twice. False when it is refused. */
  private async handIn(one: Sent): Promise<boolean> {
    try {
      await this.client.sendRawTransaction({ serializedTransaction: one.signed });
    } catch (error) {
      if (isEndpointFailure(error)) throw error;
      if ((await this.isKnown(one.hash)) === false) return false;
    }
    one.at = Date.now();
    one.sure = true;
    return true;
  }

  private afterAll(): number {
    return Math.max(-1, ...this.sent.keys()) + 1;
  }

  /** Whether the node has this transaction; undefined when it does not say. */
  private isKnown(hash: Hex): Promise<boolean | undefined> {
    return this.client.getTransaction({ hash }).then(
      () => true,
      (error: unknown) => (error instanceof TransactionNotFoundError ? false : undefined),
    );
  }
}
