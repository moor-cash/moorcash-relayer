import {
  LARGE_TRANSACTION_BYTES,
  SolanaNodeError,
  TransactionExpiredError,
  firstSignature,
  largeMessage,
  messageOf,
  sendAndConfirm,
  signatureText,
  signedTransaction,
  transactionBytes,
} from '@moor/shielded/solana';
import type { Instruction, SolanaAddress, SolanaRpc } from '@moor/shielded/solana';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex } from 'viem';

export const SIGNATURE_LAMPORTS = 5_000n;
const MAX_UNITS = 1_400_000;
const LOADED_BYTES = 8 << 20;
const SIGNATURE_BYTES = 64;
const LARGE_FORMAT = 0x81;
const SEND_TRIES = 3;

export type Blockhash = Awaited<ReturnType<SolanaRpc['blockhash']>>;

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** Makes, tries and sends the relayer's transactions, all of them signed and paid by its one account. */
export class Sender {
  readonly address: SolanaAddress;
  /** What one transaction costs, landed or failed. */
  readonly cost: bigint;
  private signed = 0;

  constructor(
    private readonly rpc: SolanaRpc,
    private readonly secret: Uint8Array,
    /** What it pays for a place in the block, per transaction. */
    private readonly priorityFee: bigint,
  ) {
    this.address = bytesToHex(ed25519.getPublicKey(secret));
    this.cost = SIGNATURE_LAMPORTS + priorityFee;
  }

  fits(instructions: readonly Instruction[]): boolean {
    const message = this.message(instructions, new Uint8Array(32), this.address);
    return transactionBytes(message) <= LARGE_TRANSACTION_BYTES;
  }

  /**
   * What the network would say to these instructions: the transaction's error, or null when they work. Nothing is
   * signed or sent, so `payer` can be somebody else, and the answer costs nothing.
   */
  trial(instructions: readonly Instruction[], payer = this.address): Promise<unknown> {
    const message = this.message(instructions, new Uint8Array(32), payer);
    // A large message counts its signers in its second byte.
    const unsigned = Array.from({ length: message[1]! }, () => new Uint8Array(SIGNATURE_BYTES));
    return this.simulate(signedTransaction(message, unsigned), {
      sigVerify: false,
      replaceRecentBlockhash: true,
    });
  }

  /** The same for a transaction that is signed already, which is tried with its own blockhash. */
  trialOf(transaction: Uint8Array): Promise<unknown> {
    return this.simulate(transaction, { sigVerify: true });
  }

  private async simulate(transaction: Uint8Array, how: Record<string, boolean>): Promise<unknown> {
    const { value } = await this.rpc.call<{ value: { err: unknown } }>('simulateTransaction', [
      base64(transaction),
      { encoding: 'base64', commitment: 'confirmed', ...how },
    ]);
    return value.err;
  }

  /** Sends one of its own, again when the network was too busy to take it in time. */
  async send(instructions: readonly Instruction[], first?: Blockhash): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const { blockhash, lastValidBlockHeight } =
        attempt === 1 && first ? first : await this.rpc.blockhash();
      try {
        await sendAndConfirm(this.rpc, this.sign(instructions, blockhash), lastValidBlockHeight);
        return;
      } catch (error) {
        if (!(error instanceof TransactionExpiredError) || attempt === SEND_TRIES) throw error;
      }
    }
  }

  /**
   * Sends one whose trial went well. Nodes pass it on without trying it again, so a refusal can only come from the
   * trial: once this is called the transaction may land, whatever the nodes answer, until its blocks are over.
   */
  launch(
    instructions: readonly Instruction[],
    { blockhash, lastValidBlockHeight }: Blockhash,
  ): { signature: string; landing: ReturnType<typeof sendAndConfirm> } {
    return this.launchSigned(this.sign(instructions, blockhash), lastValidBlockHeight);
  }

  launchSigned(
    transaction: Uint8Array,
    lastValidBlockHeight: bigint,
  ): { signature: string; landing: ReturnType<typeof sendAndConfirm> } {
    const send = (bytes: Uint8Array) =>
      this.rpc
        .call<string>('sendTransaction', [
          base64(bytes),
          { encoding: 'base64', skipPreflight: true },
        ])
        .catch((cause: unknown) => {
          throw new SolanaNodeError('sendTransaction: it may be on its way', { cause });
        });
    return {
      signature: signatureText(bytesToHex(firstSignature(transaction))),
      landing: sendAndConfirm({ ...this.rpc, send }, transaction, lastValidBlockHeight),
    };
  }

  private message(
    instructions: readonly Instruction[],
    blockhash: Uint8Array,
    payer: SolanaAddress,
  ) {
    return largeMessage({
      payer,
      instructions,
      blockhash,
      limits: {
        // Two transactions alike within one block count as one, and `advance` is sent several times in a row.
        units: MAX_UNITS - (this.signed % 1_000),
        priorityFee: this.priorityFee,
        loadedBytes: LOADED_BYTES,
      },
    });
  }

  /** Somebody else's transaction with the relayer's signature in front of theirs. Whoever calls this has read all of it. */
  cosign(transaction: Uint8Array): Uint8Array {
    const message = messageOf(transaction);
    return signedTransaction(message, [
      ed25519.sign(message, this.secret),
      keySignatureOf(transaction),
    ]);
  }

  private sign(instructions: readonly Instruction[], blockhash: Uint8Array): Uint8Array {
    this.signed += 1;
    const message = this.message(instructions, blockhash, this.address);
    return signedTransaction(message, [ed25519.sign(message, this.secret)]);
  }
}

/** The second of a transaction's two signatures. */
export function keySignatureOf(transaction: Uint8Array): Uint8Array {
  const { length } = messageOf(transaction);
  // The large format has its signatures after the message, and the small one before it.
  const both = transaction[0] === LARGE_FORMAT ? transaction.slice(length) : transaction.slice(1);
  return both.slice(SIGNATURE_BYTES, 2 * SIGNATURE_BYTES);
}
