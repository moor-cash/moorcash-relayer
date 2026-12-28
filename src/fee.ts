/** Gas limit headroom over the node's estimate, in percent. */
export const GAS_HEADROOM = 120n;
/**
 * Gas the one fee has to carry, whatever it is paid for: a send through the router needs a limit of about 1.35M, a swap
 * 1.76M, and a swap over more pools somewhat more (ADR-0048 D5).
 */
export const RELAY_GAS = 2_000_000n;
/** A fee this many percent above what is needed comes down; anything closer stays, so quotes do not flicker. */
const LOWER_ABOVE_PERCENT = 110n;

export interface FeeInputs {
  gasPrice: bigint;
  gasPerRelay: bigint;
  /** Profit over the gas actually used, in percent. */
  marginPercent: bigint;
  /** The router's stake burn, as a share of the fee. */
  burnBps: number;
}

/**
 * The least this relayer takes for any relay now: the gas limit at the current price, or the gas plus the margin where
 * that is more. The burn comes out of the stake, so the fee carries it as well.
 *
 * Wallets pay every relayer one price, a fifth above this for a gas price that rises before the transaction is mined
 * (ADR-0067). A relayer that asks for more than that price is tried last, so leaving the fifth out keeps it in the draw
 * when its node and the wallet's read gas a little apart.
 */
export function neededFee({ gasPrice, gasPerRelay, marginPercent, burnBps }: FeeInputs): bigint {
  const percent = 100n + marginPercent > GAS_HEADROOM ? 100n + marginPercent : GAS_HEADROOM;
  return roundUp(ceilDiv(gasPerRelay * gasPrice * percent * 100n, BigInt(10_000 - burnBps)));
}

/** Rises at once, since a fee below cost only turns wallets away; falls only once it is clearly too high. */
export function nextFee(current: bigint, needed: bigint, min: bigint, max: bigint): bigint {
  const keep = needed <= current && needed * LOWER_ABOVE_PERCENT >= current * 100n;
  return clampFee(keep ? current : needed, min, max);
}

export function clampFee(fee: bigint, min: bigint, max: bigint): bigint {
  if (fee < min) return min;
  return fee > max ? max : fee;
}

/** Two significant digits: a fee people can read, and the same one for everybody. */
function roundUp(value: bigint): bigint {
  const step = 10n ** BigInt(Math.max(0, value.toString().length - 2));
  return ceilDiv(value, step) * step;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}
