import { createHmac, randomBytes, randomInt } from 'node:crypto';

import { closeEnvelope, keyBytes, toBase58, writeEnvelope } from '@moor/shielded/solana';
import type { PoolAccounts, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from 'viem';

import type { Logger } from '../log';
import { clientNetwork } from '../rate-limit';
import { RelayError } from '../relayer';
import { nameOf } from './refusal';
import type { Blockhash, Sender } from './sender';

export interface PreparedEnvelope {
  address: SolanaAddress;
  writer: SolanaAddress;
  nonce: bigint;
}

export interface EnvelopeRequest {
  kind: 'deposit' | 'swap';
  bytes: Uint8Array;
  /** Whose places it takes; only counted, never written anywhere. */
  client: string;
}

interface Entry extends PreparedEnvelope {
  /** Undefined for one found on chain that nobody has asked this process for: it takes no place. */
  kind: EnvelopeRequest['kind'] | undefined;
  digest: string;
  client: string;
  askedAt: number;
  /** When it was on chain for certain, or its writing had failed. */
  writtenAt: number | undefined;
  closeAt: number;
  ready: Promise<PreparedEnvelope>;
}

/**
 * Writing was tried and seems to have failed. What the network said about it is about the relayer's own transaction, not
 * the one in the envelope, and the envelope may be on chain all the same.
 */
export class NotWrittenError extends RelayError {
  constructor() {
    super('unavailable', 'the transaction could not be prepared; try again');
  }
}

/** The nonces it writes at. As many as one call to a node can look up, so after a restart nothing is out of sight. */
const RING = 100;
/** How many may be open at once. Swaps have places of their own: a wallet can write its deposit itself, but no swap. */
const PLACES = { deposit: 40, swap: 20 };
const PLACES_PER_CLIENT = { deposit: 8, swap: 4 };
/** An envelope nobody used in this time is closed, and its rent comes back. */
const TTL_MS = 5 * 60_000;
/** How long a wallet may take to send the deposit written down for it before nobody waits for it any more. */
const DEPOSIT_EXPECTED_MS = 90_000;
/** How long the tree is still watched closely after a deposit ran: another node may show its notes a little later. */
const DEPOSIT_LANDED_MS = 10_000;
/** A node may be this far behind the one that saw the envelope written, so it is not taken for gone before. */
const SETTLED_MS = 2_000;
const SCAN_EVERY_MS = 60 * 60_000;
const CLOSED_AT_ONCE = 8;
/** The program's own bytes in front of the payload. */
export const ENVELOPE_HEADER = 76;

const digestOf = (bytes: Uint8Array) => bytesToHex(sha256(bytes));

/**
 * The payloads the relayer writes on chain because a transaction cannot carry them: deposits, which a wallet signs, and
 * swaps with a long route. Each holds the relayer's money until it is used or closed, so there is a limit to them, and
 * none is forgotten before the chain says it is gone.
 */
export class Envelopes {
  private readonly entries = new Map<bigint, Entry>();
  private readonly ring: { nonce: bigint; address: SolanaAddress }[];
  private next = randomInt(RING);
  private readonly salt = randomBytes(32);
  private scannedAt = -Infinity;
  private scanning: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private depositLandedAt = -Infinity;

  constructor(
    private readonly options: {
      rpc: SolanaRpc;
      pool: PoolAccounts;
      sender: Sender;
      now: () => number;
      log: Logger;
    },
  ) {
    const { pool, sender } = options;
    // Of this pool's own: another relayer with the same key, for another pool, must not write over these.
    const start = Buffer.from(sha256(keyBytes(pool.ref.pool))).readBigUInt64BE() & ~0xffffn;
    this.ring = Array.from({ length: RING }, (_, i) => {
      const nonce = start + BigInt(i);
      return { nonce, address: pool.envelope(sender.address, nonce) };
    });
  }

  /**
   * Writes a payload down once `check` is through, with the blockhash it answers with. The same payload has one envelope,
   * however often it is asked for. Throws when there is no place left for it.
   */
  async open(request: EnvelopeRequest, check: () => Promise<Blockhash>): Promise<PreparedEnvelope> {
    // One left over from before a restart may lie where this one would go.
    if (this.scannedAt === -Infinity) await this.scan();
    const digest = digestOf(request.bytes);
    const take = () => this.known(digest) ?? this.claim(request, digest, check);
    let entry = take();
    if (!entry) {
      // Some may have been used by now, which nobody has noticed yet.
      await this.look();
      entry = take();
    }
    if (!entry) {
      throw new RelayError('unavailable', 'too many transactions are being prepared; try again');
    }
    return entry.ready;
  }

  /** How many are being checked or written, so their rent has yet to leave the relayer's account. */
  get unwritten(): number {
    return [...this.entries.values()].filter((e) => e.writtenAt === undefined).length;
  }

  /** Deposits that hold the relayer's money, or are about to. */
  get deposits(): { open: number; written: number } {
    const open = this.taken('deposit');
    return { open: open.length, written: open.filter((e) => e.writtenAt !== undefined).length };
  }

  /** Whether a wallet is about to send a deposit, or just did, whose notes someone then waits for. */
  expectsDeposit(): boolean {
    const now = this.options.now();
    return (
      this.depositLandedAt + DEPOSIT_LANDED_MS > now ||
      this.taken('deposit').some(({ askedAt }) => askedAt + DEPOSIT_EXPECTED_MS > now)
    );
  }

  /** Its transaction ran, and the program closed it on the way. */
  used({ nonce }: PreparedEnvelope): void {
    this.entries.delete(nonce);
  }

  /** Nobody will use it any more. */
  giveUp({ nonce }: PreparedEnvelope): void {
    const entry = this.entries.get(nonce);
    if (entry) entry.closeAt = 0;
    void this.closeOld();
  }

  /**
   * Frees the places of those that were used, and closes those nobody used in time, so their rent comes back. It never
   * fails: what a node keeps it from doing is left to the next call.
   */
  closeOld(): Promise<void> {
    return (this.closing ??= this.tidy()
      .catch((error: unknown) =>
        this.options.log.warn('envelopes left for later', { error: nameOf(error) }),
      )
      .finally(() => (this.closing = undefined)));
  }

  private async tidy(): Promise<void> {
    const { pool, sender, now } = this.options;
    if (this.scannedAt + SCAN_EVERY_MS <= now()) await this.scan();
    await this.look();
    const due = [...this.entries.values()].filter(
      (e) => e.writtenAt !== undefined && e.closeAt <= now(),
    );
    for (let i = 0; i < due.length; i += CLOSED_AT_ONCE) {
      const some = due.slice(i, i + CLOSED_AT_ONCE);
      await sender.send(some.map(({ nonce }) => closeEnvelope(pool, sender.address, nonce)));
      // Only now: one that is still there has to be tried again.
      some.forEach((entry) => this.used(entry));
    }
  }

  /** Drops the envelopes that are no longer on chain. */
  private async look(): Promise<void> {
    const { rpc, pool, now } = this.options;
    const settled = [...this.entries.values()].filter(
      ({ writtenAt }) => writtenAt !== undefined && writtenAt + SETTLED_MS <= now(),
    );
    if (settled.length === 0) return;
    const there = await ownedBy(
      rpc,
      pool.ref.program,
      settled.map(({ address }) => address),
    );
    settled.forEach((entry, i) => {
      if (there[i]) return;
      this.used(entry);
      if (entry.kind === 'deposit' && entry.closeAt > now()) this.depositLandedAt = now();
    });
  }

  /** Finds envelopes of its own that this process knows nothing about: a restart forgets them, the chain does not. */
  private scan(): Promise<void> {
    return (this.scanning ??= this.readRing().finally(() => (this.scanning = undefined)));
  }

  private async readRing(): Promise<void> {
    const { rpc, pool, sender, now } = this.options;
    const unknown = this.ring.filter(({ nonce }) => !this.entries.has(nonce));
    const found = await rpc.accounts(unknown.map(({ address }) => address));
    unknown.forEach(({ nonce, address }, i) => {
      const account = found[i];
      if (account?.owner !== pool.ref.program || this.entries.has(nonce)) return;
      const envelope = { address, writer: sender.address, nonce };
      this.entries.set(nonce, {
        ...envelope,
        kind: undefined,
        digest: digestOf(account.data.slice(ENVELOPE_HEADER)),
        client: '',
        askedAt: now(),
        writtenAt: now(),
        // A wallet may be about to use it.
        closeAt: now() + TTL_MS,
        ready: Promise.resolve(envelope),
      });
    });
    this.scannedAt = now();
  }

  private taken(kind: EnvelopeRequest['kind']): Entry[] {
    const now = this.options.now();
    return [...this.entries.values()].filter((e) => e.kind === kind && e.closeAt > now);
  }

  /** The envelope these bytes already have, if there is time left to use it. */
  private known(digest: string): Entry | undefined {
    const now = this.options.now();
    const entry = [...this.entries.values()].find(
      (e) => e.digest === digest && e.closeAt > now + DEPOSIT_EXPECTED_MS,
    );
    if (entry) entry.askedAt = now;
    return entry;
  }

  private claim(
    { kind, bytes, client }: EnvelopeRequest,
    digest: string,
    check: () => Promise<Blockhash>,
  ): Entry | undefined {
    const { now } = this.options;
    const who = createHmac('sha256', this.salt).update(clientNetwork(client)).digest('base64url');
    const taken = this.taken(kind);
    if (taken.length >= PLACES[kind]) return undefined;
    if (taken.filter((e) => e.client === who).length >= PLACES_PER_CLIENT[kind]) return undefined;
    const place = this.place();
    if (!place) return undefined;
    const envelope = { ...place, writer: this.options.sender.address };
    const entry: Entry = {
      ...envelope,
      kind,
      digest,
      client: who,
      askedAt: now(),
      writtenAt: undefined,
      closeAt: now() + TTL_MS,
      ready: Promise.resolve(envelope),
    };
    this.entries.set(place.nonce, entry);
    entry.ready = this.write(entry, bytes, check).then(() => envelope);
    return entry;
  }

  /** The free place that was used longest ago. */
  private place() {
    for (let i = 0; i < RING; i++) {
      const place = this.ring[(this.next + i) % RING]!;
      if (this.entries.has(place.nonce)) continue;
      this.next = (this.next + i + 1) % RING;
      return place;
    }
    return undefined;
  }

  private async write(entry: Entry, bytes: Uint8Array, check: () => Promise<Blockhash>) {
    const { pool, sender, now } = this.options;
    const { writer, nonce } = entry;
    let blockhash: Blockhash;
    try {
      blockhash = await check();
    } catch (error) {
      this.used(entry);
      throw error;
    }
    try {
      const whole = { writer, nonce, totalLength: bytes.length, offset: 0, bytes };
      await sender.send([writeEnvelope(pool, whole)], blockhash);
      entry.writtenAt = now();
    } catch (error) {
      // It takes no place, and is still looked for: a node that reports a failure can be wrong.
      Object.assign(entry, { writtenAt: now(), closeAt: 0 });
      this.options.log.warn('envelope not written', { error: nameOf(error) });
      throw new NotWrittenError();
    }
  }
}

/**
 * Whether the program owns each address. That an address holds something is not enough: anybody can send SOL to one
 * before the program makes an account there, or after it closed it.
 */
export async function ownedBy(
  rpc: SolanaRpc,
  program: SolanaAddress,
  addresses: readonly SolanaAddress[],
): Promise<boolean[]> {
  const { value } = await rpc.call<{ value: ({ owner: string } | null)[] }>('getMultipleAccounts', [
    addresses.map(toBase58),
    // Only the owner is asked for, and not what the account holds.
    { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 0 } },
  ]);
  const owner = toBase58(program);
  return value.map((account) => account?.owner === owner);
}
