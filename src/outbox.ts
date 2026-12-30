import { TransactionNotFoundError, keccak256 } from 'viem';
import type { Hex, PublicClient, TransactionSerializableEIP1559 } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { MaybeSentError, isEndpointFailure, isNumberTaken, mayHaveActed, wasRead } from './rpc';

/** How long a node may take to count a transaction it has just taken in. */
const COUNTED_WITHIN_MS = 10_000;
/** Transactions in a row take the next number without asking the node, which is asked again after this long. */
const COUNT_AGAIN_MS = 2_000;
/** A number is given to another transaction once the one that had it could not be handed in for this long. */
const GIVEN_UP_MS = 60_000;
/** How long a receipt outweighs the count of a node that lags behind the one that gave it. */
const RECEIPT_COUNTS_MS = 60_000;
/** When a transaction whose receipt is awaited is handed in again, each pause counted from the one before. */
const HAND_IN_AGAIN_MS = [2_000, 4_000, 8_000, 16_000, 32_000];
const HAND_IN_AGAIN_LATER_MS = 60_000;

export type Unnumbered = Omit<TransactionSerializableEIP1559, 'nonce'>;

interface Sent {
  nonce: number;
  hash: Hex;
  signed: Hex;
  first: number;
  /** When a node last took it in. */
  at: number;
  /** False while no node has said that it has the transaction. */
  sure: boolean;
  /** Told once its number has gone to another transaction. */
  onGivenUp?: () => void;
}

/**
 * Numbers the transactions of one wallet and hands them to the node. A number whose transaction got lost holds up every
 * later one, so what was sent is kept until its receipt is there, and is handed in again when the node does not count
 * it.
 */
export class Outbox {
  private readonly sent = new Map<number, Sent>();
  private next = 0;
  private countedAt = -Infinity;
  /** False until the first one is out, which can fill a gap below transactions from before a restart. */
  private started = false;
  /** A receipt showed that every number below `below` is used. */
  private used = { below: 0, at: -Infinity };

  constructor(
    private readonly client: PublicClient,
    private readonly account: PrivateKeyAccount,
  ) {}

  /** Returns the hash of `tx` once it is, or may be, on its way. Callers take turns. */
  async send(tx: Unnumbered): Promise<Hex> {
    const inARow = Date.now() - this.countedAt < COUNT_AGAIN_MS;
    const nonce = inARow ? this.next : await this.nextNumber();
    try {
      return await this.sendAs(nonce, tx);
    } catch (error) {
      // The wallet can have sent something from elsewhere. Any other failure would only be repeated.
      if (!inARow || !isNumberTaken(error)) throw error;
      const free = await this.nextNumber();
      if (free === nonce) throw error;
      return this.sendAs(free, tx);
    }
  }

  /**
   * Hands a transaction in again now and then, until `stop` is called with whether it was mined. `givenUp` fails once
   * its number has gone to another transaction.
   */
  follow(hash: Hex): { stop: (mined: boolean) => void; givenUp: Promise<never> } {
    const one = [...this.sent.values()].find((s) => s.hash === hash);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isKept = () => one !== undefined && this.sent.get(one.nonce) === one;
    const wait = (turn: number) => {
      if (!isKept()) return;
      timer = setTimeout(() => {
        if (!isKept()) return;
        void this.handIn(one!)
          .catch(() => undefined)
          .then(() => wait(turn + 1));
      }, HAND_IN_AGAIN_MS[turn] ?? HAND_IN_AGAIN_LATER_MS);
    };
    wait(0);
    return {
      givenUp: new Promise((_, reject) => {
        if (one)
          one.onGivenUp = () => reject(new Error('its number has gone to another transaction'));
      }),
      stop: (mined) => {
        clearTimeout(timer);
        if (!one) return;
        if (isKept()) this.sent.delete(one.nonce);
        if (mined) this.used = { below: Math.max(this.usedBelow(), one.nonce + 1), at: Date.now() };
      },
    };
  }

  private async sendAs(nonce: number, tx: Unnumbered): Promise<Hex> {
    const signed = await this.account.signTransaction({ ...tx, nonce });
    const hash = keccak256(signed);
    let sure = true;
    try {
      await this.client.sendRawTransaction({ serializedTransaction: signed });
    } catch (error) {
      const arrived = await this.hasArrived(error, hash, nonce);
      if (arrived === false) throw error;
      sure = arrived === true;
    }
    const now = Date.now();
    this.sent.get(nonce)?.onGivenUp?.();
    this.sent.set(nonce, { nonce, hash, signed, first: now, at: now, sure });
    this.next = this.afterAll();
    if (!sure || !this.started) this.countedAt = -Infinity;
    this.started = true;
    return hash;
  }

  /** Whether a transaction got through although handing it in failed; undefined when nobody can say. */
  private async hasArrived(error: unknown, hash: Hex, nonce: number): Promise<boolean | undefined> {
    if (mayHaveActed(error)) return undefined;
    if (isEndpointFailure(error) && !wasRead(error)) return false;
    const known = await this.isKnown(hash);
    if (known !== false || !isEndpointFailure(error)) return known;
    // The node broke down with it in its hands. A count past its number says that it got through.
    const counted = await this.count().catch(() => undefined);
    return counted !== undefined && counted <= nonce ? false : undefined;
  }

  /** The number of the next transaction, by the node's count and by what it may not have counted yet. */
  private async nextNumber(): Promise<number> {
    const counted = Math.max(await this.count(), this.usedBelow());
    this.next = (await this.isHeldUp(counted)) ? counted : Math.max(counted, this.afterAll());
    this.countedAt = Date.now();
    return this.next;
  }

  private count(): Promise<number> {
    return this.client.getTransactionCount({ address: this.account.address, blockTag: 'pending' });
  }

  private usedBelow(): number {
    return Date.now() - this.used.at < RECEIPT_COUNTS_MS ? this.used.below : 0;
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
      // A refusal frees the number even if another endpoint has it: of two with one number, only one is ever mined.
      if (isEndpointFailure(error) && !(error instanceof MaybeSentError)) throw error;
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
