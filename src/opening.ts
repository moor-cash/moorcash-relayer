import { RELAY_GAS, clampFee, neededFee } from './fee';
import type { Logger } from './log';
import type { ChainRuntime } from './relayer';

/** A node that is slower than this is not waited for: the relayer opens at its configured fee. */
const READ_TIMEOUT_MS = 5_000;

/**
 * What gas calls for right now, on each chain whose fee may move. The agent sets the fee only on its first round, and
 * until then a relayer that opened at the floor of its range would quote less than it accepts.
 */
export async function openingFees(
  chains: ReadonlyMap<number, ChainRuntime>,
  log: Logger,
  timeoutMs = READ_TIMEOUT_MS,
): Promise<Map<number, bigint>> {
  const fees = new Map<number, bigint>();
  await Promise.all(
    [...chains].map(async ([chainId, chain]) => {
      const { minFee, maxFee } = chain.config;
      if (minFee === maxFee) return;
      try {
        fees.set(chainId, clampFee(await within(timeoutMs, feeNow(chain)), minFee, maxFee));
      } catch (error) {
        log.warn('opening_fee_unread', {
          chainId,
          error: error instanceof Error ? error.name : '',
        });
      }
    }),
  );
  return fees;
}

async function feeNow({ config, backend }: ChainRuntime): Promise<bigint> {
  const [{ gasPrice }, burnBps] = await Promise.all([
    backend.fees(),
    config.router ? backend.burnShare(config.router) : 0,
  ]);
  return neededFee({ gasPrice, gasPerRelay: RELAY_GAS, marginPercent: 0n, burnBps });
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
