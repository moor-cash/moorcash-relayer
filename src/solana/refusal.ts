import { SolanaNodeError, SolanaRpcError, TransactionFailedError } from '@moor/shielded/solana';

import { RelayError } from '../relayer';

/** What both token programs and the System program answer when there is less money than has to move. */
const NOT_ENOUGH = 1;

/** `InsufficientFundsForRent`, with the account in it, or `InvalidRentPayingAccount` as older nodes say. */
const isAboutRent = (error: unknown) => /Rent/.test(JSON.stringify(error) ?? '');

/** The payer of a transaction has nothing to pay its fee with. */
const cannotPay = (error: unknown) =>
  error === 'AccountNotFound' || error === 'InsufficientFundsForFee';

/** The instruction a transaction failed at, and the number or word its program gave. */
function failedAt(error: unknown): { index: number; code: number | string } | undefined {
  const [index, cause] =
    (error as { InstructionError?: [number, unknown] } | null)?.InstructionError ?? [];
  if (index === undefined) return undefined;
  const custom = (cause as { Custom?: number } | null)?.Custom;
  return { index, code: custom ?? (typeof cause === 'string' ? cause : 'failed') };
}

/** Whether all that is wrong is that whoever pays has too little. */
export function lacksMoney(error: unknown, instruction: number): boolean {
  const failed = failedAt(error);
  if (failed) return failed.index === instruction && failed.code === NOT_ENOUGH;
  return cannotPay(error) || isAboutRent(error);
}

/**
 * The error of a transaction the relayer pays for, in the words of the API. `instruction` is where the pool's own instruction stands: one that
 * failed before it makes a token account, and its number means something else than the pool's.
 */
export function refusalOf(error: unknown, instruction: number): RelayError {
  const failed = failedAt(error);
  if (failed && failed.index !== instruction) {
    return new RelayError(
      'simulation_failed',
      'the token account it needs cannot be made, or was given away',
      {
        reason: 'token_account',
      },
    );
  }
  if (failed) {
    return new RelayError('simulation_failed', 'the pool refuses this transaction', {
      reason: String(failed.code),
    });
  }
  if (cannotPay(error)) {
    return new RelayError('insufficient_relayer_balance', 'the relayer is short of SOL');
  }
  if (isAboutRent(error)) {
    return new RelayError('simulation_failed', 'it leaves an account with less than Solana asks', {
      reason: 'rent',
    });
  }
  return new RelayError('unavailable', 'the network did not take the transaction; try again');
}

/** The transaction's own error in what a node or the wait for it threw, when there is one. */
export const transactionError = (thrown: unknown): unknown =>
  thrown instanceof TransactionFailedError
    ? thrown.reason
    : thrown instanceof SolanaRpcError
      ? (thrown.data as { err?: unknown } | null | undefined)?.err
      : undefined;

/**
 * For the log: what went wrong with a node, without what the node itself says about it, which may name an account or
 * the node's own address.
 */
export function nameOf(thrown: unknown): string {
  if (thrown instanceof SolanaRpcError) return `${thrown.name} ${thrown.code ?? ''}`.trim();
  if (thrown instanceof SolanaNodeError) return thrown.message;
  return thrown instanceof Error ? thrown.name : 'unknown';
}
