import {
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  multicall3Abi,
  zeroAddress,
} from 'viem';
import type { Address, Hex, PublicClient } from 'viem';

import { isEndpointFailure } from './rpc';

export interface HeldAsk {
  owner: Address;
  /** The zero address is the native coin. */
  token: Address;
}
/** What each of these calls gave back, in one question to a node; null for one that failed. */
export type Together = (asks: readonly HeldAsk[]) => Promise<(Hex | null)[]>;

/** At the same address on every chain the relayer serves. */
const MULTICALL = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
/** Well within the gas a node gives a question, at what a usual token takes. */
const AT_ONCE = 200;

export const askedTogether =
  (client: PublicClient): Together =>
  async (asks) => {
    const results = await client.readContract({
      ...{ address: MULTICALL, abi: multicall3Abi, functionName: 'aggregate3' },
      args: [
        asks.map(({ owner, token }) =>
          token === zeroAddress
            ? {
                ...{ target: MULTICALL, allowFailure: true },
                callData: encodeFunctionData({
                  ...{ abi: multicall3Abi, functionName: 'getEthBalance', args: [owner] },
                }),
              }
            : {
                ...{ target: token, allowFailure: true },
                callData: encodeFunctionData({
                  ...{ abi: erc20Abi, functionName: 'balanceOf', args: [owner] },
                }),
              },
        ),
      ],
    });
    return results.map(({ success, returnData }) => (success ? returnData : null));
  };

const amountIn = (data: Hex | null): bigint | null => {
  if (!data) return null;
  try {
    return decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data });
  } catch {
    return null;
  }
};

async function part(together: Together, asks: readonly HeldAsk[]): Promise<(bigint | null)[]> {
  const answers = await together(asks).catch((error: unknown) => {
    if (!(error instanceof BaseError) || isEndpointFailure(error)) throw error;
    return asks.map(() => null);
  });
  const held = answers.map(amountIn);
  const open = [...held.keys()].filter((i) => held[i] === null);
  if (open.length === 0 || asks.length === 1) return held;
  // A token can burn all the gas and leave none to those after it, so the ones without an answer are asked apart.
  const middle = Math.ceil(open.length / 2);
  for (const half of [open.slice(0, middle), open.slice(middle)]) {
    if (half.length === 0) continue;
    const again = await part(
      together,
      half.map((i) => asks[i]!),
    );
    half.forEach((i, at) => (held[i] = again[at]!));
  }
  return held;
}

/**
 * What each account has of its token, null where the token does not say. Rejects when no node answers: that says
 * nothing about anybody's money.
 */
export async function heldBy(
  together: Together,
  asks: readonly HeldAsk[],
): Promise<(bigint | null)[]> {
  const held: (bigint | null)[] = [];
  for (let at = 0; at < asks.length; at += AT_ONCE)
    held.push(...(await part(together, asks.slice(at, at + AT_ONCE))));
  return held;
}
