import { TransactionNotFoundError, keccak256 } from 'viem';
import type { Hex, PublicClient, TransactionSerializableEIP1559 } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { Lanes } from './lanes';
import {
  MaybeSentError,
  isEndpointFailure,
  isNumberTaken,
  isTooEarly,
  mayHaveActed,
  wasRead,
} from './rpc';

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
/** Transactions on their way to the node together. Nodes keep this many of one wallet whatever else they hold. */
const AT_ONCE = 16;
/** Pauses before one that others follow is handed in again, when the node took it for too early or did not read it. */
const OUT_OF_TURN_MS = [0, 250, 500, 1_000, 2_000];
/** A number nobody took after its transaction was refused is used up by an empty one after this long. */
const FILLED_AFTER_MS = 3_000;
const FILLING_GAS = 100_000n;
const PASSED_EVERY_MS = 250;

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
  private readonly lanes = new Lanes(AT_ONCE);
  /** Numbers are taken one after the other. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly onTheirWay = new Map<number, Promise<void>>();
  /** Numbers whose transaction was refused while later ones were out. */
  private readonly gaps = new Set<number>();
  private readonly awaited: { nonce: number; resolve: () => void }[] = [];

  constructor(
    private readonly client: PublicClient,
    private readonly account: PrivateKeyAccount,
  ) {}

  /** Returns the hash of `tx` once it is, or may be, on its way. Numbers are given in the order of the calls. */
  send(tx: Unnumbered): Promise<Hex> {
    return this.lanes.run(async () => {
      const { nonce, inARow, over } = await this.take();
      try {
        return await this.sendAs(nonce, tx);
      } catch (error) {
        this.countedAt = -Infinity;
        // The wallet can have sent something from elsewhere. Any other failure would only be repeated.
        if (!inARow || !isNumberTaken(error)) {
          if (this.next > nonce + 1 && !isNumberTaken(error)) this.fillLater(nonce, tx);
          throw error;
        }
        over();
        const free = await this.take();
        try {
          if (free.nonce === nonce) throw error;
          return await this.sendAs(free.nonce, tx);
        } finally {
          free.over();
        }
      } finally {
        over();
      }
    });
  }

  /** The number for the next transaction, which holds back a new count until `over` is called. */
  private take(): Promise<{ nonce: number; inARow: boolean; over: () => void }> {
    const taken = this.turn.then(async () => {
      const isGap = this.gaps.size > 0;
      const inARow = isGap || (this.started && Date.now() - this.countedAt < COUNT_AGAIN_MS);
      if (!inARow) {
        // A count says nothing while some are still on their way to the node.
        await Promise.all(this.onTheirWay.values());
        await this.nextNumber();
      }
      const nonce = isGap ? Math.min(...this.gaps) : this.next;
      this.gaps.delete(nonce);
      this.next = Math.max(this.next, nonce + 1, this.afterAll());
      let over!: () => void;
      const done = new Promise<void>((resolve) => (over = resolve));
      this.onTheirWay.set(nonce, done);
      void done.then(() => this.onTheirWay.delete(nonce));
      return { nonce, inARow, over };
    });
    this.turn = taken.catch(() => undefined);
    return taken;
  }

  /** The ones after a number that was never used are not mined, so without a next one an empty transaction takes it. */
  private fillLater(nonce: number, { chainId, type, ...tx }: Unnumbered): void {
    this.gaps.add(nonce);
    const { maxFeePerGas, maxPriorityFeePerGas } = tx;
    const filler: Unnumbered = {
      ...{ type, chainId, maxFeePerGas, maxPriorityFeePerGas },
      ...{ to: this.account.address, value: 0n, gas: FILLING_GAS },
    };
    setTimeout(() => {
      if (!this.gaps.has(nonce)) return;
      void this.send(filler).then(
        async (hash) => {
          const { stop } = this.follow(hash);
          await this.passed(hash);
          stop(true);
        },
        () => undefined,
      );
    }, FILLED_AFTER_MS);
  }

  /**
   * Settles once the node counts the number of `hash` as used: until then there is no receipt to ask for. However many
   * wait, the node is asked one question for all of them.
   */
  passed(hash: Hex): Promise<void> {
    const one = [...this.sent.values()].find((s) => s.hash === hash);
    if (!one) return Promise.resolve();
    return new Promise((resolve) => {
      this.awaited.push({ nonce: one.nonce, resolve });
      if (this.awaited.length === 1) void this.countUsed();
    });
  }

  private async countUsed(): Promise<void> {
    while (this.awaited.length > 0) {
      const used = await this.client
        .getTransactionCount({ address: this.account.address, blockTag: 'latest' })
        .catch(() => 0);
      const ready = this.awaited.filter(({ nonce }) => nonce < used);
      const left = this.awaited.filter(({ nonce }) => nonce >= used);
      this.awaited.splice(0, this.awaited.length, ...left);
      ready.forEach(({ resolve }) => resolve());
      if (left.length > 0) await new Promise((resolve) => setTimeout(resolve, PASSED_EVERY_MS));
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
    const sure = await this.deliver(signed, hash, nonce);
    const now = Date.now();
    this.sent.get(nonce)?.onGivenUp?.();
    this.sent.set(nonce, { nonce, hash, signed, first: now, at: now, sure });
    if (!sure || !this.started) this.countedAt = -Infinity;
    this.started = true;
    return hash;
  }

  /** Whether the node is sure to have it. Fails when it is sure not to. */
  private async deliver(signed: Hex, hash: Hex, nonce: number): Promise<boolean> {
    for (let turn = 0; ; turn++) {
      try {
        await this.client.sendRawTransaction({ serializedTransaction: signed });
        return true;
      } catch (error) {
        const pause = OUT_OF_TURN_MS[turn];
        const isUnread = isEndpointFailure(error) && !mayHaveActed(error) && !wasRead(error);
        // Side by side they can overtake each other, and what follows a missing number is stuck.
        if (pause !== undefined && (isTooEarly(error) || (isUnread && this.next > nonce + 1))) {
          const before = [...this.onTheirWay].filter(([other]) => other < nonce);
          await Promise.all(before.map(([, over]) => over));
          await new Promise((resolve) => setTimeout(resolve, pause));
          continue;
        }
        const arrived = await this.hasArrived(error, hash, nonce);
        if (arrived === false) throw error;
        return arrived === true;
      }
    }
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
